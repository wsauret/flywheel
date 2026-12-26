import { normalize } from "node:path"
import type { CommandOutcome } from "../../../protocol/commands/command-catalog-protocol-types.js"
import type { CommandMethod, CommandPrompt } from "../../app-service/definitions/commands/command-host.js"
import type { ExperimentSnapshot } from "./state/projection.js"
import type { ExperimentWorktreeCreatedFact } from "./state/facts.js"
import { parseExperimentCharter } from "./charter.js"

type ExperimentWorktree = ExperimentWorktreeCreatedFact["payload"]

const USAGE = "Usage: /experiment [design <goal>|start|off|clear [discard]|finalize|override|dashboard]"
const HELP = [
  USAGE,
  "",
  "design <goal> creates a worktree for the experiment, moves this session into it, drafts the charter, and starts the loop.",
  "start validates the committed charter and starts the experiment loop, in a new worktree when this session is in the project's checkout.",
  "off leaves experiment mode.",
  "clear leaves experiment mode and clears its selected working directory.",
  "clear discard also discards an interrupted experiment operation and leaves the worktree as it is.",
  "finalize leaves experiment mode, audits the kept experiments, and turns them into clean, reviewable branches.",
  "override overrides the findings that stand on the newest finalize audit, so finalize can create its branches.",
  "dashboard opens the experiment dashboard.",
].join("\n")

const LOOP_START = [
  "Read .experiment/charter.md, then call init_experiment with the charter's values.",
  "init_experiment measures the unchanged code to set the baseline and the noise floor; set a lower baseline_runs only for a slow measurement.",
  "Then make your first change, call run_experiment, log it, and loop.",
  "You must call run_experiment exactly once before each log_experiment. Do not run the measure or checks commands yourself.",
  "Never push the experiment branch or publish its commits, also after the loop stops: the person runs /experiment finalize, which audits the kept changes first.",
].join(" ")

export interface ExperimentCommandDeps {
  readonly projectRoot: string
  /** The chat's current directory when the command runs. */
  readonly currentDirectory: string
  readonly snapshot: () => Promise<Pick<ExperimentSnapshot, "mode" | "worktrees"> | undefined>
  readonly readCharter: () => Promise<string | null>
  /** The canonical worktree root that the charter's work_dir names, which must
   *  be the chat's current directory. */
  readonly locateWorktree: (workDir: string) => Promise<string>
  /** As `locateWorktree`, but fails when the worktree holds uncommitted or
   *  untracked changes. */
  readonly validateWorktree: (workDir: string) => Promise<string>
  /** True when HEAD holds the charter and its scripts as the worktree has them. */
  readonly filesAreCommitted: (workDir: string) => Promise<boolean>
  readonly activate: (workDir: string) => Promise<void>
  /** Creates the experiment's own worktree from the person's current commit,
   *  with its removal for a turn that could not start. */
  readonly createWorktree: (goal: string) => Promise<{ readonly worktree: ExperimentWorktree; readonly discard: () => Promise<void> }>
  /** Records that the experiment owns the worktree. */
  readonly recordWorktree: (worktree: ExperimentWorktree) => Promise<void>
  /** Shows the person one line of progress without starting a turn. */
  readonly progress: (message: string) => Promise<void>
  /** Leaves experiment mode and retires the hold of a live run; `discard`
   *  also retires the holds of interrupted work. */
  readonly stop: (workDir: string | null, discard: boolean) => Promise<void>
  readonly prompt: (input: CommandPrompt) => Promise<boolean>
  readonly startMethod: (input: CommandMethod) => Promise<CommandOutcome>
  readonly interrupt: () => void
  readonly interruption: () => Promise<string | undefined>
  /** The person's override of the standing findings of the newest finalize audit. */
  readonly overrideAudit: () => { readonly commit: string; readonly findings: readonly string[] } | undefined
}

const HANDLED: CommandOutcome = { kind: "none" }
const INTERRUPTION_KEPT = "Experiment mode is off. An interrupted experiment operation remains. Run /experiment clear discard to discard it and leave the experiment worktree as it is."
const refused = (message: string): CommandOutcome => ({ kind: "warning", message })

/** Tells the agent where its experiment runs. The chat moves there through
 *  its own recorded action (ARCH-DIRECTORIES-027). */
function worktreeContext(worktree: ExperimentWorktree): string {
  return `Flywheel created this experiment's worktree at ${worktree.path} on the new local branch ${worktree.branch}, from commit ${worktree.baseCommit}. Before you read or write anything, call change_directory with path ${worktree.path}, alone in its message. The charter, its scripts, and the loop live there; leave the person's checkout as it is.`
}

/** Creates the experiment's own worktree (PI-AGENT-150) and starts the turn
 *  that works there, or removes the worktree when that turn cannot start. */
