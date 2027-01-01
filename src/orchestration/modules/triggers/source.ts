import { Schema } from "effect"

const pullSourceSchema = Schema.Struct({
  kind: Schema.Literal("pull"),
  repo: Schema.String.check(Schema.isPattern(/^[\w-]+\/[\w.-]+$/u)),
  number: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2147483647)),
  forward: Schema.optionalKey(Schema.Literal(true)),
  until: Schema.Literals(["green", "ready", "merged"]),
  requiredChecks: Schema.Array(Schema.NonEmptyString),
})
export type PullSource = typeof pullSourceSchema.Type

export const sourceSchema = Schema.Union([pullSourceSchema, Schema.Struct({
  kind: Schema.Literal("timer"),
  at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
  everySeconds: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31_536_000 }))),
})])
export type Source = typeof sourceSchema.Type

export const reasonsSchema = Schema.Struct({
  head: Schema.optionalKey(Schema.Literal("Head changed")),
  feedback: Schema.optionalKey(Schema.Literal("Reviews or comments changed")),
  conflict: Schema.optionalKey(Schema.Literals(["Merge conflict", "Merge conflict cleared"])),
  checks: Schema.optionalKey(Schema.Literals(["Checks failed", "A required check did not pass"])),
  milestone: Schema.optionalKey(Schema.Literals(["Checks green", "Ready to merge", "Waiting for required checks", "No checks passed", "Pull request closed", "Pull request merged"])),
  timer: Schema.optionalKey(Schema.String),
})
export type Reasons = typeof reasonsSchema.Type

/** Observations contain only a local summary, never instructions from the remote. */
export interface Observation {
  readonly cursor: string
  readonly events: Reasons
  /** Previous observations that are no longer actionable while waiting for a target. */
  readonly withdrawn?: readonly (keyof Reasons)[]
  /** Confirm this condition again after any pending feedback assignment. */
  readonly settledMilestone?: "Checks green" | "Ready to merge"
  readonly final: boolean
  readonly status: string
  readonly nextAt: number
}

export type ObservePull = (source: PullSource, cursor: string | null, now: number, signal: AbortSignal) => Promise<Observation>

/** Collapse missed occurrences to the latest tick on the original schedule. */
export function observeTimer(source: Extract<Source, { kind: "timer" }>, cursor: string | null, now: number): Observation {
  const period = (source.everySeconds ?? 0) * 1000
  const tick = period ? source.at + Math.floor((now - source.at) / period) * period : source.at
  return {
    cursor: String(tick),
    events: cursor !== String(tick) ? { timer: `Scheduled for ${new Date(tick).toISOString()}` } : {},
    final: period === 0,
    status: "Scheduled",
    nextAt: tick + period,
  }
}
