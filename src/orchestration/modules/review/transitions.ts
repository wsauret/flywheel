import { basename, dirname, join, resolve } from "node:path"
import { realpath } from "node:fs/promises"
import { resolveCanonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import { containingGitEntry, readGitMetadata } from "../../../infra/platform/git-metadata.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { COMMIT_ID, COMMITS_MAX } from "./git/git-reads.js"
import { Git } from "./git/git-run.js"
import { checkoutGeneration, sameGeneration } from "./generation.js"
import type { ReviewSource } from "./ownership.js"

async function read(git: Git, ...args: string[]) {
  const { stdout, cut } = await git.run(["--no-replace-objects", ...args], 256 * 1024)
  if (cut) throw new Error("History too large")
  return stdout.trimEnd()
}

interface Registration {
  readonly checkout: string
  readonly branch: string
  readonly head: string
}

async function registrations(git: Git): Promise<Registration[]> {
  const records = await read(git, "worktree", "list", "--porcelain", "-z")
  return records.split("\0\0").flatMap(record => {
    const [root, revision, ref] = record.split("\0")
    if (!root?.startsWith("worktree ") || !revision?.startsWith("HEAD ") || !ref?.startsWith("branch refs/heads/")) return []
    return [{ checkout: resolve(root.slice(9)), head: revision.slice(5), branch: ref.slice(18) }]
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

/** In a shared checkout an existing tip is not a new contribution. Only a
 *  commit-producing reflog entry after this command needs an attribution warning. */
export async function observeShared(access: RepositoryAccess, cwd: string) {
  const entry = containingGitEntry(cwd)
  const common = entry && readGitMetadata(entry)?.commonDir
  if (!common) return
  const commonDir = await realpath(common)
  if (!await projectRepository(access, commonDir)) return
  const git = new Git(cwd, access.run, access.signal)
  const head = async () => (await git.run(["rev-parse", "--verify", "--quiet", "HEAD"], 1024, [0, 1])).stdout.trim()
  const before = await head()
  return async () => {
    const commit = await head()
    if (!commit || commit === before) return
    const message = await read(git, "reflog", "show", "-1", "--format=%gs", "HEAD")
    if (fastForward.test(message) || /^(checkout|reset):/.test(message)) return
    return { commonDir, commit }
  }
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

/** Refuse an existing branch or registration, even if its checkout is clean. */
export async function prepareAdd(access: RepositoryAccess, cwd: string, args: readonly string[]) {
  let branch: string | undefined
  let path: string | undefined
  let options = true
  for (let i = 0; i < args.length; i++) {
    // SAFETY: the loop checks the argument index after each option consumes its values.
    const arg = args[i]!
    if (!options) path ??= arg
    else if (arg === "--") options = false
    else if (arg === "-b") branch = args[++i]
    else if (arg.startsWith("-b")) branch = arg.slice(2)
    else if (["--track", "--no-track", "--lock", "--quiet", "-q"].includes(arg)) continue
    else if (arg.startsWith("-")) return
    else path ??= arg
  }
  if (!path) return
  const checkout = await resolveCanonicalPathWithMissingTail(resolve(cwd, path))
  branch ??= basename(checkout)
  const git = new Git(cwd, access.run, access.signal)
  const commonDir = await realpath(await read(git, "rev-parse", "--path-format=absolute", "--git-common-dir"))
  if (!await projectRepository(access, commonDir)) return
  const before = await registrations(git)
  if (before.some(item => item.checkout === checkout || item.branch === branch)) return
  const existing = await git.run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], 1024, [0, 1])
  if (existing.exitCode === 0) return
  return {
    checkout,
    async created(ownerSessionId: string, actorSessionId: string): Promise<ReviewSource | undefined> {
      const after = await registrations(git)
      const gained = after.find(item => item.checkout === checkout && item.branch === branch)
      if (!gained || !COMMIT_ID.test(gained.head) || after.filter(item => item.branch === branch).length !== 1) return
      const id = await checkoutGeneration(checkout, commonDir)
      const local = new Git(checkout, access.run, access.signal)
      const first = await read(local, "reflog", "show", "-2", "--format=%H", `refs/heads/${gained.branch}`)
      if (first !== gained.head || await read(local, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all")) return
      const repositoryId = new Bun.CryptoHasher("sha256").update(commonDir).digest("hex")
      return { id, ownerSessionId, actorSessionId, repositoryId, commonDir, checkout, branch: gained.branch,
        label: basename(dirname(commonDir)), start: first, upstream: first, head: first, commits: [], published: false }
    },
  }
}

/** Never absorb an intervening commit made outside an observed operation.
 *  During a rebase the checked-out HEAD is detached but the branch remains
 *  at the previous recorded tip until Git finishes. */
export async function requireCurrent(access: RepositoryAccess, source: ReviewSource): Promise<void> {
  if (!await sameGeneration(source)) throw new Error("Checkout unavailable")
  const git = new Git(source.checkout, access.run, access.signal)
  if (await read(git, "rev-parse", "--verify", `refs/heads/${source.branch}`) !== source.head) throw new Error("Unobserved branch change")
}

/** Read the branch log, not a moving destination. A rebase names the new
 *  parent there even after the destination has advanced. A merge incorporates
 *  its second parent; no commit from that side enters the session chain. */
export async function advance(access: RepositoryAccess, source: ReviewSource, actorSessionId: string): Promise<ReviewSource> {
  const git = new Git(source.checkout, access.run, access.signal)
  const ref = `refs/heads/${source.branch}`
  if (await read(git, "symbolic-ref", "HEAD") !== ref) throw new Error("Changed branch")
  const head = await read(git, "rev-parse", "--verify", "HEAD")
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
