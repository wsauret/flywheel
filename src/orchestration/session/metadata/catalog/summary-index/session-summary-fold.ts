import type { Database } from "bun:sqlite"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { CorruptEventRowError, type StoredFact } from "../../../../../infra/substrate/store/event-store-types.js"
import { workflowRunOwner } from "../../../../module-contract/module-catalog.js"
import { BUDGET_FACT_TYPES, initialBudgetProjectionState, reduceBudgetEvent, reduceBudgetFact, type BudgetProjectionState } from "../../../runtime-facts/budget-projection.js"
import { SESSION_DURATION_FACT_TYPES, reduceSessionDurationEvent, type SessionDurationProjectionState } from "../../../runtime-facts/session-duration-projection.js"
import { parseSessionRuntimeFact } from "../../../runtime-facts/session-runtime-event-types.js"
import { decodeSessionMetadataFactForReplay, parseSessionMetadataFact } from "../../session-metadata-facts.js"
import { storedDeletionFacts } from "../../session-metadata-projection.js"
import { budgetSummaryFromState, type SessionTotals, type UsageTotals } from "../budget-summary.js"
import { carriesDiffStats, DIFF_STAT_FACT_TYPES, foldDiffStatEvent, type DiffStatSummary } from "../diff-stat-summary.js"
import { readStreamSummaryGeneration, tokensPerSecond } from "../session-generation-statistics.js"
import {
  addDirectUsage,
  hasSummaryError,
  insertSemanticUsage,
  propagateDescendantError,
  propagateEligibleChild,
  propagateUsageToAncestors,
  putSessionSummaryEdge,
  putSessionSummaryKind,
  putSummaryError,
  readDescendantUsage,
  readStoredSessionSummary,
  readSummaryErrors,
  readSummaryWatermark,
  sessionSummaryRebuilds,
  type SessionSummaryScope,
  type StoredSessionSummary,
} from "./session-summary-index-sql.js"
import type { ReplayLocalSummaries } from "./session-summary-replay-cache.js"

// The one fold of the session summary. The durable index and the scoped
// totals of open sessions run it over the same tables, so they cannot
// disagree about a total.

/** The fact whose generation measurement the index folds into its own
 *  session's speed, and into no other session's summary. */
export const GENERATION_FACT_TYPE = "model.stream.summary.recorded"

export function sessionSummaryFactTypes(): readonly string[] {
  return [...summaryInputs(), ...storedDeletionFacts().types]
}

/** The facts the fold reads, in one position-ordered pass. */
export function summaryInputs(): readonly string[] {
  return [...BUDGET_FACT_TYPES, ...OWN_SUMMARY_FACT_TYPES, ...ancestryFactTypes()]
}

/** The facts that place sessions in the launch tree. A total depends on them
 *  only through the tree they build, never on where they sit between the
 *  usage facts, so a fold may read them first. */
export function ancestryFactTypes(): readonly string[] {
  return ["session.created", "session.child.linked", ...workflowRunOwner().accounting.factTypes]
}

/** The facts whose values belong to one session's own summary and never
 *  count in an ancestor: its active time, its diff counts, and its speed. */
export const OWN_SUMMARY_FACT_TYPES: readonly string[] = [...SESSION_DURATION_FACT_TYPES, ...DIFF_STAT_FACT_TYPES, GENERATION_FACT_TYPE]

const SESSION_DURATION_TYPE_NAMES: readonly string[] = SESSION_DURATION_FACT_TYPES
const DIFF_STAT_TYPE_NAMES: readonly string[] = DIFF_STAT_FACT_TYPES

interface SessionSummaryErrors {
  readonly budget?: string
  readonly duration?: string
  readonly diffStats?: string
  readonly descendants?: string
  readonly generation?: string
}

export interface SessionSummary {
  /** Present while this is the best reading known and not an exact one: the
   *  index rebuilds, or the session's scoped totals are behind the store. */
  readonly updating?: true
  readonly budget?: SessionTotals
  readonly duration?: SessionDurationProjectionState
  readonly diffStats?: DiffStatSummary | null
  /** The session's own average generation speed (ARCH-PROTOCOL-042),
   *  absent while no recorded measurement has a duration. */
  readonly averageGenerationTokensPerSecond?: number
  readonly errors: SessionSummaryErrors
}

/** One session's summary as the tables that the fold filled state it. */
export function readSessionSummary(db: Database, sessionId: string): SessionSummary {
  const local = readStoredSessionSummary(db, sessionId) ?? emptyStoredSummary()
  const errors = readSummaryErrors(db, sessionId)
  const speed = errors.generation === undefined ? tokensPerSecond(local.generation.outputTokens, local.generation.durationMs) : null
  return {
    ...(errors.budget === undefined && errors.descendants === undefined
      ? { budget: budgetSummaryFromState(local.budget, readDescendantUsage(db, sessionId)) }
      : {}),
    ...(errors.duration === undefined ? { duration: local.duration } : {}),
    ...(errors.diffStats === undefined ? { diffStats: local.diffStats.stats } : {}),
    ...(speed === null ? {} : { averageGenerationTokensPerSecond: speed }),
    errors,
  }
}