async function startInNewWorktree(goal: string, deps: ExperimentCommandDeps, startTurn: (context: string) => Promise<CommandOutcome>): Promise<CommandOutcome> {
  await deps.progress("Creating the experiment worktree...")
  const { worktree, discard } = await deps.createWorktree(goal)
  // Recorded before the turn starts, so that turn already finds the worktree
  // that it may start the loop in.
  let started: CommandOutcome
  try {
    await deps.recordWorktree(worktree)
    started = await startTurn(worktreeContext(worktree))
  } catch (error) {
    started = refused(error instanceof Error ? error.message : String(error))
  }
  if (started.kind === "none") return started
  const remains = await discard().then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
  if (remains === undefined) return started
  return refused(`${"message" in started ? `${started.message} ` : ""}The worktree ${worktree.path} on branch ${worktree.branch} remains, because Git could not remove it: ${remains}`)
}

/** Tells the finalize method which worktree the experiment owns and where to move back to. */
function finalizeContext(worktree: ExperimentWorktree, projectRoot: string): string {
  return `This experiment owns the worktree ${worktree.path} on the local branch ${worktree.branch}, created from commit ${worktree.baseCommit}. The project root is ${projectRoot}.`
}

/** Executes one parsed `/experiment` command against its session-owned authorities. */
export async function executeExperimentCommand(argument: string | undefined, deps: ExperimentCommandDeps): Promise<CommandOutcome> {
  const raw = argument?.trim() ?? ""
  if (!raw) return { kind: "message", message: HELP }
  if (raw === "dashboard") return { kind: "open", surface: "experiment-dashboard" }
  if (raw === "off") {
    await deps.stop((await deps.snapshot())?.mode.workDir ?? null, false)
    deps.interrupt()
    return HANDLED
  }
  if (raw === "clear" || raw === "clear discard") {
    const discard = raw === "clear discard"
    await deps.stop(null, discard)
    deps.interrupt()
    if (discard || !(await deps.interruption())) return HANDLED
    return { kind: "message", message: INTERRUPTION_KEPT }
  }
  if (raw === "design" || raw.startsWith("design ")) {
    const goal = raw.slice("design".length).trim()
    if (!goal) return refused("Usage: /experiment design <goal>")
    const interruption = await deps.interruption()
    if (interruption) return refused(interruption)
    if ((await deps.snapshot())?.mode.active) return refused("Experiment mode is active. Run /experiment off before you design another experiment.")
    return startInNewWorktree(goal, deps, (context) => deps.startMethod({ skill: "experiment-charter", label: "/experiment design", args: goal, context }))
  }
  if (raw === "finalize") {
    const interruption = await deps.interruption()
    if (interruption) return refused(interruption)
    // The loop ends first, as `off` ends it: its policy refuses the read-only
    // auditor the finalize method dispatches.
    const snapshot = await deps.snapshot()
    if (snapshot?.mode.active) {
      await deps.stop(snapshot.mode.workDir, false)
      deps.interrupt()
    }
    const worktree = snapshot?.worktrees.findLast((candidate) => candidate.path === deps.currentDirectory)
    return deps.startMethod({ skill: "experiment-finalize", label: "/experiment finalize", ...(worktree ? { context: finalizeContext(worktree, deps.projectRoot) } : {}) })
  }
  if (raw === "override") {
    const overridden = deps.overrideAudit()
    if (!overridden) return refused("No finalize audit finding stands.")
    return { kind: "message", message: [`Overrode the audit findings on ${overridden.commit}:`, ...overridden.findings.map((finding) => `- ${finding}`)].join("\n") }
  }
  if (raw !== "start") return refused(USAGE)
  const interruption = await deps.interruption()
  if (interruption) return refused(interruption)
  if ((await deps.snapshot())?.mode.active) return refused("Experiment mode is already active.")

  const markdown = await deps.readCharter()
  if (markdown === null) return refused("No committed .experiment/charter.md exists in this session's current directory.")
  try {
    const charter = parseExperimentCharter(markdown)
    // Agents edit only in a worktree (PI-AGENT-178), so a loop in the
    // project's checkout would measure a tree that its agent never changes.
    // The person's other uncommitted work there does not block a new worktree.
    const inCheckout = deps.currentDirectory === deps.projectRoot
    const workDir = await (inCheckout ? deps.locateWorktree(charter.workDir) : deps.validateWorktree(charter.workDir))
    if (!(await deps.filesAreCommitted(workDir))) {
      return refused("Commit .experiment/charter.md, .experiment/measure.sh, and .experiment/checks.sh before the experiment starts.")
    }
    const prompt = (context: string) => deps.prompt({ text: context, label: "/experiment start", context })
    if (inCheckout) {
      if (normalize(`${charter.workDir}/.`) !== ".") return refused(`The experiment runs in its own worktree, so the charter's work_dir must be ".", not "${charter.workDir}".`)
      return await startInNewWorktree(charter.name, deps, async (context) => {
        const dispatched = await prompt(`${context} It is a fresh checkout without ignored files, so install the dependencies that the charter's commands need. ${LOOP_START}`)
        return dispatched ? HANDLED : refused("The experiment could not start, because this session cannot take a turn.")
      })
    }
    await deps.activate(workDir)
    const dispatched = await prompt(`Experiment mode active. ${LOOP_START}`)
    return dispatched ? HANDLED : refused("The experiment was activated, but its start context could not be delivered.")
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error))
  }
}
