import { Schema } from "effect"
import type { ExperimentFact, ExperimentInitializedFact } from "../state/facts.js"
import type { ExperimentMeasuredBaseline } from "../state/types.js"
import { DEFAULT_BASELINE_SAMPLES } from "../measurement/baseline.js"
import type { ExperimentOperation } from "../operation-owner.js"
import type { InFlightWrite } from "../../../../infra/substrate/store/event-store-types.js"
import { measuredNoiseFloor } from "../state/result-analysis.js"
import { MANDATORY_PROTECTED_PATHS, parseExperimentCharter, type ExperimentCharter } from "../charter.js"
import { initExperimentSchema } from "../../../agent-runtime/tools/experiment-schemas.js"
import type { RuntimeTool, RuntimeToolInput } from "../../../agent-runtime/tools/types.js"
import { outsideWorktree } from "./run-experiment.js"

/** The model restates the charter in the tool's snake_case argument names;
 *  absent optional fields take the same defaults the charter parser applies. */
const InitExperimentInputSchema = Schema.Struct({
  name: Schema.String,
  metric_name: Schema.String,
  metric_unit: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Literals(["lower", "higher"])),
  measure_command: Schema.String,
  checks_command: Schema.optionalKey(Schema.NullOr(Schema.String)),
  work_dir: Schema.String,
  max_iterations: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  protected_paths: Schema.optionalKey(Schema.Array(Schema.String)),
  sealed_paths: Schema.optionalKey(Schema.Array(Schema.String)),
  baseline_runs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(DEFAULT_BASELINE_SAMPLES))),
})

/** The charter fields that `init_experiment` restates. */
type CharterConfiguration = Omit<ExperimentCharter, "baselineMetric" | "approval">

interface InitSnapshot {
  readonly mode: { readonly active: boolean; readonly workDir: string | null }
  readonly pendingWorktree: { readonly path: string } | null
  readonly configuration: unknown
  readonly segments: readonly { readonly workDir: string }[]
  readonly runs: readonly unknown[]
}

interface InitExperimentDependencies {
  readonly snapshot: () => Promise<InitSnapshot> | InitSnapshot
  /** Reads the charter in the given directory, the chat's current one. */
  readonly readCharter: (directory: string) => Promise<string>
  readonly validateWorktree: (input: { workDir: string; executionCwd: string; projectRoot: string }) => Promise<string>
  /** True when the worktree's HEAD holds the charter and its scripts. */
  readonly filesAreCommitted: (workDir: string) => Promise<boolean>
  /** Measures the unchanged worktree the given number of times. */
  readonly measureBaseline: (input: { workDir: string; measureCommand: string; metricName: string; samples: number; signal?: AbortSignal }) => Promise<ExperimentMeasuredBaseline>
  /** Records the facts in one commit, the last with the in-flight writes
   *  that retire the operation's hold: the activation of experiment mode
   *  in a created worktree when it is still off, the segment's
   *  configuration, and its measured baseline. */
  readonly record: (facts: readonly ExperimentFact[], inFlight: readonly InFlightWrite[]) => Promise<void>
  readonly operation: ExperimentOperation
  readonly parseCharter?: (markdown: string) => ExperimentCharter
}

