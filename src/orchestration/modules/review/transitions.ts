import { existsSync } from "node:fs"
import { readdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { containingGitEntry, isLinkedWorktree, readGitMetadata } from "../../../infra/platform/git-metadata.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { checkoutGeneration } from "./generation.js"
import { COMMIT_ID } from "./git/git-reads.js"
import { Git, LIST_MAX_BYTES } from "./git/git-run.js"

export interface RepositoryAccess {
  readonly projectRoot: string
  readonly run: OwnedCommandRunner
  readonly signal: AbortSignal
}

/** Git for the names and the order of commits. It reads no file of a checkout, so it needs none of the repository's own
 *  configuration, and each question is one process. */
export const historyGit = (access: RepositoryAccess, directory: string) => new Git(directory, access.run, access.signal, {})

export async function read(git: Git, args: readonly string[], answers?: readonly number[], stdin?: string): Promise<string> {
  const { stdout, cut } = await git.run(["--no-replace-objects", ...args], LIST_MAX_BYTES, answers, stdin)
  if (cut) throw new Error("History too large")
  return stdout.trimEnd()
}

const linesOf = (text: string) => text.split("\n").filter(Boolean)

/** A checkout of one of the project's repositories, as it stands now. */
export interface Place {
  readonly checkout: string
  readonly commonDir: string
  /** Names this checkout, and not another one that had its path before. */
  readonly generation: string
  /** Nobody works in a linked worktree by accident. A main checkout can hold anybody's edits. */
  readonly linked: boolean
}

async function projectRepository(access: RepositoryAccess, commonDir: string) {
  const project = containingGitEntry(access.projectRoot)
  const primary = project && readGitMetadata(project)?.commonDir
  return (primary && await realpath(primary) === commonDir) ||
    (basename(commonDir) === ".git" && commonDir.startsWith(join(access.projectRoot, "/")))
}

/** The checkout that holds `directory`. It starts no process. */
export async function placeOf(access: RepositoryAccess, directory: string): Promise<Place | undefined> {
  const entry = containingGitEntry(directory)
  const metadata = entry && readGitMetadata(entry)
  if (!metadata) return undefined
  const commonDir = await realpath(metadata.commonDir)
  if (!await projectRepository(access, commonDir)) return undefined
  const checkout = await realpath(dirname(entry))
  const linked = isLinkedWorktree(metadata)
  const generation = linked ? await checkoutGeneration(checkout, commonDir) : new Bun.CryptoHasher("sha256").update(checkout).digest("hex")
  return { checkout, commonDir, generation, linked }
}

/** One entry of the log of HEAD. */
export interface Move {
  readonly commit: string
  /** In whole seconds. */
  readonly at: number
  readonly message: string
}

/** How many moves, and how many commits of one branch, one command is followed through. */
const MOVES_MAX = 200

/** The message of a commit that no log explains. */
const NO_LOG = "commit"

/** The newest moves of HEAD or a branch, the newest first. A repository can keep no log, and a commit has none. Then its
 *  commit is the only one. A name that is gone has none. */
export async function headLog(git: Git, max = MOVES_MAX, of = "HEAD"): Promise<Move[]> {
  const log = await read(git, ["log", "-g", `-${max}`, "--no-show-signature", "--date=unix", "--format=%H%x00%gd%x00%gs", of, "--"], [0, 128])
  if (log) return linesOf(log).map(line => {
    const [commit = "", name = "", message = ""] = line.split("\0")
    return { commit, at: Number(/@\{(\d+)\}$/.exec(name)?.[1] ?? 0), message }
  })
  const head = await read(git, ["rev-parse", "--verify", "--quiet", `${of}^{commit}`], [0, 1, 128])
  return head ? [{ commit: head, at: 0, message: NO_LOG }] : []
}

export interface Moves {
  /** The commit before the first move. */
  readonly start: string
  /** The oldest first. */
  readonly moves: readonly Move[]
}

/** The moves of HEAD after `before`, or all of a checkout that did not exist before. */
export function movesAfter(log: readonly Move[], before: Pick<Move, "commit"> & Partial<Pick<Move, "at">> | undefined): Moves | undefined {
  const known = before && (before.at === undefined ? log.findIndex(({ commit }) => commit === before.commit)
    : log.findLastIndex(({ commit, at }) => commit === before.commit && at === before.at))
  const moves = (known === undefined || known < 0 ? [...log] : log.slice(0, known)).toReversed()
  const start = before?.commit ?? moves.shift()?.commit
  return start === undefined ? undefined : { start, moves }
}

const FAST_FORWARD = /^(merge|pull)(?: .*)?: Fast-forward$/
const MAKES_COMMIT = /^(am|cherry-pick|commit|merge|pull|rebase|revert)\b/
const PASSES = /\((start|finish|abort)\):/
/** Whether the move made its commit. One that only arrived, by a fast-forward, a checkout, a reset or the start of a
 *  rebase, was made elsewhere. */
export const isMade = ({ message }: Move) => MAKES_COMMIT.test(message) && !FAST_FORWARD.test(message) && !PASSES.test(message)
/** What the log says for a commit that each Git command makes, also when it goes on after a conflict. */
const COMMITS_OF = new Map([
  ["am", /^am\b/], ["cherry-pick", /^(cherry-pick|commit \(cherry-pick\))/], ["commit", /^commit\b/], ["merge", /^(merge\b|commit \(merge\))/],
  ["pull", /^pull\b/], ["rebase", /^rebase\b/], ["revert", /^(revert|commit: Revert)\b/],
])
/** Whether one of the Git commands `names` can have made the commit of the move. An empty name is one that only the shell
 *  knows. */
export const canMake = (names: readonly string[], { message }: Move) =>
  names.some(name => name === "" || (message === NO_LOG ? COMMITS_OF.has(name) : COMMITS_OF.get(name)?.test(message)))
export const isSwitch = ({ message }: Move) => message.startsWith("checkout: ")
export const isRebased = ({ message }: Move) => /^(rebase|pull)\b.*\(\w+\)/.test(message) && !PASSES.test(message)
/** Whether the move brought HEAD to a commit of the remote. */
const isArrival = ({ message }: Move) => /^pull\b/.test(message) || /\(start\):/.test(message)

/** Whether HEAD or the branch of the log was at `commit` at the second `at`. */
export function wasHead(log: readonly Move[], commit: string, at: number): boolean {
  const before = log.find(move => move.at < at)
  return before?.commit === commit || log.some(move => move.at === at && move.commit === commit && !isArrival(move))
}

/** The clock of file times moves in steps, of 10 ms on Linux and 16 ms on Windows, and so can be late by one. */
const FILE_CLOCK_STEP_MS = 20
/** Whether a log changed after `since`. A repository can keep its logs in another form, which does not tell. */
const writtenSince = (path: string, since: number) => stat(path).then(({ mtimeMs }) => mtimeMs >= since - FILE_CLOCK_STEP_MS, () => true)

export interface Row {
  readonly commit: string
  readonly parents: readonly string[]
}

const rowsOf = (text: string): Row[] => linesOf(text).map(row => {
  const [commit = "", ...parents] = row.split(" ")
  return { commit, parents }
})

/** The newest commits of the line that ends at `head`, the newest first, without those that `without` names. */
export async function firstParents(git: Git, head: string, without: readonly string[] = []): Promise<Row[]> {
  return rowsOf(await read(git, ["rev-list", "--first-parent", "--parents", `--max-count=${MOVES_MAX}`, head, ...without]))
}

/** All commits of `head` that `base` does not have, with their parents. The newest first, and each before its parents. */
export const historySince = async (git: Git, base: string, head: string): Promise<Row[]> =>
  rowsOf(await read(git, ["rev-list", "--topo-order", "--parents", head, `^${base}`]))

/** All commits of `head` that `base` does not have, the newest first. */
export const commitsSince = async (git: Git, base: string, head: string, max?: number): Promise<string[]> =>
  linesOf(await read(git, ["rev-list", ...(max === undefined ? [] : [`--max-count=${max}`]), head, `^${base}`]))

export const isAncestor = async (git: Git, commit: string, of: string): Promise<boolean> =>
  commit === of || (await git.run(["--no-replace-objects", "merge-base", "--is-ancestor", commit, of], 1024, [0, 1])).exitCode === 0

/** Which of the commits of `to` a rebase made again from a commit of `from` that is not in `own`. A rebase keeps the
 *  author, the time and the title. */
export async function othersRebased(git: Git, from: string, to: string, own: ReadonlySet<string>): Promise<Set<string>> {
  const text = await read(git, ["rev-list", "--left-right", "--format=%at %ae %s", `${from}...${to}`])
  const names = new Map<string, string>()
  const lines = text.split("\n")
  for (let i = 0; i + 1 < lines.length; i += 2) names.set((lines[i] ?? "").slice("commit ".length), lines[i + 1] ?? "")
  const others = new Set([...names].flatMap(([commit, name]) => commit.startsWith("<") && !own.has(commit.slice(1)) ? [name] : []))
  return new Set([...names].flatMap(([commit, name]) => commit.startsWith(">") && others.has(name) ? [commit.slice(1)] : []))
}

/** The commits of `old` that a push took off its branch and that no remote branch has any more. */
export const droppedSince = async (git: Git, old: string, head: string): Promise<Set<string>> =>
  new Set(linesOf(await read(git, ["rev-list", old, `^${head}`, "--not", "--remotes"])))

/** Whether another remote branch than `ref` got the files that the commits after `from` left at `to`, as after a squash on
 *  the remote. */
export async function hasLanded(git: Git, from: string, to: string, ref: string): Promise<boolean> {
  const raw = ["--raw", "--no-abbrev", "--no-renames"]
  const filesIn = (text: string) => linesOf(text).flatMap(line => /^:\S+ \S+ \S+ (\S+) \w+(\t.*)$/.exec(line)?.slice(1).join("") ?? [])
  const files = filesIn(await read(git, ["diff-tree", "-r", ...raw, from, to]))
  if (!files.length) return false
  const paths = files.map(file => file.slice(file.indexOf("\t") + 1))
  const landed = new Set(filesIn(await read(git, ["log", "--format=", ...raw, `^${from}`, `--exclude=${remoteName(ref)}`, "--remotes", "--", ...paths])))
  return files.every(file => landed.has(file))
}

/** A remote branch as `--exclude` before `--remotes` takes it. */
const remoteName = (ref: string) => ref.slice("refs/remotes/".length)

/** The branch of a remote branch, as the remote names it. */
export const branchAt = (ref: string) => remoteName(ref).replace(/^[^/]*\//, "")

/** What a push command can publish: the local name and the branch of each refspec. A branch that the command leaves to
 *  the configuration is undefined, and so is `specs` when only the shell knows what is pushed. */
export interface PushTarget {
  /** Undefined when the command does not name it, or gives a path or an address. */
  readonly remote: string | undefined
  readonly specs: readonly { readonly from: string; readonly to: string | undefined }[] | undefined
}

const PUSHES_ALL = new Set(["--all", "--branches", "--mirror"])
const PUSH_VALUES = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"])
const branchName = (name: string) => name.replace(/^refs\/heads\//, "")

/** Reads the arguments of a push, where an empty word stands for one that only the shell knows. Undefined when it
 *  publishes no branch, as a dry run or a deletion. */
export function pushTarget(args: readonly string[]): PushTarget | undefined {
  const words: string[] = []
  let isPlain = true
  let tags = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ""
    if (arg === "--dry-run" || arg === "--delete" || /^-[a-zA-Z]*[nd]/.test(arg.replace(/o.*/, ""))) return undefined
    if (arg === "" || PUSHES_ALL.has(arg) || arg.startsWith("--repo")) isPlain = false
    tags ||= arg === "--tags"
    if (PUSH_VALUES.has(arg)) i++
    else if (!arg.startsWith("-")) words.push(arg)
  }
  const [remote, ...names] = words
  if (!isPlain || names.some(name => name === ":" || name.includes("*"))) return { remote: undefined, specs: undefined }
  const specs = names.flatMap(name => {
    const [from = "", to] = name.replace(/^\+/, "").split(":")
    return from ? [{ from, to: to ? branchName(to) : from === "HEAD" || from === "@" ? undefined : branchName(from) }] : []
  })
  // Without a name, a push is of the branch that is checked out.
  if (!names.length && !tags) specs.push({ from: "HEAD", to: undefined })
  return specs.length ? { remote: remote && !/[/:]/.test(remote) ? remote : undefined, specs } : undefined
}

/** The local names that can have come to the remote branch `ref`. Undefined when only the shell knows them. */
export function pushedTo({ remote, specs }: PushTarget, ref: string): readonly string[] | undefined {
  if (remote !== undefined && !remoteName(ref).startsWith(`${remote}/`)) return []
  return specs?.flatMap(({ from, to }) => to === undefined || to === branchAt(ref) ? [from] : [])
}
/** One push, as the log of the branch of the remote tells it. */
export interface Push {
  readonly ref: string
  /** Undefined when the push made the branch. */
  readonly old: string | undefined
  readonly head: string
  readonly at: number
  /** What the other remote branches held when the push was made, as `rev-list` takes it after `--not`. */
  readonly beside: () => Promise<readonly string[]>
}

const MADE_BY_FETCH = /: storing head$/

/** The pushes since `since`, in milliseconds, the oldest first, from the log of all remote branches. One process, and one
 *  more for the first push of a branch. Without `max` it reads the whole log.
 *
 *  Git logs whole seconds. So in the second of `since`, a push counts only when it is the last one of its branch and the
 *  log was written after `since`. */
export async function pushesSince(git: Git, commonDir: string, since: number, max: number | null = MOVES_MAX): Promise<Push[]> {
  const log = await read(git, ["log", "-g", "--remotes", ...(max === null ? [] : [`-${max}`]), "--no-show-signature", "--date=unix", "--format=%H%x00%gD%x00%gs", "--"])
  const branches = Map.groupBy(linesOf(log).flatMap(line => {
    const [head = "", name = "", message = ""] = line.split("\0")
    const [, ref = "", at = "0"] = /^(.*)@\{(\d+)\}$/.exec(name) ?? []
    return ref ? [{ ref, head, at: Number(at), message }] : []
  }), ({ ref }) => ref)
  // Each first push asks for this of all other branches, so each branch is read once.
  const beforeLog = new Map<string, Promise<string>>()
  /** What the branch held before one of the entries. Undefined when it did not exist, or when Git has let that commit go. */
  const headBefore = async (ref: string, index: number) => {
    const known = branches.get(ref)?.[index + 1]?.head
    const old = known ?? await beforeLog.getOrInsertComputed(ref, () => read(git, ["rev-parse", "--verify", "--quiet", `${ref}@{${index + 1}}^{commit}`], [0, 1, 128]))
    return COMMIT_ID.test(old) ? old : undefined
  }
  const besideAt = (own: string, at: number) => async () => {
    const moved = [own]
    const held: string[] = []
    for (const [ref, entries] of branches) {
      const index = entries.findIndex(entry => entry.at <= at)
      if (ref === own || index === 0) continue
      moved.push(ref)
      const old = index > 0 ? entries[index]?.head : MADE_BY_FETCH.test(entries.at(-1)?.message ?? "") ? undefined : await headBefore(ref, entries.length - 1)
      if (old) held.push(old)
    }
    // The HEAD of a remote is another name of one of its branches.
    return [...held, ...["*/HEAD", ...moved.map(remoteName)].map(name => `--exclude=${name}`), "--remotes"]
  }
  const pushes: Push[] = []
  for (const [ref, entries] of branches) {
    for (const [index, { head, at, message }] of entries.entries()) {
      if (message !== "update by push" || (at + 1) * 1000 <= since) continue
      if (at * 1000 < since && (index > 0 || !await writtenSince(join(commonDir, "logs", ref), since))) continue
      pushes.push({ ref, old: await headBefore(ref, index), head, at, beside: besideAt(ref, at) })
    }
  }
  return pushes.toReversed().toSorted((a, b) => a.at - b.at)
}

/** The shared Git directory of each repository inside the project. */
export async function projectRepositories(access: RepositoryAccess): Promise<string[]> {
  const inside = await readdir(access.projectRoot, { withFileTypes: true })
  const entries = [containingGitEntry(access.projectRoot), ...inside.filter(entry => entry.isDirectory()).map(entry => join(access.projectRoot, entry.name, ".git"))]
  const commonDirs = new Set<string>()
  for (const entry of entries) {
    const common = entry && existsSync(entry) && readGitMetadata(entry)?.commonDir
    const commonDir = common && await realpath(common)
    if (commonDir && await projectRepository(access, commonDir)) commonDirs.add(commonDir)
  }
  return [...commonDirs]
}

/** The commit of each checkout of a repository. */
async function checkoutHeads(git: Git): Promise<Map<string, string>> {
  const records = await read(git, ["worktree", "list", "--porcelain", "-z"])
  return new Map(records.split("\0\0").flatMap(record => {
    const [root, revision] = record.split("\0")
    return root?.startsWith("worktree ") && revision?.startsWith("HEAD ") ? [[resolve(root.slice("worktree ".length)), revision.slice("HEAD ".length)] as const] : []
  }))
}

/** For a command whose place only the shell knows. Settles with each checkout that was added or moved since, and the
 *  commit that it had. */
export async function watchProject(access: RepositoryAccess, commonDirs: readonly string[]) {
  const list = (commonDir: string) => checkoutHeads(historyGit(access, commonDir)).catch(() => new Map<string, string>())
  const before = await Promise.all(commonDirs.map(list))
  return {
    moved: async () => (await Promise.all(commonDirs.map(async (commonDir, index) =>
      [...await list(commonDir)].flatMap(([checkout, head]) => {
        const was = before[index]?.get(checkout)
        return was === head ? [] : [{ checkout, before: was }]
      })))).flat(),
  }
}
