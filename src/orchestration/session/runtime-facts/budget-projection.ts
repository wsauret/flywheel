import { createEventProjection, parseProjectionFact, type EventProjection } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { durableOwnerAggregate, type DurableOwner } from "../../../infra/substrate/facts/durable-owner.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { computeContextPercent, type BudgetMetrics, type ContextUtilization } from "./budget-store-types.js"
import { parseSessionRuntimeFact, type SessionRuntimeFact } from "./session-runtime-event-types.js"
import type { UsageMeasurement } from "../../../infra/substrate/runtime-facts/runtime-fact-types.js"

// `type` (not `interface`) so the shape carries the implicit index signature
// `createEventProjection` requires of a projection state.
export type BudgetProjectionState = {
  totalCost: number
  // Metered (API-key) portion of totalCost; the remainder is
  // subscription-covered API-equivalent value.
  totalBilledCost: number
  priceUnavailable: boolean
  // Sums of the tokens providers reported. A partial entry adds its lower bounds.
  totalInputTokens: number
  totalOutputTokens: number
  // Served requests whose provider reported no usage; they add no tokens or money.
  unmeasuredRequests: number
  invocationsUsed: number
  contextPromptTokens: number
  contextWindow: number
  // The trigger of the next automatic reset that the latest context
  // measurement stated; absent when it stated none.
  compactionTriggerTokens?: number
  // The last cumulative totals that the session's runner reported. Only that
  // runner records turn totals here: a subagent records its own under its own
  // session, and a review or side call records committed entries alone.
  runnerBaseline: RunnerBaseline
  // Committed usage entries are deltas and deduplicate independently of the
  // runner's cumulative totals.
  settledUsageEntryIds: StringMap<true>
  // Committed entries are the accounting authority, so once the session has
  // one, the runner's turn totals add nothing.
  hasCommittedUsage: boolean
}

type RunnerBaseline = {
  cost: number
  billedCost: number
  inputTokens: number
  outputTokens: number
}

const ZERO_BASELINE: RunnerBaseline = { cost: 0, billedCost: 0, inputTokens: 0, outputTokens: 0 }

export function createBudgetProjection(
  reader: AsyncEventReadSurface,
  owner: string | DurableOwner,
): EventProjection<BudgetProjectionState> {
  const aggregateId = durableOwnerAggregate(typeof owner === "string" ? { kind: "session", sessionId: owner } : owner)
  return heldProjection(reader, `budget:${aggregateId}`, () => createEventProjection(reader, {
    aggregateId,
    factTypes: BUDGET_FACT_TYPES,
    initialState: initialBudgetProjectionState,
    ...draftedBudgetFold(),
    foldsPushedFacts: true,
  }))
}

/** A fold that changes the states it drafts in place. A draft copies the id
 *  set once, at its first committed usage entry, so a pushed fact of another
 *  type copies nothing. A caller keeps a draft private until it stops
 *  reducing into it. */
export function draftedBudgetFold() {
  let drafted = new WeakSet<object>()
  return {
    draft(state: BudgetProjectionState): BudgetProjectionState {
      drafted = new WeakSet()
      return { ...state }
    },
    reduce: (state: BudgetProjectionState, event: StoredFact) => foldBudgetFact(state, parseProjectionFact(event, parseSessionRuntimeFact), drafted),
  }
}

export const BUDGET_FACT_TYPES = [
  "budget.process.started",
  "budget.invocation.recorded",
  "model.context.measured",
  "model.usage.measured",
  "model.turn.completed",
] as const

export function budgetMetricsFromProjection(state: BudgetProjectionState): BudgetMetrics {
  return {
    tokens: state.totalInputTokens + state.totalOutputTokens,
    cost: state.totalCost,
    billedCost: state.totalBilledCost,
    priceUnavailable: state.priceUnavailable,
    contextPercent: computeContextPercent(state.contextPromptTokens, state.contextWindow),
    contextPromptTokens: state.contextPromptTokens,
  }
}