export function createInitExperimentTool(deps: InitExperimentDependencies): RuntimeTool {
  return {
    name: "init_experiment",
    action: "shell_exec",
    description: "Initialize the active experiment from its approved charter and measure the unchanged code to set the baseline and noise floor.",
    inputSchema: initExperimentSchema,
    isConcurrencySafe: false,
    unboundedDuration: true,
    directOnly: "Its measurements can run longer than a script may.",
    execute: async (input, context) => {
      let admitted: { readonly charter: ExperimentCharter; readonly workDir: string; readonly segment: number; readonly baselineRuns: number; readonly activate: boolean }
      try {
        admitted = await deps.operation.begin(async () => {
          const snapshot = await deps.snapshot()
          const created = snapshot.mode.active ? null : snapshot.pendingWorktree
          if (!snapshot.mode.active && created === null) throw new Error("Experiment mode is not active.")
          // Before any check of the current directory, which can be the person's checkout.
          if (created !== null && context.executionCwd !== created.path) throw new Error(outsideWorktree(created.path))
          const charter = (deps.parseCharter ?? parseExperimentCharter)(await deps.readCharter(context.executionCwd))
          const { baselineRuns, ...supplied } = decodeInput(input)
          if (!sameConfig(charter, supplied)) throw new Error("init_experiment arguments do not match the active charter.")
          const workDir = await deps.validateWorktree({
            workDir: charter.workDir,
            executionCwd: context.executionCwd,
            projectRoot: context.projectRoot,
          })
          if (created !== null) {
            // The command that created the worktree is the person's go-ahead
            // for its loop (PI-AGENT-149). Mode turns on only with the
            // measured baseline, so a failed or stopped baseline leaves mode
            // off and the scripts open to repair. Only `/experiment start`
            // starts a loop again after a stop.
            if (!(await deps.filesAreCommitted(workDir))) throw new Error("Commit the experiment charter, measure script, and checks script before the loop starts.")
          } else if (snapshot.mode.workDir !== null && snapshot.mode.workDir !== workDir) throw new Error("The active experiment worktree does not match the charter.")
          return { charter, workDir, segment: snapshot.segments.length + 1, baselineRuns, activate: created !== null, command: charter.measureCommand }
        })
      } catch (error) {
        return failure(errorText(error))
      }

      const { charter, workDir, segment, baselineRuns, activate } = admitted
      let baseline: ExperimentMeasuredBaseline
      try {
        baseline = await deps.measureBaseline({
          workDir,
          measureCommand: charter.measureCommand,
          metricName: charter.metricName,
          samples: baselineRuns,
          ...(context.signal ? { signal: context.signal } : {}),
        })
      } catch (error) {
        // The baseline checks that the worktree is as it found it, so its
        // failure leaves nothing to inspect; only an unknown hold write does.
        await deps.operation.released().catch(() => deps.operation.failed())
        return failure(errorText(error))
      }
      const fact: ExperimentInitializedFact = {
        type: "experiment.initialized",
        version: 1,
        actor: "flywheel",
        payload: {
          segment,
          name: charter.name,
          metricName: charter.metricName,
          metricUnit: charter.metricUnit,
          direction: charter.direction,
          measureCommand: charter.measureCommand,
          checksCommand: charter.checksCommand,
          workDir,
          maxIterations: charter.maxIterations,
          protectedPaths: unique([...charter.protectedPaths, ...MANDATORY_PROTECTED_PATHS]),
          sealedPaths: unique(charter.sealedPaths),
        },
      }
      try {
        const activation: ExperimentFact[] = activate ? [{ type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active: true, workDir } }] : []
        const published = await deps.operation.completed((retirement) => deps.record([...activation, fact, {
          type: "experiment.baseline.measured",
          version: 1,
          actor: "flywheel",
          payload: { segment, commit: baseline.commit, samples: baseline.samples },
        }], retirement))
        if (!published) return failure("The experiment stopped during the baseline measurement. Nothing was recorded.")
      } catch (error) {
        deps.operation.failed()
        return failure(errorText(error))
      }
      return { outcome: "ok", content: initializedMessage(segment, baseline, charter.metricUnit) }
    },
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function initializedMessage(segment: number, baseline: ExperimentMeasuredBaseline, unit: string): string {
  const floor = measuredNoiseFloor(baseline.samples)
  const samples = baseline.samples.join(", ")
  const noise = floor === null
    ? "The noise floor was not measured (one sample), so results compare raw values."
    : `Noise floor: ${floor}${unit} (the spread of the samples). A result must beat the best kept result by more than this to count as a gain.`
  return `Experiment initialized as segment ${segment}. Baseline samples of the unchanged code: ${samples}. ${noise} Make your first change, then call run_experiment.`
}

function decodeInput(input: RuntimeToolInput): CharterConfiguration & { readonly baselineRuns: number } {
  const decoded = Schema.decodeUnknownSync(InitExperimentInputSchema)(input)
  return {
    baselineRuns: decoded.baseline_runs ?? DEFAULT_BASELINE_SAMPLES,
    name: decoded.name,
    metricName: decoded.metric_name,
    metricUnit: decoded.metric_unit ?? "",
    direction: decoded.direction ?? "lower",
    measureCommand: decoded.measure_command,
    checksCommand: decoded.checks_command ?? null,
    workDir: decoded.work_dir,
    maxIterations: decoded.max_iterations ?? null,
    protectedPaths: decoded.protected_paths ?? [],
    sealedPaths: decoded.sealed_paths ?? [],
  }
}

function sameConfig(charter: ExperimentCharter, supplied: CharterConfiguration): boolean {
  const { baselineMetric: _, approval: __, ...expected } = charter
  return JSON.stringify(expected) === JSON.stringify(supplied)
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function failure(content: string) {
  return { outcome: "error" as const, content }
}