/** The diff stats of every session that changed a file, through `position`.
 *  `null` marks a session whose counts damage withholds. */
export interface CommittedDiffStats {
  readonly position: number
  readonly stats: ReadonlyMap<string, DiffStatSummary | null>
}

/** Reads the diff stats that the tables hold, in one query and without a
 *  replay, or nothing while they wait for a rebuild. The reader folds the
 *  later facts itself, and every fact when the tables cannot say. Releases
 *  since v0.1.7 fill the columns that it reads; it throws for tables without
 *  them. */
export function readCommittedDiffStats(db: Database): CommittedDiffStats | undefined {
  return db.transaction(() => {
    const position = readSummaryWatermark(db)
    if (position === undefined || sessionSummaryRebuilds(db)) return undefined
    const rows = db.query<{ session_id: string; added: number; modified: number; removed: number }, []>(
      "select session_id, diff_added added, diff_modified modified, diff_removed removed from session_summary_local where diff_added is not null").all()
    const withheld = db.query<{ session_id: string }, []>("select session_id from session_summary_error where scope = 'diffStats'").all()
    return {
      position,
      stats: new Map<string, DiffStatSummary | null>([
        ...rows.map(({ session_id, added, modified, removed }) => [session_id, { added, modified, removed }] as const),
        ...withheld.map(({ session_id }) => [session_id, null] as const),
      ]),
    }
  }).deferred()
}

/** Folds one stored fact, and names the session that it placed in the launch
 *  tree, if it placed one. */
export function foldSummaryEvent(db: Database, local: ReplayLocalSummaries, storedEvent: StoredFact | CorruptEventRowError): string | undefined {
  if ((storedEvent instanceof CorruptEventRowError ? storedEvent.row.type : storedEvent.type) === GENERATION_FACT_TYPE) {
    foldGeneration(db, local, storedEvent)
    return undefined
  }
  if (storedEvent instanceof CorruptEventRowError) {
    const scope = scopeOf(storedEvent.row.type)
    if (scope === "descendants") {
      markDescendantsUnknown(db, storedEvent.sessionId, storedEvent.message)
      return undefined
    }
    if (scope === "diffStats" && !carriesDiffStats(storedEvent.row)) return undefined
    putSummaryError(db, storedEvent.sessionId, scope, storedEvent.message)
    if (scope === "budget") propagateDescendantError(db, storedEvent.sessionId, storedEvent.message)
    return undefined
  }
  const ancestry = workflowRunOwner().accounting.ancestry(storedEvent)
  if (ancestry) {
    if (putSessionSummaryKind(db, ancestry.owner, "aggregate").becameEligible) propagateEligibleChild(db, ancestry.owner)
    if (putSessionSummaryEdge(db, ancestry.parent, ancestry.owner)) propagateEligibleChild(db, ancestry.owner, ancestry.parent)
    return ancestry.owner
  }
  const event = storedEvent.aggregateId.startsWith("session:") ? storedEvent : { ...storedEvent, sessionId: storedEvent.aggregateId }
  if (event.type === "session.created") {
    foldCreated(db, event)
    return event.sessionId
  }
  if (event.type === "session.child.linked") return foldChildLink(db, event)
  if (event.type === "model.usage.measured") {
    foldSemanticUsage(db, local, event)
    return undefined
  }

  const scope = scopeOf(event.type)
  if (hasSummaryError(db, event.sessionId, scope)) return undefined
  const current = local.read(event.sessionId) ?? emptyStoredSummary()
  try {
    if (scope === "budget") {
      const budget = reduceBudgetEvent(current.budget, event)
      local.write(event.sessionId, { ...current, budget })
      // A terminal reconciliation adds to the local total; the same delta is
      // this session's direct usage, so its ancestors count exactly what its
      // own summary shows.
      const usage = usageAdded(current.budget, budget)
      if (usage) {
        addDirectUsage(db, event.sessionId, usage)
        propagateUsageToAncestors(db, event.sessionId, usage)
      }
    } else if (scope === "duration") {
      local.write(event.sessionId, { ...current, duration: reduceSessionDurationEvent(current.duration, event) })
    } else if (scope === "diffStats") {
      local.write(event.sessionId, { ...current, diffStats: foldDiffStatEvent(current.diffStats, event) })
    }
  } catch (error) {
    const reason = errorMessage(error)
    putSummaryError(db, event.sessionId, scope, reason)
    if (scope === "budget") propagateDescendantError(db, event.sessionId, reason)
  }
  return undefined
}

/** Adds one recorded generation measurement to the speed of the session
 *  whose own aggregate holds it. A speed is an own-agent value, so it never
 *  follows the aggregate remap that places usage in ancestry. */
