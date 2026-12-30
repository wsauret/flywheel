import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule, type BackgroundSnapshotOf } from "../protocol-module.js"
import type { RuntimePosition } from "../runtime/runtime-ui-protocol-types.js"

/** The session-scoped `experiment_view` contract: what the runtime publishes
 *  about one session's experiment loop to the terminal and web clients. Every
 *  row is derived from the session's durable experiment facts; `running` alone
 *  comes from the session's live execution-state owner and is false for
 *  inactive or historical sessions. Agent-facing ASI payloads, `/experiment`
 *  command handling, and charter guard paths never cross this wire. */

export type FrontendExperimentMetricDirection = "lower" | "higher"
type FrontendExperimentRunStatus = "keep" | "discard" | "crash" | "checks_failed"
/** A full result against the best kept result, or the measured baseline
 *  before any keep, given the segment's noise floor. */
export type FrontendExperimentRunLabel = "gain" | "within_noise" | "regression"

export interface FrontendExperimentMetric {
  readonly name: string
  readonly unit: string
}

/** One recorded run. `metrics` holds the secondary metric values the measure
 *  command reported; `confidence` is the advisory noise-floor multiple at the
 *  time the run was logged, null before enough runs exist. `label` is null for
 *  a crash, for failed checks, and for every run of a segment that started
 *  without a measured baseline; `proxyValue` is the agent's proxy on the same
 *  tree, null when the run used no proxy. */
export interface FrontendExperimentRun {
  readonly run: number
  readonly segment: number
  readonly commit: string
  readonly metric: number
  readonly metrics: { readonly [name: string]: number }
  readonly status: FrontendExperimentRunStatus
  readonly description: string
  readonly confidence: number | null
  readonly durationMs: number | null
  readonly label: FrontendExperimentRunLabel | null
  readonly proxyValue: number | null
}

/** The current segment's proxy standing: how often the proxy ranked a
 *  candidate above the reference while the full measurement ranked it below by
 *  more than the noise floor, and whether the newest proxy is the one that did. */
interface FrontendExperimentProxy {
  readonly inversions: number
  readonly suspect: boolean
}

/** Counts over the current segment's runs, published so both clients render
 *  the same summary without each re-deriving it from the row list. */
interface FrontendExperimentRunCounts {
  readonly total: number
  readonly kept: number
  readonly discarded: number
  readonly crashed: number
  readonly checksFailed: number
}

/** `segment` is the current charter segment; `baseline`, `best`, and
 *  `confidence` are the current segment's derived primary-metric values.
 *  `baselineMeasured` is true when Flywheel measured the unchanged code at
 *  segment start, and false for a segment recorded before that, whose first
 *  run is its baseline.
 *  `noiseFloor` is null when the segment's noise was not measured, and
 *  `proxy` is null when the segment used no proxy.
 *  `runs` carries every recorded run across segments in recorded order. The
 *  autonomous loop is bounded by its resume guard and logs one run per logical
 *  turn, so the whole list travels; there is no paging. */
export interface FrontendExperimentView {
  readonly name: string | null
  readonly metric: FrontendExperimentMetric
  readonly secondaryMetrics: readonly FrontendExperimentMetric[]
  readonly direction: FrontendExperimentMetricDirection
  readonly segment: number
  readonly baseline: number | null
  readonly baselineMeasured: boolean
  readonly best: number | null
  readonly confidence: number | null
  readonly noiseFloor: number | null
  readonly proxy: FrontendExperimentProxy | null
  readonly runCounts: FrontendExperimentRunCounts
  readonly runs: readonly FrontendExperimentRun[]
  readonly active: boolean
  readonly running: boolean
}

/** The current segment's completed attempts, or null before its first result.
 *  Higher levels mean better in either direction. A measured baseline gets
 *  its own leading point; a legacy baseline is already the first attempt.
 *  Until the first keep the curve holds the baseline, not a rejected score. */
export function experimentProgress(view: FrontendExperimentView) {
  const { baseline, direction } = view
  if (baseline === null) return null
  const runs = view.runs.filter(run => run.segment === view.segment)
  const first = runs[0]
  const last = runs.at(-1)
  if (!first || !last) return null

  const values = view.baselineMeasured ? [baseline] : []
  let best: number | null = null
  let low = baseline
  let high = baseline
  for (const run of runs) {
    if (run.status === "keep" && (best === null || (direction === "lower" ? run.metric < best : run.metric > best))) {
      best = run.metric
      low = Math.min(low, best)
      high = Math.max(high, best)
    }
    values.push(best ?? baseline)
  }
  return {
    range: first === last ? `#${first.run}` : `#${first.run}–${last.run}`,
    baseline,
    best,
    levels: values.map(value => high === low ? 0.5 : (direction === "lower" ? high - value : value - low) / (high - low)),
  }
}

