import { Effect, Schema } from "effect"
import { containsSecret } from "../../../../infra/redact-secrets.js"
import { parseBashResultDetails } from "../../../agent-runtime/tools/bash/bash.js"
import type { DispatchedToolContext, RuntimeTool, ToolResult } from "../../../agent-runtime/tools/types.js"
import { DEFAULT_BASELINE_SAMPLES } from "../measurement/baseline.js"
import { parseMetricLines } from "../measurement/metric-lines.js"
import { labelResult, measuredNoiseFloor, sortedMedian } from "../state/result-analysis.js"

const text = Schema.String.check(Schema.isPattern(/\S/))
const Procedure = Schema.Struct({
  brief: text,
  metric: Schema.String.check(Schema.isPattern(/^[\w.µ]+$/)),
  unit: text,
  direction: Schema.Literals(["lower", "higher"]),
  measure: text,
  checks: text,
  cwd: Schema.optionalKey(text),
  deterministic: Schema.optionalKey(Schema.Boolean),
})
const decodeCall = Schema.decodeUnknownOption(Schema.Union([
  Schema.Struct({ action: Schema.Literal("baseline"), ...Procedure.fields }),
  Schema.Struct({ action: Schema.Literal("trial"), idea: text }),
  Schema.Struct({ action: Schema.Literal("status") }),
]), { onExcessProperty: "error" })

const attempt = { idea: text, call: Schema.String }
const Reading = Schema.Struct({ ...attempt, samples: Schema.Array(Schema.Finite).check(Schema.isNonEmpty()) })
const ComparisonSchema = Schema.Struct({
  cwd: Schema.String,
  environment: Schema.optionalKey(Schema.String),
  procedure: Procedure,
  baseline: Reading,
  best: Schema.optionalKey(Reading),
  last: Schema.optionalKey(Schema.Union([
    Schema.Struct({ verdict: Schema.Literal("gain") }),
    Schema.Struct({ verdict: Schema.Literals(["within_noise", "regression"]), ...Reading.fields }),
    Schema.Struct({ verdict: Schema.Literals(["measurement_failed", "checks_failed"]), ...attempt }),
  ])),
})
type Comparison = typeof ComparisonSchema.Type
const readComparison = Schema.decodeUnknownSync(Schema.fromJsonString(ComparisonSchema))
const KEY = "comparison"

function score(reading: typeof Reading.Type) {
  return { ...reading, median: sortedMedian(reading.samples), spread: measuredNoiseFloor(reading.samples) ?? 0 }
}

function status(current: Comparison) {
  const best = score(current.best ?? current.baseline)
  const { last } = current
  return {
    ...current, baseline: score(current.baseline), best,
    last: last?.verdict === "gain" ? { ...best, ...last } : last && "samples" in last ? { ...score(last), verdict: last.verdict } : last,
    source: "Scores only. Check the files before continuing.",
  }
}

function failed(content: string): ToolResult {
  return { outcome: "error", content }
}

function assessment(current: Comparison, samples: readonly number[]) {
  const { baseline, procedure } = current
  const best = score(current.best ?? baseline)
  const noise = Math.max(measuredNoiseFloor(baseline.samples) ?? 0, best.spread, measuredNoiseFloor(samples) ?? 0)
  const median = sortedMedian(samples)
  const verdict = labelResult(median, best.median, noise, procedure.direction)
  // The pooled median can still win when the confirmation alone did not.
  if (verdict === "gain" && samples.length > DEFAULT_BASELINE_SAMPLES) {
    const repeat = sortedMedian(samples.slice(DEFAULT_BASELINE_SAMPLES))
    return { verdict: labelResult(repeat, best.median, noise, procedure.direction), close: false }
  }
  return { verdict, close: verdict === "gain" && Math.abs(median - best.median) < 2 * noise }
}