export function contextUtilizationFromProjection(state: Pick<BudgetProjectionState, "contextPromptTokens" | "contextWindow" | "compactionTriggerTokens">): ContextUtilization {
  return {
    promptTokens: state.contextPromptTokens,
    contextWindow: state.contextWindow,
    percent: computeContextPercent(state.contextPromptTokens, state.contextWindow),
    ...(state.compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens: state.compactionTriggerTokens }),
  }
}

export function initialBudgetProjectionState(): BudgetProjectionState {
  return {
    totalCost: 0,
    totalBilledCost: 0,
    priceUnavailable: false,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    unmeasuredRequests: 0,
    invocationsUsed: 0,
    contextPromptTokens: 0,
    contextWindow: 0,
    runnerBaseline: ZERO_BASELINE,
    settledUsageEntryIds: {},
    hasCommittedUsage: false,
  }
}

export function reduceBudgetEvent(state: BudgetProjectionState, event: StoredFact): BudgetProjectionState {
  return reduceBudgetFact(state, parseProjectionFact(event, parseSessionRuntimeFact))
}

/** Folds one fact that the caller already parsed, so a caller that folds the
 *  same fact into two states parses it once. Returns a new state and never
 *  changes `state`. */
export function reduceBudgetFact(state: BudgetProjectionState, fact: SessionRuntimeFact): BudgetProjectionState {
  return foldBudgetFact(state, fact, undefined)
}

/** `drafted` holds the id set that the caller's projection draft owns: a
 *  committed usage entry joins it in place and copies any other set once.
 *  Copying it for each entry instead is quadratic over the entries of a
 *  session. Without `drafted`, the fold never changes `state`. */
function foldBudgetFact(state: BudgetProjectionState, fact: SessionRuntimeFact, drafted: WeakSet<object> | undefined): BudgetProjectionState {
  switch (fact.type) {
    case "budget.process.started":
      // A restarted worker-runtime process restarts the runner's cumulative counters.
      return { ...state, runnerBaseline: ZERO_BASELINE }
    case "budget.invocation.recorded":
      return { ...state, invocationsUsed: state.invocationsUsed + fact.payload.count }
    case "model.context.measured":
      // Subagent measurements (parentToolUseId set) describe the child's own
      // context window, not this session's. Cost aggregates into the parent,
      // context never does - subagents exist to keep it out.
      if (fact.payload.parentToolUseId) return state
      return reduceContextMeasured(state, fact.payload.promptTokens, fact.payload.contextWindow, fact.payload.compactionTriggerTokens)
    case "model.usage.measured":
      return foldCommittedUsageEntry(state, committedUsageEntry(fact.payload), drafted)
    case "model.turn.completed": {
      if (state.hasCommittedUsage) return state
      const inputTokens = readUsageField(fact.payload.usage, "input_tokens")
      const outputTokens = readUsageField(fact.payload.usage, "output_tokens")
      return foldCumulativeReading(state, {
        ...(typeof fact.payload.totalCostUsd === "number" ? { cost: fact.payload.totalCostUsd } : {}),
        ...(typeof fact.payload.billedCostUsd === "number" ? { billedCost: fact.payload.billedCostUsd } : {}),
        ...(inputTokens !== null ? { inputTokens } : {}),
        ...(outputTokens !== null ? { outputTokens } : {}),
      })
    }
    default:
      return state
  }
}

interface CommittedUsageEntry {
  id: string
  cost: number | null
  billedCost: number | null
  inputTokens: number
  outputTokens: number
  priceUnavailable: boolean
  unmeasured: boolean
}

function committedUsageEntry(entry: UsageMeasurement): CommittedUsageEntry {
  if (entry.coverage === "unmeasured") {
    return { id: entry.attemptId, cost: null, billedCost: null, inputTokens: 0, outputTokens: 0, priceUnavailable: false, unmeasured: true }
  }
  const cost = entry.price.kind === "unavailable" ? null : entry.price.estimatedUsd
  return {
    id: entry.attemptId, cost, billedCost: cost === null ? null : entry.classification === "real_spend" ? cost : 0,
    inputTokens: entry.tokens.input, outputTokens: entry.tokens.output, priceUnavailable: cost === null, unmeasured: false,
  }
}