interface RuntimeExperimentViewSnapshotResult {
  readonly snapshotPosition: RuntimePosition
  readonly experimentView: FrontendExperimentView | null
}

type ExperimentViewPatchPayload =
  | { readonly kind: "experiment_view.updated"; readonly experimentView: FrontendExperimentView }
  | { readonly kind: "experiment_view.removed" }

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const FrontendExperimentMetricSchema: Schema.Codec<FrontendExperimentMetric> = Schema.Struct({ name: Schema.String, unit: Schema.String })
const FrontendExperimentRunSchema: Schema.Codec<FrontendExperimentRun> = Schema.Struct({
  run: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  segment: NonNegativeInt,
  commit: Schema.String,
  metric: Schema.Finite,
  metrics: Schema.Record(Schema.String, Schema.Finite),
  status: Schema.Literals(["keep", "discard", "crash", "checks_failed"]),
  description: Schema.String,
  confidence: Schema.NullOr(Schema.Finite),
  durationMs: Schema.NullOr(Schema.Finite),
  label: Schema.NullOr(Schema.Literals(["gain", "within_noise", "regression"])),
  proxyValue: Schema.NullOr(Schema.Finite),
})
const FrontendExperimentViewSchema: Schema.Codec<FrontendExperimentView> = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  metric: FrontendExperimentMetricSchema,
  secondaryMetrics: Schema.Array(FrontendExperimentMetricSchema),
  direction: Schema.Literals(["lower", "higher"]),
  segment: NonNegativeInt,
  baseline: Schema.NullOr(Schema.Finite),
  baselineMeasured: Schema.Boolean,
  best: Schema.NullOr(Schema.Finite),
  confidence: Schema.NullOr(Schema.Finite),
  noiseFloor: Schema.NullOr(Schema.Finite),
  proxy: Schema.NullOr(Schema.Struct({ inversions: NonNegativeInt, suspect: Schema.Boolean })),
  runCounts: Schema.Struct({ total: NonNegativeInt, kept: NonNegativeInt, discarded: NonNegativeInt, crashed: NonNegativeInt, checksFailed: NonNegativeInt }),
  runs: Schema.Array(FrontendExperimentRunSchema),
  active: Schema.Boolean,
  running: Schema.Boolean,
})

const ExperimentViewPatchPayloadSchema: Schema.Codec<ExperimentViewPatchPayload> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("experiment_view.updated"), experimentView: FrontendExperimentViewSchema }),
  Schema.Struct({ kind: Schema.Literal("experiment_view.removed") }),
])
const RuntimeExperimentViewSnapshotResultSchema: Schema.Codec<RuntimeExperimentViewSnapshotResult> = Schema.Struct({ snapshotPosition: Schema.Number, experimentView: Schema.NullOr(FrontendExperimentViewSchema) })
const RuntimeBackgroundExperimentViewSnapshotSchema: Schema.Codec<BackgroundSnapshotOf<RuntimeExperimentViewSnapshotResult>> = Schema.Struct({ experimentView: Schema.NullOr(FrontendExperimentViewSchema) })

/** The module's one domain, exported so its client homes read the view by
 *  this declaration and never by a domain literal. */
export const experimentViewDomain = defineProtocolDomain({
  domain: "experiment_view",
  scope: "session",
  // Every run row is durable history; a client that missed a patch
  // resnapshots rather than trusting the newest patch to carry what it overtook.
  delivery: "durable-resnapshot",
  // Each patch carries the whole view.
  content: "whole-value",
  snapshot: {
    query: "experimentViewSnapshot",
    result: RuntimeExperimentViewSnapshotResultSchema,
    deadline: "control",
    background: RuntimeBackgroundExperimentViewSnapshotSchema,
  },
  patch: ExperimentViewPatchPayloadSchema,
  view: {
    snapshot: (result) => result.experimentView,
    patch: (payload) => payload.kind === "experiment_view.updated" ? payload.experimentView : null,
  },
})

export const experimentsProtocol = defineProtocolModule({
  id: "experiments",
  domains: [experimentViewDomain],
})