async function measure(tools: ReadonlyMap<string, RuntimeTool>, context: DispatchedToolContext, procedure: typeof Procedure.Type, current?: Comparison) {
  const batch = context.createNestedToolDispatchBatch({
    tools, parentToolUseId: context.toolUseId,
    ...(context.signal ? { signal: context.signal } : {}),
    ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
  })
  const run = async (step: "measure" | "checks") => {
    context.signal?.throwIfAborted()
    const summary = step === "measure" ? "Measure optimization sample" : "Run comparison checks"
    const { result } = await Effect.runPromise(batch.execute("bash", {
      summary, command: procedure[step], raw_output: true, ...(procedure.cwd ? { cwd: procedure.cwd } : {}),
    }))
    if (result.outcome === "interrupted") return result
    // A nonzero exit is an ordinary bash result. A detached command has no exit yet.
    const details = result.outcome === "ok" ? parseBashResultDetails(result.details ?? {}) : undefined
    if (details?.exitCode !== 0 || details.hiddenFailure) {
      const reason = typeof result.content === "string" ? result.content : "See the command result."
      return failed(`Comparison ${step} did not pass. No score recorded.\n${reason}`)
    }
    return result.commandOutput?.output ?? ""
  }
  try {
    const samples: number[] = []
    const count = procedure.deterministic ? 1 : DEFAULT_BASELINE_SAMPLES
    for (let round = 0; round < 2; round++) {
      for (let index = 0; index < count; index++) {
        const output = await run("measure")
        if (typeof output !== "string") return { error: output, verdict: "measurement_failed" } as const
        const value = parseMetricLines(output).get(procedure.metric)
        if (value === undefined) return {
          error: failed(`Sample ${samples.length + 1} did not emit a finite METRIC ${procedure.metric}=value. No score recorded.\n${output.slice(-1000)}`),
          verdict: "measurement_failed",
        } as const
        samples.push(value)
      }
      // Below twice the noise floor, confirm once before the best can move.
      if (round !== 0 || !current || !assessment(current, samples).close) break
    }
    const checks = await run("checks")
    return typeof checks === "string" ? samples : { error: checks, verdict: "checks_failed" } as const
  } finally {
    await Effect.runPromise(batch.close())
  }
}

/** One comparison on the current conversation branch. The planner binds the agent's own shell before execution. */
export function optimizationTool(tools: ReadonlyMap<string, RuntimeTool> = new Map()): RuntimeTool {
  return {
    name: "optimize",
    action: "shell_exec",
    description: "Call alone. baseline starts or replaces a comparison: give brief (goal, workload, scope, limits), metric, unit, direction, measure and checks. Use non-mutating commands. measure must print METRIC name=value for the named metric. Three samples, then checks; set deterministic only for an exact single sample. trial takes only idea and repeats that procedure on your edits. Beat the best median by more than the largest spread. A gain below twice that spread gets three more samples before checks. status reads the current branch without running commands. No files are saved or restored.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["baseline", "trial", "status"] },
        brief: { type: "string" }, metric: { type: "string" }, unit: { type: "string" },
        direction: { type: "string", enum: ["lower", "higher"] },
        measure: { type: "string" }, checks: { type: "string" }, deterministic: { type: "boolean" },
        cwd: { type: "string", description: "Baseline only. Run every command in the copy you will edit." },
        idea: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    directOnly: "A comparison records its result on its own conversation branch.",
    deferUntilAssistantCommitted: true,
    gateAdmission: "none",
    isConcurrencySafe: false,
    async execute(input, context) {
      if (context.messageCallCount && context.messageCallCount() !== 1) return failed("Call optimize alone so edits and measurements cannot overlap.")
      const decoded = decodeCall(input)
      if (decoded._tag === "None") return failed("Use baseline with brief, metric, unit, direction, measure, checks and optional cwd and deterministic; trial with only idea; or status alone.")
      if (containsSecret(JSON.stringify(input))) return failed("Do not put secrets in a comparison.")
      const state = await context.openToolState?.()
      if (!state) return failed("A comparison needs a conversation that can record its results.")
      const saved = new Map(state.values()).get(KEY)
      const call = decoded.value
      const current = saved === undefined || call.action === "baseline" ? undefined : readComparison(saved)
      if (call.action === "status") return { outcome: "ok", content: current ? JSON.stringify(status(current)) : "No baseline on this branch." }
      const procedure = call.action === "baseline" ? Procedure.make(call) : current?.procedure
      if (!procedure) return failed("Measure a baseline before a trial.")
      const cwd = context.executionCwd
      const environment = context.executionEnvironment?.label
      if (current && (current.cwd !== cwd || current.environment !== environment)) {
        return failed("The directory or execution environment changed. Check status and return to the baseline conditions before a trial.")
      }
      const samples = await measure(tools, context, procedure, current)
      const identity = { idea: call.action === "baseline" ? "original" : call.idea, call: context.toolUseId }
      const save = (next: Comparison) => () => state.reserve([[KEY, JSON.stringify(next)]])
      if (!Array.isArray(samples)) {
        if (!current || samples.error.outcome !== "error") return samples.error
        return {
          ...samples.error, toolStateOutlivesError: true,
          reserveToolState: save({ ...current, last: { ...identity, verdict: samples.verdict } }),
        }
      }
      const reading = Reading.make({ ...identity, samples })
      const result = score(reading)
      const verdict = current ? assessment(current, samples).verdict : "baseline"
      const next: Comparison = current && verdict !== "baseline"
        ? verdict === "gain" ? { ...current, best: reading, last: { verdict } } : { ...current, last: { ...reading, verdict } }
        : { cwd, ...(environment ? { environment } : {}), procedure, baseline: reading }
      return {
        outcome: "ok",
        content: JSON.stringify({ verdict, result, metric: procedure.metric, unit: procedure.unit, ...(current ? { comparedTo: score(current.best ?? current.baseline) } : {}) }),
        reserveToolState: save(next),
      }
    },
  }
}
