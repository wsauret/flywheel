import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { ExperimentWorktreeCreatedFact } from "../state/facts.js"

interface ExperimentWorktreeInput {
  readonly workDir: string
  /** The chat's current directory, read at this use. */
  readonly executionCwd: string
  readonly projectRoot: string
  readonly run: OwnedCommandRunner
  readonly canonicalize?: (path: string) => Promise<string>
}

/** The canonical path of a Git worktree root of this project's repository that
 *  is also the chat's current directory: the project checkout itself, or a
 *  linked worktree that the chat moved into. */
export async function locateExperimentWorktree(input: ExperimentWorktreeInput): Promise<string> {
  const canonicalize = input.canonicalize ?? realpath
  const candidate = await canonicalize(isAbsolute(input.workDir) ? input.workDir : resolve(input.executionCwd, input.workDir))
  const executionCwd = await canonicalize(input.executionCwd)
  if (candidate !== executionCwd) throw new Error("Experiment work_dir must equal the session's current directory.")

  const placement = await input.run(["git", "-C", candidate, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
  const [gitRoot, commonDir] = placement.stdout.trim().split("\n")
  if (placement.exitCode !== 0 || !gitRoot || !commonDir) throw new Error("Experiment work_dir must be a Git worktree root.")
  if (await canonicalize(gitRoot) !== candidate) throw new Error("Experiment work_dir must equal the Git worktree root.")
  const project = await input.run(["git", "-C", input.projectRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"])
  const projectCommonDir = project.stdout.trim()
  if (project.exitCode !== 0 || !projectCommonDir || await canonicalize(commonDir) !== await canonicalize(projectCommonDir)) {
    throw new Error("Experiment work_dir must be a worktree of this project's repository.")
  }
  return candidate
}

/** Admits the worktree that `locateExperimentWorktree` finds only when it holds
 *  no uncommitted or untracked change. */
export async function validateExperimentWorktree(input: ExperimentWorktreeInput): Promise<string> {
  const workDir = await locateExperimentWorktree(input)
  const status = await input.run(["git", "-C", workDir, "status", "--porcelain", "--untracked-files=all"])
  if (status.exitCode !== 0) throw new Error("Git status failed for the experiment worktree.")
  if (status.stdout.length > 0) throw new Error("The experiment worktree must be clean.")
  return workDir
}

/** The worktree that one experiment owns: where it is, its branch, and the
 *  commit it started from. */
type ExperimentWorktree = ExperimentWorktreeCreatedFact["payload"]

/** A checkout of a large repository takes longer than an ordinary Git probe. */
const WORKTREE_ADD_TIMEOUT_MS = 5 * 60_000
const SLUG_MAX_LENGTH = 40
/** Distinct from the `experiment/` branches that finalize creates: a branch
 *  `experiment/<goal>` would block every `experiment/<goal>/...` branch. */
const BRANCH_PREFIX = "experiment-loop/"

/** A worktree that `createExperimentWorktree` made, and its removal while
 *  nothing used it yet. */
interface CreatedExperimentWorktree {
  readonly worktree: ExperimentWorktree
  /** Removes the worktree and its branch, without force: Git refuses a
   *  worktree that holds work. */
  readonly discard: () => Promise<void>
}

/** Creates the experiment's own worktree (PI-AGENT-150): a new branch named
 *  from the goal, from the HEAD of `from`, checked out beside the project root
 *  so that no session's scratch cleanup reaches it. A name that a directory or
 *  a branch already holds gets the next free number. Fails with Git's reason. */
export async function createExperimentWorktree(input: {
  readonly goal: string
  readonly from: string
  readonly projectRoot: string
  readonly run: OwnedCommandRunner
}): Promise<CreatedExperimentWorktree> {
  const [from, project] = await Promise.all([gitCommonDir(input.run, input.from), gitCommonDir(input.run, input.projectRoot)])
  if (from === null || from !== project) throw new Error("The session's current directory is not in this project's Git repository, so it cannot hold the experiment worktree.")
  const head = await input.run(["git", "-C", input.from, "rev-parse", "HEAD"])
  const baseCommit = head.stdout.trim()
  if (head.exitCode !== 0 || !baseCommit) throw new Error(`The experiment worktree needs a Git commit to start from: ${gitReason(head)}`)
  const { path, branch } = await freeWorktreeName(input)
  const discard = async () => {
    const removed = await input.run(["git", "-C", input.from, "worktree", "remove", path])
    if (removed.exitCode !== 0 || removed.timedOut) throw new Error(`git worktree remove failed: ${gitReason(removed)}`)
    await input.run(["git", "-C", input.from, "branch", "-d", branch])
  }
  const added = await input.run(["git", "-C", input.from, "worktree", "add", "-b", branch, path, baseCommit], { timeoutMs: WORKTREE_ADD_TIMEOUT_MS })
  if (added.exitCode !== 0 || added.timedOut) {
    // A failure after Git registered the worktree, such as a failing
    // post-checkout hook, leaves it and its branch behind.
    const listed = await input.run(["git", "-C", input.from, "worktree", "list", "--porcelain"])
    const remains = listed.stdout.split("\n").some((line) => line === `worktree ${path}`)
    const cleanup = remains ? await discard().then(() => "", (error: unknown) => ` The worktree ${path} on branch ${branch} remains: ${error instanceof Error ? error.message : String(error)}`) : ""
    throw new Error(`git worktree add failed: ${gitReason(added)}${cleanup}`)
  }
  return { worktree: { path, branch, baseCommit }, discard }
}

/** The canonical Git common directory of `directory`, or null outside Git. */
async function gitCommonDir(run: OwnedCommandRunner, directory: string): Promise<string | null> {
  const result = await run(["git", "-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"])
  const path = result.stdout.trim()
  return result.exitCode === 0 && path ? realpath(path) : null
}

/** The first worktree path and branch, named from the goal, that no directory
 *  and no branch holds yet. The path is canonical, as the validator compares
 *  it with the chat's directory. */
async function freeWorktreeName(input: { readonly goal: string; readonly from: string; readonly projectRoot: string; readonly run: OwnedCommandRunner }): Promise<{ path: string; branch: string }> {
  const slug = goalSlug(input.goal)
  const stem = join(await realpath(dirname(input.projectRoot)), `${basename(input.projectRoot)}-experiment-${slug}`)
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? "" : `-${number}`
    const path = `${stem}${suffix}`
    const branch = `${BRANCH_PREFIX}${slug}${suffix}`
    if (existsSync(path)) continue
    const taken = await input.run(["git", "-C", input.from, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    if (taken.exitCode !== 0) return { path, branch }
  }
}

function goalSlug(goal: string): string {
  const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, SLUG_MAX_LENGTH).replace(/^-+|-+$/g, "")
  return slug || "experiment"
}

function gitReason(result: OwnedCommandResult): string {
  return result.timedOut ? "it timed out" : result.stderr.trim() || `it exited ${String(result.exitCode)}`
}
