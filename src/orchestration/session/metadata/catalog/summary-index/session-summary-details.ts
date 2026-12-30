import { isDeepStrictEqual } from "node:util"
import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { InvariantViolation } from "../../../../../infra/guards/invariant.js"
import type { UsageMeasurement } from "../../../../../infra/substrate/runtime-facts/runtime-fact-types.js"
import { TOOL_OUTCOME_VALUES } from "../../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { CorruptEventRowError, type StoredFact } from "../../../../../infra/substrate/store/event-store-types.js"
import { ProviderStreamSummarySchema } from "../../../runtime-facts/provider-request-audit-types.js"
import { recordToolCallOutcome, TOOL_EXECUTION_FACT_TYPES, type ToolCallOutcome } from "../../../runtime-facts/tool-execution-projection.js"
import { generationStatistics, initialGenerationEvidence, reduceGenerationEvidence, type GenerationEvidence } from "../session-generation-statistics.js"
import { countingAncestors } from "./session-summary-index-sql.js"
import { addSummaryMetric, type SummaryMetric } from "./session-summary-metrics.js"

export const DETAIL_INPUTS: readonly string[] = [...TOOL_EXECUTION_FACT_TYPES, "session.forked", "model.requested", "model.image.requested"]

const decodeCall = Schema.decodeUnknownSync(Schema.Struct({
  toolName: Schema.String, outcome: Schema.optionalKey(Schema.Literals(TOOL_OUTCOME_VALUES)),
  validationFailed: Schema.optionalKey(Schema.Literal(true)), inputUnrecorded: Schema.optionalKey(Schema.Literal(true)),
}))
const decodeRequest = Schema.decodeUnknownSync(Schema.Struct({
  attribution: Schema.optionalKey(Schema.Struct({ model: Schema.String, reasoningEffort: Schema.NullOr(Schema.String) })),
  generation: Schema.optionalKey(ProviderStreamSummarySchema.fields.generation),
  usageMeasured: Schema.optionalKey(Schema.Literal(true)), image: Schema.optionalKey(Schema.Literal(true)),
}))

function evidence<T>(db: Database, sessionId: string, family: string, id: string, decode: (value: unknown) => T): T | undefined {
  const row = db.query<{ evidence: string }, [string, string, string]>("select evidence from session_summary_evidence where session_id = ? and family = ? and id = ?").get(sessionId, family, id)
  return row ? decode(JSON.parse(row.evidence)) : undefined
}

function save(db: Database, sessionId: string, family: string, id: string, value: ToolCallOutcome | Request): void {
  db.query("insert or replace into session_summary_evidence values (?, ?, ?, ?)").run(sessionId, family, id, JSON.stringify(value))
}

function toolMetric(call: ToolCallOutcome): SummaryMetric {
  return {
    family: "tool", name: call.toolName, calls: 1, partial: Number(!!call.inputUnrecorded),
    errors: Number(call.outcome === "error" || call.validationFailed === true), blocked: Number(call.outcome === "blocked"),
    cancelled: Number(call.outcome === "cancelled"), interrupted: Number(call.outcome === "interrupted"), stopped: Number(call.outcome === "stopped"),
  }
}

function foldTool(db: Database, sessionId: string, event: StoredFact): void {
  let previous: ToolCallOutcome | undefined
  let loaded = false
  function get(id: string) {
    if (!loaded) previous = evidence(db, sessionId, "tool", id, decodeCall)
    loaded = true
    return previous
  }
  recordToolCallOutcome({
    has: (id) => get(id) !== undefined,
    get,
    set(id, next) {
      const before = get(id)
      save(db, sessionId, "tool", id, next)
      const prior = before && toolMetric(before)
      const metric = toolMetric(next)
      if (prior && isDeepStrictEqual(prior, metric)) return
      const ancestors = countingAncestors(db, sessionId)
      if (prior) addSummaryMetric(db, sessionId, ancestors, prior, -1)
      addSummaryMetric(db, sessionId, ancestors, metric)
    },
  }, event)
}

