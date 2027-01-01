import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { captureExperimentTree } from "../git/git-operations.js"
import { withCleanCheckout } from "../measurement/clean-checkout.js"
import {
  runExperimentCommands,
  type ExperimentCommandResult,
} from "../measurement/experiment-command-runner.js"
import { experimentProxyIdentity, measureExperimentProxy, type ExperimentProxy } from "../measurement/proxy.js"
import type { ExperimentOperation } from "../operation-owner.js"
import type { ExperimentProxyMeasuredFact } from "../state/facts.js"
import type { ExperimentSnapshot } from "../state/projection.js"
import { FAILED_RESULT_STATUS, judgeResult, referenceProxyValue, withProxyReference } from "../state/result-analysis.js"
import type { ExperimentProxyValue, ExperimentSegmentAnalysis } from "../state/types.js"
import { runExperimentSchema } from "./experiment-schemas.js"
import type { RuntimeTool, RuntimeToolInput, ShellCommand } from "../../../agent-runtime/tools/types.js"

interface RunExperimentDependencies {
  readonly replay: () => Promise<ExperimentSnapshot | undefined>
  readonly operation: ExperimentOperation
  readonly run: OwnedCommandRunner
  readonly platform: NodeJS.Platform
  readonly scratchDir: string
  readonly prepareScratch: () => Promise<void>
  /** Records the proxy value of a reference tree on a new proxy identity. */
  readonly record: (fact: ExperimentProxyMeasuredFact) => Promise<void>
  readonly captureTree?: typeof captureExperimentTree
}

type Configuration = NonNullable<ExperimentSnapshot["configuration"]>

interface ScreeningProxy extends ExperimentProxy {
  readonly identity: string
}

const STOPPED = "Experiment mode stopped before the measurement ran. Nothing was measured or recorded."

const INTERRUPTED = "The measurement was interrupted. Nothing was recorded."

/** The loop measures, captures, and settles in one tree: the experiment's
 *  worktree, which must be the chat's current directory (PI-AGENT-150). */
export function outsideWorktree(workDir: string): string {
  return `The session's current directory is not the experiment worktree ${workDir}. Call change_directory with that path first.`
}

/** The proxy command of a `run_experiment` call, judged as the shell command
 *  it is, so the charter policy sees it as it sees a bash call. */
export function runExperimentShellCommand(input: Readonly<RuntimeToolInput>, executionCwd: string): ShellCommand | undefined {
  return typeof input.proxy_command === "string" ? { command: input.proxy_command, cwd: executionCwd } : undefined
}

