import { existsSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import { cleanEnvironment, GIT_TIMEOUT_MS, MAX_ANSWER_BYTES, parseTree, parseTreeChanges, type TreeChange, type TreeEntry } from "../../landing/git-directory.js"
import type { Leftover } from "../../messages/work-values.js"

const MAX_ITEMS = 1_000
const COMMIT_LEFT = /^checkout: moving from ([0-9a-f]{40}|[0-9a-f]{64}) to /

interface LeftoversInput {
  readonly run: OwnedCommandRunner
  readonly workTree: string
  /** The project's HEAD at the start, whose history the project has. */
  readonly head: string
  /** The agent's files now, and at the start. */
  readonly entries: ReadonlyMap<string, TreeEntry>
  readonly before: ReadonlyMap<string, TreeEntry>
  /** Nested repositories without a commit. */
  readonly nested: ReadonlySet<string>
}

/** The repository work on this machine whose content no landing brings back (ARCH-TOOLS-099). Only the content counts: a
 *  commit whose changes are in the files of the agent's directory lands with those files, so it is not named. The commits
 *  of the current branch are never named for that reason. */
export async function findLeftovers({ run, workTree, head, entries, before, nested }: LeftoversInput): Promise<readonly Leftover[]> {
  const at = (directory: string) => async (...args: readonly string[]): Promise<Uint8Array> => {
    const result = await run(["git", "--no-optional-locks", "-C", directory, ...args], { env: { ...cleanEnvironment(false), LC_ALL: "C" }, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_ANSWER_BYTES })
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed (exit ${result.exitCode ?? "none"})`)
    return result.stdoutBytes
  }
  const git = at(workTree)
  const text = async (...args: readonly string[]): Promise<string> => new TextDecoder().decode(await git(...args)).trimEnd()
  const lines = async (...args: readonly string[]): Promise<string[]> => (await text(...args)).split("\n").filter(line => line !== "")
  // Without its repository, the agent has no commit to lose.
  if (await text("rev-parse", "--verify", "HEAD^{commit}").then(() => false, () => true)) return []

  const isHere = ({ path, after }: TreeChange): boolean => {
    const here = entries.get(path)
    return after ? here?.id === after.id && here.mode === after.mode : here === undefined
  }
  const changes = async (from: string, to: string): Promise<readonly TreeChange[]> => {
    const [tree, other] = await lines("rev-parse", `${from}^{tree}`, `${to}^{tree}`)
    return parseTreeChanges(Buffer.concat([Buffer.from(`${tree} ${other}\n`), await git("diff-tree", "-r", "-z", "--no-renames", `${tree}`, `${other}`)]), 1)[0] ?? []
  }
  /** How many commits lead to `tip` that the project lacks, or zero when the files hold what they changed. */
  const commitsLost = async (tip: string): Promise<number> => {
    const count = Number(await text("rev-list", "--count", tip, "--not", head, "HEAD"))
    if (count === 0) return 0
    const [from] = await lines("merge-base", head, tip).catch(() => [])
    return from !== undefined && (await changes(from, tip)).every(isHere) ? 0 : count
  }
  const commits = (count: number): string => `${count} commit${count === 1 ? "" : "s"}`
  const lastOf = async (tip: string): Promise<string> => (await text("log", "-1", "--format=%s", tip)).slice(0, 200)

  const found: Leftover[] = []
  const worktrees = await otherWorktrees(text, workTree)
  for (const { path, tip, branch } of worktrees) {
    const uncommitted = new TextDecoder().decode(await at(path)("status", "--porcelain", "-z")).split("\0").filter(row => row !== "").length
    const lost = tip === undefined ? 0 : await commitsLost(tip)
    const parts = [...(uncommitted > 0 ? [`${uncommitted} uncommitted change${uncommitted === 1 ? "" : "s"}`] : []), ...(lost > 0 ? [`${commits(lost)}${branch === undefined ? "" : ` on branch ${branch}`}`] : [])]
    if (parts.length > 0) found.push({ kind: "worktree", name: path, detail: parts.join(", ") })
  }

  const inWorktrees = new Set(worktrees.map(({ branch }) => branch))
  const current = await text("rev-parse", "--symbolic-full-name", "HEAD")
  for (const ref of await lines("for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags")) {
    const isBranch = ref.startsWith("refs/heads/")
    const name = ref.slice(isBranch ? "refs/heads/".length : "refs/tags/".length)
    if (ref === current || (isBranch && inWorktrees.has(name))) continue
    // A tag can name something else than a commit.
    const tip = await text("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).catch(() => undefined)
    const lost = tip === undefined ? 0 : await commitsLost(tip)
    if (tip !== undefined && lost > 0) found.push({ kind: isBranch ? "branch" : "tag", name, detail: `${commits(lost)}, the last one: ${await lastOf(tip)}` })
  }

  for (const row of await lines("stash", "list", "--format=%gd %H %gs")) {
    const [name = "", id = ""] = row.split(" ", 2)
    const [, start = "", index, untracked] = (await text("rev-list", "--parents", "--no-walk", id)).split(" ")
    const added = untracked === undefined ? [] : [...parseTree(await git("ls-tree", "-r", "-z", untracked))].map(([path, after]): TreeChange => ({ path, before: undefined, after }))
    const files = [...await changes(start, id), ...added]
    // An index-only edit can survive in the stash after the file was put back. Otherwise the file is the final version.
    const changed = new Set(files.map(({ path }) => path))
    const staged = index === undefined ? [] : await changes(start, index)
    if (!files.every(isHere) || staged.some(change => !changed.has(change.path) && !isHere(change))) {
      found.push({ kind: "stash", name, detail: row.slice(name.length + id.length + 2) })
    }
  }

  // A commit that no branch has is left behind when the agent checks out something else. An amended one is not work.
  const left = new Set((await lines("log", "--walk-reflogs", "--format=%gs", "HEAD").catch(() => [])).flatMap(message => COMMIT_LEFT.exec(message)?.[1] ?? []))
  for (const tip of left) {
    if (Number(await text("rev-list", "--count", tip, "--not", "--all", "HEAD").catch(() => "0")) === 0) continue
    if (await commitsLost(tip) > 0) found.push({ kind: "commit", name: tip, detail: `on no branch: ${await lastOf(tip)}` })
  }

  const linked = new Set(worktrees.map(({ path }) => relative(realpathSync(workTree), path)))
  const repositories = [...[...entries].flatMap(([path, { mode }]) => mode === "160000" && before.get(path)?.mode !== "160000" ? [path] : []), ...nested]
  for (const path of new Set(repositories)) if (!linked.has(path)) found.push({ kind: "repository", name: join(workTree, path), detail: "a Git repository inside your directory" })
  return found.slice(0, MAX_ITEMS).map(({ kind, name, detail }) => ({ kind, name: name.slice(0, 4_096), detail: detail.slice(0, 1_000) }))
}

/** The other work trees of the agent's repository that exist. */
async function otherWorktrees(text: (...args: readonly string[]) => Promise<string>, workTree: string): Promise<{ readonly path: string; readonly tip?: string; readonly branch?: string }[]> {
  const own = realpathSync(workTree)
  return (await text("worktree", "list", "--porcelain", "-z")).split("\0\0").flatMap(record => {
    const field = (name: string): string | undefined => record.split("\0").find(line => line.startsWith(`${name} `))?.slice(name.length + 1)
    const path = field("worktree")
    if (path === undefined || path === own || !existsSync(path)) return []
    const [tip, branch] = [field("HEAD"), field("branch")?.replace("refs/heads/", "")]
    // A branch without a commit has zeros.
    return [{ path, ...(tip === undefined || /^0+$/.test(tip) ? {} : { tip }), ...(branch === undefined ? {} : { branch }) }]
  })
}