function foldGeneration(db: Database, local: ReplayLocalSummaries, event: StoredFact | CorruptEventRowError): void {
  const aggregateId = event instanceof CorruptEventRowError ? event.row.aggregateId : event.aggregateId
  if (!aggregateId.startsWith("session:")) return
  const sessionId = aggregateId.slice("session:".length)
  if (event instanceof CorruptEventRowError) {
    putSummaryError(db, sessionId, "generation", event.message)
    return
  }
  if (hasSummaryError(db, sessionId, "generation")) return
  try {
    const { generation } = readStreamSummaryGeneration(event)
    if (generation.kind !== "recorded") return
    const current = local.read(sessionId) ?? emptyStoredSummary()
    local.write(sessionId, { ...current, generation: {
      outputTokens: current.generation.outputTokens + generation.outputTokens,
      durationMs: current.generation.durationMs + generation.durationMs,
    } })
  } catch (error) {
    putSummaryError(db, sessionId, "generation", errorMessage(error))
  }
}

function foldSemanticUsage(db: Database, local: ReplayLocalSummaries, event: StoredFact): void {
  try {
    const fact = parseSessionRuntimeFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
    if (fact.type !== "model.usage.measured") return
    if (!insertSemanticUsage(db, event.sessionId, fact.payload.attemptId)) return
    const empty = initialBudgetProjectionState()
    const leaf = usageAdded(empty, reduceBudgetFact(empty, fact))
    if (!hasSummaryError(db, event.sessionId, "budget")) {
      const current = local.read(event.sessionId) ?? emptyStoredSummary()
      local.write(event.sessionId, { ...current, budget: reduceBudgetFact(current.budget, fact) })
    }
    // A descendants error makes this session's subtree unknown, and every
    // ancestor already carries it. This session's own requests stay known, so
    // they still count: a later ancestry recompute sums these direct rows.
    if (leaf) {
      addDirectUsage(db, event.sessionId, leaf)
      propagateUsageToAncestors(db, event.sessionId, leaf)
    }
  } catch (error) {
    const reason = errorMessage(error)
    putSummaryError(db, event.sessionId, "budget", reason)
    markDescendantsUnknown(db, event.sessionId, reason)
  }
}

/** The usage that one budget fold step added, or undefined when it added none. */
function usageAdded(before: BudgetProjectionState, after: BudgetProjectionState): UsageTotals | undefined {
  const usage: UsageTotals = {
    totalCost: after.totalCost - before.totalCost,
    totalBilledCost: after.totalBilledCost - before.totalBilledCost,
    priceUnavailable: after.priceUnavailable && !before.priceUnavailable,
    totalInputTokens: after.totalInputTokens - before.totalInputTokens,
    totalOutputTokens: after.totalOutputTokens - before.totalOutputTokens,
  }
  const added = usage.priceUnavailable || usage.totalCost !== 0 || usage.totalBilledCost !== 0 || usage.totalInputTokens !== 0 || usage.totalOutputTokens !== 0
  return added ? usage : undefined
}

function foldCreated(db: Database, event: StoredFact): void {
  try {
    const fact = decodeSessionMetadataFactForReplay({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
    if (!fact || fact.type !== "session.created") throw new Error(`unreadable session creation fact ${event.id}`)
    if (putSessionSummaryKind(db, event.sessionId, fact.payload.kind).becameEligible) propagateEligibleChild(db, event.sessionId)
    const parentId = fact.payload.launchedFrom?.parentSessionId
    if (parentId && putSessionSummaryEdge(db, parentId, event.sessionId)) propagateEligibleChild(db, event.sessionId, parentId)
  } catch (error) {
    markDescendantsUnknown(db, event.sessionId, errorMessage(error))
  }
}

/** Folds one parent-to-child edge and names the child. Ownership adoption
 *  needs no fold of its own: every producer appends the adopter's link in the
 *  same batch. */
function foldChildLink(db: Database, event: StoredFact): string | undefined {
  try {
    const fact = parseSessionMetadataFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
    if (fact.type !== "session.child.linked") return undefined
    const { childSessionId: childId } = fact.payload
    if (putSessionSummaryEdge(db, event.sessionId, childId)) propagateEligibleChild(db, childId, event.sessionId)
    return childId
  } catch (error) {
    markDescendantsUnknown(db, event.sessionId, errorMessage(error))
    return undefined
  }
}

/** Records that a session's descendant set is unknown. Every ancestor that
 *  counts this session then carries the error too, so no ancestor presents a
 *  partial total as complete. */
function markDescendantsUnknown(db: Database, sessionId: string, reason: string): void {
  putSummaryError(db, sessionId, "descendants", reason)
  propagateDescendantError(db, sessionId, reason)
}

function emptyStoredSummary(): StoredSessionSummary {
  return {
    budget: initialBudgetProjectionState(),
    duration: { accumulatedActiveMs: 0 },
    diffStats: { stats: null, lineStatsMutationId: null },
    generation: { outputTokens: 0, durationMs: 0 },
  }
}

function scopeOf(type: string): SessionSummaryScope {
  if (SESSION_DURATION_TYPE_NAMES.includes(type)) return "duration"
  if (DIFF_STAT_TYPE_NAMES.includes(type)) return "diffStats"
  if (type === "session.created" || type === "session.child.linked") return "descendants"
  return "budget"
}