export function createRunExperimentTool(deps: RunExperimentDependencies): RuntimeTool {
  const captureTree = (cwd: string) => (deps.captureTree ?? captureExperimentTree)({ cwd, scratchDir: deps.scratchDir, run: deps.run })
  return {
    name: "run_experiment",
    action: "shell_exec",
    description: "Run the active experiment's approved measurement and checks commands, and the agent's proxy when one is given.",
    inputSchema: runExperimentSchema,
    isConcurrencySafe: false,
    unboundedDuration: true,
    directOnly: "Its measurements can run longer than a script may.",
    execute: async (input, context) => {
      let configuration: Configuration
      let snapshot: ExperimentSnapshot
      let proxy: ScreeningProxy | null
      try {
        ({ configuration, snapshot, proxy } = await deps.operation.begin(async () => {
          const replayed = await deps.replay()
          if (replayed === undefined) throw new Error("Experiment state is unavailable.")
          if (!replayed.mode.active) throw new Error("Experiment mode is not active.")
          const current = replayed.configuration
          if (current === null) throw new Error("Experiment is not initialized.")
          if (replayed.mode.workDir !== current.workDir) {
            throw new Error("The active experiment worktree does not match the initialized experiment.")
          }
          if (context.executionCwd !== current.workDir) throw new Error(outsideWorktree(current.workDir))
          const currentSegmentRuns = replayed.runs.filter((run) => run.segment === current.segment)
          if (current.maxIterations !== null && currentSegmentRuns.length >= current.maxIterations) {
            throw new Error(`Experiment iteration limit reached (${current.maxIterations}).`)
          }
          const declared = proxyInput(input)
          // As bash is omitted then: a shell command can read any sealed path.
          if (declared !== null && current.sealedPaths.length > 0) throw new Error("A proxy cannot run while the charter seals paths, because a shell command could read them. Run run_experiment without proxy_command.")
          const screening = declared === null ? null : { ...declared, identity: await experimentProxyIdentity(declared, current.workDir, deps.run) }
          await deps.prepareScratch()
          return { configuration: current, snapshot: replayed, proxy: screening, command: current.measureCommand }
        }))
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error))
      }

      const { signal } = context
      let measuredTree: string | undefined
      try {
        const notes: string[] = []
        let analysis = snapshot.analysis
        if (proxy) analysis = await screenReference(deps, configuration, analysis, proxy, notes, signal)
        // A stop during the reference screening abandoned this run: no
        // command may start in the worktree and nothing more is recorded.
        if (deps.operation.snapshot().status !== "running") {
          deps.operation.failed()
          return failure(STOPPED)
        }
        measuredTree = await captureTree(configuration.workDir)
        const result = await runExperimentCommands({
          platform: deps.platform,
          cwd: configuration.workDir,
          measureCommand: configuration.measureCommand,
          checksCommand: configuration.checksCommand,
          timeoutSeconds: optionalNumber(input, "timeout_seconds"),
          checksTimeoutSeconds: optionalNumber(input, "checks_timeout_seconds"),
          run: deps.run,
          ...(signal ? { signal } : {}),
        })
        const primary = result.metrics[configuration.metricName]
        if (result.status !== "measurement_failed" && primary === undefined) {
          deps.operation.failed()
          return failure(`Measurement succeeded but did not emit primary METRIC "${configuration.metricName}".`)
        }
        let resultTree = await captureTree(configuration.workDir)
        let candidateProxy: ExperimentProxyValue | undefined
        if (proxy && result.status !== "measurement_failed") {
          // The proxy screens the tree that was measured, or nothing.
          if (resultTree !== measuredTree) {
            notes.push("The measurement or checks changed the candidate, so the proxy did not run on it.")
          } else {
            const measured = await measureExperimentProxy({ platform: deps.platform, cwd: configuration.workDir, command: proxy.command, metricName: configuration.metricName, run: deps.run, signal })
            const afterProxy = await captureTree(configuration.workDir)
            if (afterProxy !== resultTree) {
              notes.push("The proxy changed the candidate, so its value is not recorded and the result cannot be kept.")
              resultTree = afterProxy
            } else if ("value" in measured) {
              candidateProxy = { identity: proxy.identity, value: measured.value }
            } else {
              notes.push(`The proxy failed on this candidate: ${measured.failure}`)
            }
          }
        }
        signal?.throwIfAborted()
        await deps.operation.measured({
          status: result.status,
          metrics: result.metrics,
          durationMs: result.durationMs,
          measuredTree,
          resultTree,
          ...(candidateProxy === undefined ? {} : { proxy: candidateProxy }),
        })
        const assessment = assess(configuration, analysis, result, candidateProxy)
        return { outcome: "ok", content: [result.modelOutput, ...assessment, ...notes].join("\n") }
      } catch (error) {
        // An interrupt cut the command, so nothing was measured. Only a command that changed the worktree leaves work
        // for the person to inspect.
        const untouched = signal?.aborted === true && (measuredTree === undefined || measuredTree === await captureTree(configuration.workDir).catch(() => undefined))
        if (untouched) await deps.operation.released().catch(() => deps.operation.failed())
        else deps.operation.failed()
        return failure(signal?.aborted ? INTERRUPTED : error instanceof Error ? error.message : String(error))
      }
    },
  }
}

/** The segment with the reference tree's proxy value on this identity. A new
 *  identity measures the reference tree once, in a clean temporary worktree,
 *  and records the value before the candidate is compared with it. */