function foldCommittedUsageEntry(state: BudgetProjectionState, entry: CommittedUsageEntry, drafted: WeakSet<object> | undefined): BudgetProjectionState {
  if (Object.hasOwn(state.settledUsageEntryIds, entry.id)) return state
  const settledUsageEntryIds = draftedSet(state.settledUsageEntryIds, drafted)
  settledUsageEntryIds[entry.id] = true
  return {
    ...state,
    totalCost: state.totalCost + (entry.cost ?? 0),
    totalBilledCost: state.totalBilledCost + (entry.billedCost ?? 0),
    priceUnavailable: state.priceUnavailable || entry.priceUnavailable,
    totalInputTokens: state.totalInputTokens + entry.inputTokens,
    totalOutputTokens: state.totalOutputTokens + entry.outputTokens,
    unmeasuredRequests: state.unmeasuredRequests + (entry.unmeasured ? 1 : 0),
    settledUsageEntryIds,
    hasCommittedUsage: true,
  }
}

function draftedSet(set: StringMap<true>, drafted: WeakSet<object> | undefined): StringMap<true> {
  if (drafted?.has(set)) return set
  const copy = { ...set }
  drafted?.add(copy)
  return copy
}

function reduceContextMeasured(state: BudgetProjectionState, promptTokens: number, contextWindow: number, compactionTriggerTokens: number | undefined): BudgetProjectionState {
  const nextPromptTokens = promptTokens > 0 ? promptTokens : state.contextPromptTokens
  const nextContextWindow = contextWindow > 0 ? contextWindow : state.contextWindow
  if (nextPromptTokens === state.contextPromptTokens && nextContextWindow === state.contextWindow && compactionTriggerTokens === state.compactionTriggerTokens) return state
  // The trigger follows the latest measurement: one that states none, such
  // as a fact from before 2026-11-10, leaves none.
  const { compactionTriggerTokens: _stale, ...rest } = state
  return { ...rest, contextPromptTokens: nextPromptTokens, contextWindow: nextContextWindow, ...(compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens }) }
}

interface CumulativeReading {
  cost?: number
  billedCost?: number
  inputTokens?: number
  outputTokens?: number
}

// The runner reports monotonically growing run totals; session totals advance
// by the delta against its last reading.
function foldCumulativeReading(state: BudgetProjectionState, reading: CumulativeReading): BudgetProjectionState {
  const baseline = state.runnerBaseline
  let next = state
  let nextBaseline = baseline

  if (typeof reading.cost === "number" && reading.cost >= 0) {
    const costDelta = cumulativeDelta(reading.cost, baseline.cost)
    next = { ...next, totalCost: next.totalCost + costDelta }
    nextBaseline = { ...nextBaseline, cost: reading.cost }
  }
  if (typeof reading.billedCost === "number" && reading.billedCost >= 0) {
    next = { ...next, totalBilledCost: next.totalBilledCost + cumulativeDelta(reading.billedCost, baseline.billedCost) }
    nextBaseline = { ...nextBaseline, billedCost: reading.billedCost }
  }
  if (reading.inputTokens !== undefined || reading.outputTokens !== undefined) {
    const rawInput = reading.inputTokens ?? baseline.inputTokens
    const rawOutput = reading.outputTokens ?? baseline.outputTokens
    next = {
      ...next,
      totalInputTokens: next.totalInputTokens + cumulativeDelta(rawInput, baseline.inputTokens),
      totalOutputTokens: next.totalOutputTokens + cumulativeDelta(rawOutput, baseline.outputTokens),
    }
    nextBaseline = { ...nextBaseline, inputTokens: rawInput, outputTokens: rawOutput }
  }
  if (nextBaseline === baseline) return next
  return { ...next, runnerBaseline: nextBaseline }
}

// Cumulative counters reset to 0 when the provider process restarts; a drop
// means new baseline, not corruption.
function cumulativeDelta(current: number, previous: number): number {
  if (current < 0) return 0
  return current >= previous ? current - previous : current
}

// `usage` is preserved raw provider evidence (UnknownRecord by design); numeric
// extraction here is the normalization boundary.
function readUsageField(usage: StringMap<unknown> | undefined, key: string): number | null {
  if (!usage) return null
  const value = usage[key]
  return typeof value === "number" && value >= 0 ? value : null
}
interface StringMap<T> { [key: string]: T }
