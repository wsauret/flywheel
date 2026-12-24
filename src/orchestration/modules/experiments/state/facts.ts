import { Schema } from "effect"
import { defineFact } from "../../../../infra/substrate/facts/event-registry.js"

const MetricDirectionSchema = Schema.Union([
  Schema.Literal("lower"),
  Schema.Literal("higher"),
])

const ExperimentRunStatusSchema = Schema.Union([
  Schema.Literal("keep"),
  Schema.Literal("discard"),
  Schema.Literal("crash"),
  Schema.Literal("checks_failed"),
])

/** Only `turn_end` is written. A reset once resumed the loop and wrote `compaction`, which history still holds. */
const ExperimentResumeReasonSchema = Schema.Union([
  Schema.Literal("turn_end"),
  Schema.Literal("compaction"),
])

const StringListSchema = Schema.Array(Schema.String)
const FiniteNumberRecordSchema = Schema.Record(Schema.String, Schema.Finite)
const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown)
const ProxyValueSchema = Schema.Struct({ identity: Schema.String, value: Schema.Finite })

const ExperimentModeChangedFactSchema = defineFact({
  type: "experiment.mode.changed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    active: Schema.Boolean,
    workDir: Schema.NullOr(Schema.String),
  }),
})

const ExperimentInitializedFactSchema = defineFact({
  type: "experiment.initialized",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    segment: Schema.Int,
    name: Schema.String,
    metricName: Schema.String,
    metricUnit: Schema.String,
    direction: MetricDirectionSchema,
    measureCommand: Schema.String,
    checksCommand: Schema.NullOr(Schema.String),
    workDir: Schema.String,
    maxIterations: Schema.NullOr(Schema.Int),
    protectedPaths: StringListSchema,
    sealedPaths: StringListSchema,
  }),
})

/** A run without `theme` was recorded before runs named one. The key stays
 *  optional, because a rewrite of that history would invent a theme. */
const ExperimentRunRecordedFactSchema = defineFact({
  type: "experiment.run.recorded",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    run: Schema.Int,
    segment: Schema.Int,
    commit: Schema.String,
    metric: Schema.Finite,
    metrics: FiniteNumberRecordSchema,
    status: ExperimentRunStatusSchema,
    theme: Schema.optionalKey(Schema.String),
    description: Schema.String,
    asi: Schema.optionalKey(UnknownRecordSchema),
    confidence: Schema.NullOr(Schema.Finite),
    durationMs: Schema.NullOr(Schema.Finite),
    proxy: Schema.optionalKey(ProxyValueSchema),
    simplification: Schema.optionalKey(Schema.Literal(true)),
  }),
})

/** The unchanged code measured several times when a segment starts. A segment
 *  without this fact started before Flywheel measured baselines. */
const ExperimentBaselineMeasuredFactSchema = defineFact({
  type: "experiment.baseline.measured",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    segment: Schema.Int,
    commit: Schema.String,
    samples: Schema.Array(Schema.Finite).check(Schema.isMinLength(1)),
  }),
})

/** The proxy value of a reference tree (the best kept commit, or the baseline
 *  commit) on one proxy identity, measured when that identity first meets it. */
const ExperimentProxyMeasuredFactSchema = defineFact({
  type: "experiment.proxy.measured",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    segment: Schema.Int,
    commit: Schema.String,
    identity: Schema.String,
    value: Schema.Finite,
  }),
})

/** The worktree that `/experiment design`, or `/experiment start` in the
 *  project's checkout, created for one experiment, and that the experiment
 *  owns until finalize removes it (PI-AGENT-150). */
const ExperimentWorktreeCreatedFactSchema = defineFact({
  type: "experiment.worktree.created",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    path: Schema.String,
    branch: Schema.String,
    baseCommit: Schema.String,
  }),
})

const ExperimentResumedFactSchema = defineFact({
  type: "experiment.resumed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    turn: Schema.Int,
    reason: ExperimentResumeReasonSchema,
  }),
})

export const ExperimentFactSchemas = [
  ExperimentModeChangedFactSchema,
  ExperimentInitializedFactSchema,
  ExperimentRunRecordedFactSchema,
  ExperimentResumedFactSchema,
  ExperimentBaselineMeasuredFactSchema,
  ExperimentProxyMeasuredFactSchema,
  ExperimentWorktreeCreatedFactSchema,
] as const

const ExperimentFactSchema = Schema.Union(ExperimentFactSchemas)

export type ExperimentFact = typeof ExperimentFactSchema.Type
export type ExperimentInitializedFact = Extract<ExperimentFact, { type: "experiment.initialized" }>
export type ExperimentRunRecordedFact = Extract<ExperimentFact, { type: "experiment.run.recorded" }>
export type ExperimentProxyMeasuredFact = Extract<ExperimentFact, { type: "experiment.proxy.measured" }>
export type ExperimentWorktreeCreatedFact = Extract<ExperimentFact, { type: "experiment.worktree.created" }>

export function parseExperimentFact(value: unknown): ExperimentFact {
  return Schema.decodeUnknownSync(ExperimentFactSchema, { onExcessProperty: "error" })(value)
}