async function screenReference(
  deps: RunExperimentDependencies,
  configuration: Configuration,
  analysis: ExperimentSegmentAnalysis,
  proxy: ScreeningProxy,
  notes: string[],
  signal: AbortSignal | undefined,
): Promise<ExperimentSegmentAnalysis> {
  const commit = analysis.reference?.commit
  if (commit == null) {
    notes.push("The segment has no kept tree to screen yet, so this run has no proxy comparison.")
    return analysis
  }
  if (referenceProxyValue(analysis, proxy.identity) !== undefined) return analysis
  const measured = await withCleanCheckout(
    { cwd: configuration.workDir, commit, scratchDir: deps.scratchDir, run: deps.run },
    (dir) => measureExperimentProxy({ platform: deps.platform, cwd: dir, command: proxy.command, metricName: configuration.metricName, run: deps.run, signal }),
  )
  signal?.throwIfAborted()
  if (!("value" in measured)) {
    notes.push(`The proxy failed on the reference tree ${commit}, so this run has no proxy comparison: ${measured.failure}`)
    return analysis
  }
  if (deps.operation.snapshot().status !== "running") return analysis
  await deps.record({
    type: "experiment.proxy.measured",
    version: 1,
    actor: "flywheel",
    payload: { segment: configuration.segment, commit, identity: proxy.identity, value: measured.value },
  })
  notes.push(`New proxy identity ${proxy.identity}: measured the reference tree ${commit} at ${measured.value}.`)
  return withProxyReference(analysis, commit, proxy.identity, measured.value)
}

/** What the agent reads about one full result: its label against the
 *  reference, or that a failure left it without one, and the proxy's
 *  agreement with the measurement. */
function assess(configuration: Configuration, analysis: ExperimentSegmentAnalysis, { status, metrics }: ExperimentCommandResult, candidateProxy: ExperimentProxyValue | undefined): string[] {
  const failed = status === "passed" ? [] : [`Result: none, because the ${status === "checks_failed" ? "checks" : "measurement"} failed. Log it with status ${FAILED_RESULT_STATUS[status]}.`]
  const primary = metrics[configuration.metricName]
  const { reference, noiseFloor } = analysis
  if (status === "measurement_failed" || primary === undefined || reference === null) return failed
  const { label, inversion } = judgeResult(analysis, primary, candidateProxy)
  if (label === null) return failed
  const unit = configuration.metricUnit
  const floor = noiseFloor === null ? "noise floor not measured" : `noise floor ${noiseFloor}${unit}`
  const lines = status === "checks_failed" ? failed : [`Result: ${label.replace("_", " ")} (${primary}${unit} against ${reference.metric}${unit}${reference.commit === null ? "" : ` at ${reference.commit}`}, ${floor}).`]
  if (status === "passed" && label === "within_noise") lines.push("A keep of a result within noise needs simplification: true, and only for a genuine simplification.")
  if (candidateProxy === undefined) return lines
  const referenceProxy = referenceProxyValue(analysis, candidateProxy.identity)
  lines.push(`Proxy ${candidateProxy.identity}: ${candidateProxy.value} on this candidate${referenceProxy === undefined ? "" : `, ${referenceProxy} on the reference`}.`)
  if (inversion) {
    lines.push("Proxy inversion: the proxy ranked this candidate above the reference, but the full measurement ranked it below by more than the noise floor. The proxy is now suspect: rebuild it or stop using it before you screen more changes with it.")
  } else if (analysis.proxy.inverted.has(candidateProxy.identity)) {
    lines.push("This proxy is suspect after an earlier inversion: rebuild it or stop using it.")
  }
  return lines
}

/** The dispatcher has validated declared types; a proxy needs its command. */
function proxyInput(input: RuntimeToolInput): ExperimentProxy | null {
  const command = input.proxy_command
  const files = Array.isArray(input.proxy_files) ? input.proxy_files.filter((file): file is string => typeof file === "string") : []
  if (typeof command !== "string" || command.trim().length === 0) {
    if (files.length > 0) throw new Error("proxy_files needs proxy_command.")
    return null
  }
  return { command, files }
}

/** The dispatcher has already validated declared types, so a present value is a number. */
function optionalNumber(input: RuntimeToolInput, key: string): number | undefined {
  const value = input[key]
  return typeof value === "number" ? value : undefined
}

function failure(content: string) {
  return { outcome: "error" as const, content }
}