type Request = GenerationEvidence["requests"][string]

/** Only the changed request can gain a measurement, a model label, or an image exclusion. */
export function updateRequest(db: Database, sessionId: string, id: string, patch: Request, countedBy?: readonly string[]): void {
  const before = evidence(db, sessionId, "request", id, decodeRequest)
  // A stream summary already settles the request, whether timed or not.
  // Its usage still counts in the budget, but cannot change its speed.
  if (patch.usageMeasured && (before?.generation || before?.image)) return
  const next = { ...before, ...patch }
  save(db, sessionId, "request", id, next)
  if (!next.generation && !next.usageMeasured) return
  const ancestors = countedBy ?? countingAncestors(db, sessionId)
  function apply(request: Request, sign: number) {
    const { totals, coverageComplete } = generationStatistics({ requests: { [id]: request }, usageWithoutAttempt: false })
    if (totals.measuredRequests + totals.unmeasuredRequests === 0) return
    addSummaryMetric(db, sessionId, ancestors, {
      family: "generation", name: request.attribution?.model ?? "", effort: request.attribution?.reasoningEffort ?? null,
      ...totals, incomplete: Number(!coverageComplete),
    }, sign)
  }
  if (before?.generation || before?.usageMeasured) apply(before, -1)
  apply(next, 1)
}

/** Follows the summary's semantic claim, so a duplicate attempt changes no group. */
export function addMeasuredDetails(db: Database, sessionId: string, ancestors: readonly string[], entry: UsageMeasurement, details: boolean): void {
  const counts = entry.coverage === "unmeasured" ? { unmeasuredAttempts: 1 } : {
    attempts: 1, partialAttempts: Number(entry.coverage === "partial"), missingCache: Number(entry.tokens.cacheRead === null),
    ...entry.tokens, cacheRead: entry.tokens.cacheRead ?? 0,
    billed: entry.classification === "real_spend" && entry.price.kind === "priced" ? entry.price.estimatedUsd : 0,
    included: entry.classification === "subscription_equivalent" && entry.price.kind === "priced" ? entry.price.estimatedUsd : 0,
    missingPrice: Number(entry.price.kind === "unavailable"),
  }
  addSummaryMetric(db, sessionId, ancestors, { family: "model", name: entry.model, ...counts })
  if (!details) return
  if (entry.requestPurpose) addSummaryMetric(db, sessionId, ancestors, { family: "purpose", name: entry.requestPurpose, ...counts })
  updateRequest(db, sessionId, entry.attemptId, { usageMeasured: true }, ancestors)
}

/** Folds inputs that contribute to detailed readings alone. Damaged evidence
 *  affects only this session and the sessions that count it. */
export function foldDetailInput(db: Database, event: StoredFact | CorruptEventRowError): void {
  const row = event instanceof CorruptEventRowError ? event.row : event
  const sessionId = row.aggregateId.startsWith("session:") ? row.sessionId : row.aggregateId
  if (event instanceof CorruptEventRowError) {
    addSummaryMetric(db, sessionId, countingAncestors(db, sessionId), { family: "damage", damaged: 1 })
    return
  }
  try {
    if (event.type === "session.forked") {
      // A fork is an independent chat. Its copied calls belong to the source.
      db.query("delete from session_summary_metric where session_id = ? and below = 0 and family = 'tool'").run(sessionId)
      db.query("delete from session_summary_evidence where session_id = ? and family = 'tool'").run(sessionId)
    } else if (event.type === "model.requested" || event.type === "model.image.requested") {
      const { requests } = reduceGenerationEvidence(initialGenerationEvidence(), event)
      for (const [id, patch] of Object.entries(requests)) updateRequest(db, sessionId, id, patch)
    } else foldTool(db, sessionId, event)
  } catch (error) {
    if (!(error instanceof InvariantViolation)) throw error
    addSummaryMetric(db, sessionId, countingAncestors(db, sessionId), { family: "damage", damaged: 1 })
  }
}
