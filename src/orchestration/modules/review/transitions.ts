import { existsSync } from "node:fs"
import { readdir, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { resolveCanonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import { containingGitEntry, readGitMetadata } from "../../../infra/platform/git-metadata.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { COMMIT_ID, COMMITS_MAX } from "./git/git-reads.js"
import { Git } from "./git/git-run.js"
import { checkoutGeneration, sameGeneration } from "./generation.js"
import type { ReviewSource } from "./ownership.js"
import type { UnclaimedCheckout } from "./unclaimed.js"

async function read(git: Git, ...args: string[]) {
  const { stdout, cut } = await git.run(["--no-replace-objects", ...args], 256 * 1024)
  if (cut) throw new Error("History too large")
  return stdout.trimEnd()
}

interface Registration {
  readonly checkout: string
  /** Absent for a detached checkout. */
  readonly branch?: string
  readonly head: string
}

async function registrations(git: Git): Promise<Registration[]> {
  const records = await read(git, "worktree", "list", "--porcelain", "-z")
  return records.split("\0\0").flatMap(record => {
    const [root, revision, ref] = record.split("\0")
    if (!root?.startsWith("worktree ") || !revision?.startsWith("HEAD ")) return []
    return [{ checkout: resolve(root.slice(9)), head: revision.slice(5), ...(ref?.startsWith("branch refs/heads/") ? { branch: ref.slice(18) } : {}) }]
  })
}

export interface RepositoryAccess {
  readonly projectRoot: string
  readonly run: OwnedCommandRunner
  readonly signal: AbortSignal
}

async function projectRepository(access: RepositoryAccess, commonDir: string) {
  const project = containingGitEntry(access.projectRoot)
  const primary = project && readGitMetadata(project)?.commonDir
  return (primary && await realpath(primary) === commonDir) ||
    (basename(commonDir) === ".git" && commonDir.startsWith(join(access.projectRoot, "/")))
}

const fastForward = /^(merge|pull)(?: .*)?: Fast-forward$/

/** The commits that the log of HEAD says were made after `before`, or since the checkout exists. A commit that only
 *  arrived, by a fast-forward, a checkout, a reset or the start of a rebase, was made elsewhere. */
async function commitsMade(git: Git, before: string | undefined): Promise<string[]> {
  const log = await read(git, "reflog", "show", `-${COMMITS_MAX}`, "--format=%H %gs", "HEAD")
  // A repository can keep no log.
  if (!log) return before === undefined ? [] : [await read(git, "rev-parse", "--verify", "HEAD")]
  const entries = log.split("\n").map(entry => [entry.slice(0, entry.indexOf(" ")), entry.slice(entry.indexOf(" ") + 1)] as const)
  const known = entries.findIndex(([commit]) => commit === before)
  return (known < 0 ? entries : entries.slice(0, known)).flatMap(([commit, message]) =>
    /^(am|cherry-pick|commit|merge|pull|rebase|revert)\b/.test(message) && !fastForward.test(message) && !/\((start|finish|abort)\):/.test(message) ? [commit] : [])
}

export interface CommitsMade {
  readonly commonDir: string
  readonly checkout: string
  readonly commits: readonly string[]
}

/** Follows the checkout that holds `cwd`, which the command can also create. Settles with the commits that the command
 *  made there, or undefined when it made none or the repository is not one of the project. */
export async function watchCommits(access: RepositoryAccess, cwd: string): Promise<() => Promise<CommitsMade | undefined>> {
  const found = containingGitEntry(cwd)
  const headOf = async (git: Git) => (await git.run(["rev-parse", "--verify", "--quiet", "HEAD"], 1024, [0, 1])).stdout.trim()
  const before = found && await headOf(new Git(dirname(found), access.run, access.signal))
  return async () => {
    const entry = containingGitEntry(cwd)
    const common = entry && readGitMetadata(entry)?.commonDir
    if (!common) return
    const commonDir = await realpath(common)
    if (!await projectRepository(access, commonDir)) return
    const git = new Git(dirname(entry), access.run, access.signal)
    const head = await headOf(git)
    if (!head || (entry === found && head === before)) return
    const commits = await commitsMade(git, entry === found ? before : undefined)
    return commits.length ? { commonDir, checkout: await realpath(dirname(entry)), commits } : undefined
  }
}

/** Follows each checkout of the project for a command whose place only the shell knows. Settles with those that the
 *  command could have added or moved. `repositories` names more repositories to follow than those in the project. */
export async function watchProject(access: RepositoryAccess, repositories: readonly string[]) {
  const inside = await readdir(access.projectRoot, { withFileTypes: true })
  const entries = [containingGitEntry(access.projectRoot), ...inside.filter(entry => entry.isDirectory()).map(entry => join(access.projectRoot, entry.name, ".git"))]
  const found = entries.flatMap(entry => (entry && existsSync(entry) && readGitMetadata(entry)?.commonDir) || [])
  const commonDirs = new Set(repositories)
  for (const path of found) {
    const commonDir = await realpath(path)
    if (await projectRepository(access, commonDir)) commonDirs.add(commonDir)
  }
  const list = async (commonDir: string) => registrations(new Git(commonDir, access.run, access.signal)).catch(() => undefined)
  const before = await Promise.all([...commonDirs].map(async commonDir => ({ commonDir, listed: await list(commonDir) })))
  return async () => (await Promise.all(before.map(async ({ commonDir, listed }) => {
    const heads = new Map(listed?.map(({ checkout, head }) => [checkout, head]))
    const changed = listed && (await list(commonDir))?.filter(({ checkout, head }) => heads.get(checkout) !== head)
    return Promise.all((changed ?? []).map(async ({ checkout }) => {
      const head = heads.get(checkout)
      return { commonDir, checkout, before: head, commits: await commitsMade(new Git(checkout, access.run, access.signal), head) }
    }))
  }))).flat()
}

/** What identifies a linked checkout that no chat owns, and the commit that it started at. */
export async function unclaimedCheckout(access: RepositoryAccess, checkout: string, commonDir: string): Promise<UnclaimedCheckout> {
  const id = await checkoutGeneration(checkout, commonDir)
  const git = new Git(checkout, access.run, access.signal)
  const start = (await read(git, "reflog", "show", "--format=%H", "HEAD")).split("\n").at(-1) || await read(git, "rev-parse", "--verify", "HEAD")
  return { id, commonDir, checkout, start }
}

/** Only a clean, current checkout that Git actually unregistered can stop
 *  supplying dirty work. A forced removal of edits stays visibly uncertain. */
export async function prepareRemoval(access: RepositoryAccess, source: ReviewSource) {
  const git = new Git(source.checkout, access.run, access.signal)
  if (await read(git, "symbolic-ref", "HEAD") !== `refs/heads/${source.branch}` ||
      await read(git, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty")) return
  const common = new Git(source.commonDir, access.run, access.signal)
  return async () => !(await registrations(common)).some(item => item.checkout === source.checkout)
}

/** Follows the checkout that `git worktree add` names. It can be claimed only when the command made both the checkout and
 *  its branch: then nobody else can have worked there. Undefined when the command names no checkout of the project. */
export async function prepareAdd(access: RepositoryAccess, cwd: string, args: readonly string[]) {
  let branch: string | undefined
  let path: string | undefined
  let options = true
  let plain = true
  for (let i = 0; i < args.length; i++) {
    // SAFETY: the loop checks the argument index after each option consumes its values.
    const arg = args[i]!
    if (!options) path ??= arg
    else if (arg === "--") options = false
    else if (arg === "-b") branch = args[++i]
    else if (arg.startsWith("-b")) branch = arg.slice(2)
    else if (["--track", "--no-track", "--lock", "--quiet", "-q"].includes(arg)) continue
    else if (arg.startsWith("-")) {
      plain = false
      if (arg === "-B" || arg === "--reason") i++
    } else path ??= arg
  }
  const repository = containingGitEntry(cwd)
  const common = repository && readGitMetadata(repository)?.commonDir
  if (!path || !common) return
  const commonDir = await realpath(common)
  if (!await projectRepository(access, commonDir)) return
  const checkout = await resolveCanonicalPathWithMissingTail(resolve(cwd, path))
  const name = branch ?? basename(checkout)
  const git = new Git(dirname(repository), access.run, access.signal)
  if ((await registrations(git)).some(item => item.checkout === checkout)) return
  const existing = await git.run(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], 1024, [0, 1])
  const claimable = plain && existing.exitCode !== 0
  return {
    checkout,
    commonDir,
    /** Whether the command registered the checkout. The shell status can belong to a later command. */
    added: async () => (await registrations(git)).some(item => item.checkout === checkout),
    async created(ownerSessionId: string, actorSessionId: string): Promise<ReviewSource | undefined> {
      const after = await registrations(git)
      if (!claimable || !after.some(item => item.checkout === checkout && item.branch === name) || after.filter(item => item.branch === name).length !== 1) return
      const id = await checkoutGeneration(checkout, commonDir)
      // The same command can already have made commits, so the claim starts where the branch did.
      const start = (await read(git, "reflog", "show", "--format=%H", `refs/heads/${name}`)).split("\n").at(-1)
      if (!start || !COMMIT_ID.test(start)) return
      const repositoryId = new Bun.CryptoHasher("sha256").update(commonDir).digest("hex")
      return { id, ownerSessionId, actorSessionId, repositoryId, commonDir, checkout, branch: name,
        label: basename(dirname(commonDir)), start, upstream: start, head: start, commits: [], published: false }
    },
  }
}

/** Never absorb an intervening commit made outside an observed operation.
 *  During a rebase the checked-out HEAD is detached but the branch remains
 *  at the previous recorded tip until Git finishes. */
export async function isCurrent(access: RepositoryAccess, source: ReviewSource): Promise<boolean> {
  if (!await sameGeneration(source)) return false
  const git = new Git(source.checkout, access.run, access.signal)
  return (await git.run(["rev-parse", "--verify", "--quiet", `refs/heads/${source.branch}`], 1024, [0, 1])).stdout.trim() === source.head
}

/** Whether a rebase of the branch waits for its next step. Until it ends, HEAD names no branch, and the branch stays at
 *  the last commit before the rebase. */
async function isRebasing({ checkout }: ReviewSource, ref: string): Promise<boolean> {
  const gitDir = readGitMetadata(join(checkout, ".git"))?.gitDir
  if (!gitDir) return false
  const names = await Promise.all(["rebase-merge", "rebase-apply"].map(state => readFile(join(gitDir, state, "head-name"), "utf8").catch(() => "")))
  return names.some(name => name.trim() === ref)
}

/** Read the branch log, not a moving destination. A rebase names the new
 *  parent there even after the destination has advanced. A merge incorporates
 *  its second parent; no commit from that side enters the session chain. */
export async function advance(access: RepositoryAccess, source: ReviewSource, actorSessionId: string): Promise<ReviewSource> {
  const git = new Git(source.checkout, access.run, access.signal)
  const ref = `refs/heads/${source.branch}`
  const branch = (await git.run(["symbolic-ref", "--quiet", "HEAD"], 4096, [0, 1])).stdout.trim()
  if (branch !== ref && !await isRebasing(source, ref)) throw new Error("Changed branch")
  const head = await read(git, "rev-parse", "--verify", ref)
  if (head === source.head) return source
  const entries = (await read(git, "reflog", "show", `-${COMMITS_MAX + 1}`, "--format=%H %gs", ref)).split("\n")
  const anchor = entries.findIndex(entry => entry.startsWith(`${source.head} `))
  if (anchor < 1 || !entries[0]?.startsWith(`${head} `)) throw new Error("Missing transition")
  let upstream = source.upstream
  for (const entry of entries.slice(0, anchor).toReversed()) {
    const [commit, ...words] = entry.split(" ")
    const message = words.join(" ")
    if (/^(rebase|pull) .*\(finish\):/.test(message)) {
      const onto = words.at(-1)
      if (!onto || !COMMIT_ID.test(onto)) throw new Error("Unknown rebase parent")
      upstream = onto
    } else if (fastForward.test(message) && commit) upstream = commit
    else if (message.startsWith("reset: moving to ") && commit) {
      if (commit === upstream || source.commits.includes(commit)) continue
      // A remote fast-forward after publication is a sync, never session history.
      if (!await read(git, "for-each-ref", "--count=1", `--points-at=${commit}`, "--format=%(refname)", "refs/remotes/")) throw new Error("Unknown reset target")
      await read(git, "merge-base", "--is-ancestor", source.head, commit)
      upstream = commit
    } else if (!/^(commit|merge|cherry-pick|revert|am|pull)(?:[: (])/.test(message)) throw new Error("Unknown transition")
  }
  const chain = await read(git, "rev-list", "--first-parent", "--parents", `--max-count=${COMMITS_MAX + 1}`, head, `^${upstream}`)
  const rows = chain ? chain.split("\n") : []
  if (rows.length > COMMITS_MAX) throw new Error("History too large")
  const commits: string[] = []
  for (const row of rows.toReversed()) {
    const [commit, parent, merged, extra] = row.split(" ")
    if (!commit || !parent || extra) throw new Error("Uncertain parent")
    if (merged && merged !== upstream && !source.commits.includes(commit)) {
      await read(git, "merge-base", "--is-ancestor", upstream, merged)
      upstream = merged
    }
    commits.push(commit)
  }
  await read(git, "merge-base", "--is-ancestor", upstream, head)
  // A fast-forward can bring the session's own earlier work back on the
  // upstream side. Keep that segment so the frame can subtract it there.
  const incorporated = source.commits.length > 0 && upstream !== source.upstream &&
    (await git.run(["--no-replace-objects", "merge-base", "--is-ancestor", source.head, upstream], 1024, [0, 1])).exitCode === 0
  const segment = incorporated ? { id: `${source.id.split(":")[0]}:${upstream}`, start: upstream } : {}
  return { ...source, ...segment, head, actorSessionId, commits, upstream }
}
