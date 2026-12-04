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
  "design <goal> creates a worktree for the experiment, moves this chat into it, drafts the charter, and starts the loop.",
  "start validates the committed charter and starts the experiment loop.",
  "off leaves experiment mode.",
  "clear leaves experiment mode and clears its selected working directory.",
  "clear discard also discards an interrupted experiment operation and leaves the worktree as it is.",
  "finalize leaves experiment mode, audits the kept experiments, and turns them into clean, reviewable branches.",
  "override overrides the findings that stand on the newest finalize audit, so finalize can create its branches.",
  "dashboard opens the experiment dashboard.",
].join("\n")

const EXPERIMENT_START_CONTEXT = [
  "Experiment mode active.",
  "Read .experiment/charter.md, then call init_experiment with the charter's values.",
  "init_experiment measures the unchanged code to set the baseline and the noise floor; set a lower baseline_runs only for a slow measurement.",
  "Then make your first change, call run_experiment, log it, and loop.",
  "You must call run_experiment exactly once before each log_experiment. Do not run the measure or checks commands yourself.",
].join(" ")

export interface ExperimentCommandDeps {
  readonly projectRoot: string
  /** The chat's current directory when the command runs. */
  readonly currentDirectory: string
  readonly snapshot: () => Promise<Pick<ExperimentSnapshot, "mode" | "worktrees"> | undefined>
  readonly readCharter: () => Promise<string | null>
  readonly validateWorktree: (workDir: string) => Promise<string>
  readonly trackedFilesAreClean: (workDir: string) => Promise<boolean>
  readonly activate: (workDir: string) => Promise<void>
  /** Creates the experiment's own worktree from the person's current commit,
   *  with its removal for a method that could not start. */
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

/** Tells the charter method where its experiment runs. The chat moves there
 *  through its own recorded action (ARCH-DIRECTORIES-027). */
function designContext(worktree: ExperimentWorktree): string {
  return `Flywheel created this experiment's worktree at ${worktree.path} on the new local branch ${worktree.branch}, from commit ${worktree.baseCommit}. Before you read or write anything, call change_directory with path ${worktree.path}, alone in its message. The charter, its scripts, and the loop live there; leave the person's checkout as it is.`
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
    await deps.progress("Creating the experiment worktree...")
    const { worktree, discard } = await deps.createWorktree(goal)
    // Recorded before the method starts, so its first turn already finds
    // the worktree that it may start the loop in.
    let started: CommandOutcome
    try {
      await deps.recordWorktree(worktree)
      started = await deps.startMethod({ skill: "experiment-charter", label: "/experiment design", args: goal, context: designContext(worktree) })
    } catch (error) {
      started = refused(error instanceof Error ? error.message : String(error))
    }
    if (started.kind === "none") return started
    const remains = await discard().then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
    if (remains === undefined) return started
    return refused(`${"message" in started ? `${started.message} ` : ""}The worktree ${worktree.path} on branch ${worktree.branch} remains, because Git could not remove it: ${remains}`)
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
    const worktree = snapshot?.worktrees.find((candidate) => candidate.path === deps.currentDirectory)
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
  if (markdown === null) return refused("No committed .experiment/charter.md exists in this chat's current directory.")
  try {
    const charter = parseExperimentCharter(markdown)
    const workDir = await deps.validateWorktree(charter.workDir)
    if (!(await deps.trackedFilesAreClean(workDir))) {
      return refused("The experiment charter, measure script, and checks script must be tracked and the worktree must be clean.")
    }
    await deps.activate(workDir)
    const dispatched = await deps.prompt({ text: EXPERIMENT_START_CONTEXT, label: "/experiment start", context: EXPERIMENT_START_CONTEXT })
    return dispatched ? HANDLED : refused("The experiment was activated, but its start context could not be delivered.")
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error))
  }
}
