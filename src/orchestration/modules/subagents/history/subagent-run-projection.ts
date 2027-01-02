import { advanceTogether } from "../../../../infra/substrate/projection/advance-together.js"
import { createEventProjection, parseProjectionFact, reduceEvents } from "../../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventStateReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { InvariantViolation } from "../../../../infra/guards/invariant.js"
import type { ChildSessionWork } from "../../../module-contract/module-seams.js"
import { reduceSessionDurationEvent, SESSION_DURATION_FACT_TYPES } from "../../../session/runtime-facts/session-duration-projection.js"
import { parseSubagentRunFact, type SubagentRunFact } from "../facts.js"
import type { SubagentRunEntry, SubagentRunState } from "./subagent-run-types.js"
import { HashMap, Option } from "effect"
import { isOneOf } from "../../../../infra/guards/is-one-of.js"

export const SUBAGENT_RUN_FACT_TYPES = ["child_run.created", "subagent.prompted", "subagent.completed", "subagent.interrupted", "subagent.paused", "subagent.resumed", "subagent.canceled"] as const

/** What the held ledger of a child folds: its runs, and the active time that its session records over all of them. */
const LEDGER_FACT_TYPES: readonly string[] = [...SUBAGENT_RUN_FACT_TYPES, ...SESSION_DURATION_FACT_TYPES]
const isDurationFact = (event: StoredFact): boolean => isOneOf(SESSION_DURATION_FACT_TYPES, event.type)

// Equal activity timestamps keep the original ledger's creation order.
function subagentRunsFromProjection(state: SubagentRunState): SubagentRunEntry[] {
  return Array.from(HashMap.values(state.runs))
    .sort((a, b) => firstTimestamp(a.entry) - firstTimestamp(b.entry) || a.ordinal - b.ordinal)
    .map(({ entry }) => ({
      ...entry,
      tools: [...entry.tools],
      promptToolNames: entry.promptToolNames ? [...entry.promptToolNames] : undefined,
    }))
}

export function loadSubagentRunsFromEvents(events: readonly StoredFact[]): SubagentRunEntry[] {
  return subagentRunsFromProjection(reduceEvents(events, {
    initialState,
    reduce: reduceSubagentRunEvent,
    factTypes: SUBAGENT_RUN_FACT_TYPES,
  }))
}

/** Reads one child's run ledger, advancing its held fold through new facts. */
export async function readSubagentRuns(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): Promise<SubagentRunEntry[]> {
  return subagentRunsFromProjection(await subagentRunProjection(reader, sessionId).replay())
}

/** Reads the run ledger and the active time of each named child, from one read
 *  of every child. A ledger that cannot be read rejects only its own child's outcome. */
export async function readSubagentWorkOfEach(
  reader: AsyncEventStateReadSurface,
  sessionIds: readonly string[],
): Promise<ReadonlyMap<string, PromiseSettledResult<Pick<ChildSessionWork, "activeMs"> & { readonly runs: readonly SubagentRunEntry[] }>>> {
  const outcomes = await advanceTogether(reader, sessionIds.map((sessionId) => ({ aggregateId: `session:${sessionId}`, projection: subagentRunProjection(reader, sessionId) })), LEDGER_FACT_TYPES)
  // SAFETY: one outcome answers each session, in order.
  return new Map(outcomes.map((outcome, index) => [sessionIds[index]!, outcome.status === "rejected" ? outcome : { status: "fulfilled", value: { runs: subagentRunsFromProjection(outcome.value), activeMs: outcome.value.activeMs } }]))
}

function subagentRunProjection(reader: AsyncEventStateReadSurface, sessionId: string) {
  return heldProjection(reader, `subagent-runs:${sessionId}`, () => createEventProjection<SubagentRunState>(reader, {
    aggregateId: `session:${sessionId}`,
    factTypes: LEDGER_FACT_TYPES,
    initialState,
    reduce: (state, event) => isDurationFact(event) ? { ...state, activeMs: reduceSessionDurationEvent({ accumulatedActiveMs: state.activeMs }, event).accumulatedActiveMs } : reduceSubagentRunEvent(state, event),
    // A newer build can write a duration that this one cannot read. The runs, which decide a Resume, still read.
    reduceUnreadableFact(state, event, violation) {
      if (isDurationFact(event)) return state
      throw violation
    },
  }))
}

function initialState(): SubagentRunState {
  return {
    runCount: 0,
    completedCount: 0,
    failedCount: 0,
    interruptedCount: 0,
    activeMs: 0,
    runs: HashMap.empty(),
  }
}

function reduceSubagentRunEvent(state: SubagentRunState, event: StoredFact): SubagentRunState {
  const fact = parseProjectionFact(event, parseSubagentRunFact)

  switch (fact.type) {
    case "child_run.created":
      return commitRun(state, createdRunEntry(fact.payload, event), { runCount: 1 })
    case "subagent.prompted":
      return commitRun(state, promptedRunEntry(requireOpenSubagentRun(state, fact.payload.childRunId, event), fact.payload, event))
    case "subagent.completed": {
      const existing = requireUnsettledSubagentRun(state, fact.payload.childRunId, event)
      return commitRun(state, completedRunEntry(existing, fact.payload, event), {
        completedCount: fact.payload.status === "completed" ? 1 : 0,
        failedCount: fact.payload.status === "failed" ? 1 : 0,
        interruptedCount: existing.status === "interrupted" ? -1 : 0,
      })
    }
    case "subagent.interrupted":
      return commitRun(
        state,
        interruptedRunEntry(requireOpenSubagentRun(state, fact.payload.childRunId, event), fact.payload, event),
        { interruptedCount: 1 },
      )
    case "subagent.paused": {
      const existing = requireSubagentRun(state, fact.payload.childRunId, event)
      if (existing.status !== "created") {
        throw new InvariantViolation({
          kind: "duplicate-event",
          eventType: event.type,
          eventPosition: event.position,
          aggregateId: event.aggregateId,
          detail: `subagent ${fact.payload.childRunId} is not running (${existing.status})`,
        })
      }
      return commitRun(state, {
        ...existing,
        status: "paused",
        pausedBy: fact.payload.pausedBy,
        pausedAt: event.timestamp,
        pauseEventId: event.id,
      })
    }
    case "subagent.resumed": {
      const existing = requireUnsettledSubagentRun(state, fact.payload.childRunId, event)
      if (fact.payload.continuation !== (existing.continuationCount ?? 0) + 1) {
        throw new InvariantViolation({
          kind: "duplicate-event",
          eventType: event.type,
          eventPosition: event.position,
          aggregateId: event.aggregateId,
          detail: `subagent ${fact.payload.childRunId} continuation is out of sequence`,
        })
      }
      return commitRun(state, {
        ...existing,
        status: "created",
        continuationCount: fact.payload.continuation,
        ...(fact.payload.maxTurns !== undefined && fact.payload.maxTurns !== existing.maxTurns
          ? { initialMaxTurns: existing.initialMaxTurns ?? existing.maxTurns, maxTurns: fact.payload.maxTurns } : {}),
        interruptedAt: undefined,
        interruptionEventId: undefined,
        interruptionReason: undefined,
        recoveryId: undefined,
        pausedBy: undefined,
        pausedAt: undefined,
        pauseEventId: undefined,
      })
    }
    case "subagent.canceled": {
      const existing = requireSubagentRun(state, fact.payload.childRunId, event)
      if (existing.status !== "failed" && existing.status !== "partial") {
        throw new InvariantViolation({
          kind: "duplicate-event",
          eventType: event.type,
          eventPosition: event.position,
          aggregateId: event.aggregateId,
          detail: `subagent ${fact.payload.childRunId} did not end failed or partial (${existing.status})`,
        })
      }
      const byPerson = fact.payload.by === "person"
      return commitRun(state, {
        ...existing,
        status: byPerson ? "stopped" : "cancelled",
        canceledAfter: existing.status,
      }, { failedCount: existing.status === "failed" ? -1 : 0 })
    }
  }
}

function createdRunEntry(
  payload: Extract<SubagentRunFact, { type: "child_run.created" }>["payload"],
  event: StoredFact,
): SubagentRunEntry {
  return {
    childSessionId: payload.childSessionId,
    childRunId: payload.childRunId,
    status: "created",
    conversationId: payload.conversationId,
    parentSessionId: payload.parentSessionId,
    parentConversationId: payload.parentConversationId,
    toolUseId: payload.parentToolCallId,
    parentDepth: payload.parentDepth,
    agentType: payload.persona.name,
    personaKind: payload.persona.kind,
    capabilityGrant: payload.capabilityGrant,
    admittedModuleIds: [...payload.admittedModuleIds],
    skillsRevision: payload.skillsRevision,
    description: payload.description,
    model: payload.model,
    tools: [...payload.tools],
    maxTurns: payload.budget.maxTurns,
    maxTokens: payload.budget.maxTokens,
    createdAt: event.timestamp,
    createPosition: event.position,
    createEventId: event.id,
    executionCwd: payload.executionCwd,
    ...(payload.modelRequestId ? { modelRequestId: payload.modelRequestId } : {}),
    ...(payload.effort ? { effort: payload.effort } : {}),
    ...(payload.fork ? { fork: true } : {}),
    ...(payload.answerSchema === undefined ? {} : { answerSchema: payload.answerSchema }),
    ...(payload.quietSuccess ? { quietSuccess: true } : {}),
    ...(payload.needsThisComputer ? { needsThisComputer: true } : {}),
  }
}

function promptedRunEntry(
  existing: SubagentRunEntry,
  payload: Extract<SubagentRunFact, { type: "subagent.prompted" }>["payload"],
  event: StoredFact,
): SubagentRunEntry {
  return {
    ...existing,
    prompt: payload.prompt,
    task: payload.task,
    promptToolNames: [...payload.toolNames],
    promptedAt: event.timestamp,
    promptEventId: event.id,
  }
}

function completedRunEntry(
  existing: SubagentRunEntry,
  payload: Extract<SubagentRunFact, { type: "subagent.completed" }>["payload"],
  event: StoredFact,
): SubagentRunEntry {
  return {
    ...existing,
    status: payload.status,
    interruptedAt: undefined,
    interruptionEventId: undefined,
    interruptionReason: undefined,
    recoveryId: undefined,
    pausedBy: undefined,
    pausedAt: undefined,
    pauseEventId: undefined,
    isError: payload.isError,
    ...(payload.modelFailure ? { modelFailure: true as const } : {}),
    ...(payload.unlanded ? { unlanded: payload.unlanded } : {}),
    durationMs: payload.durationMs,
    ...(payload.totalTokens !== undefined ? { totalTokens: payload.totalTokens } : {}),
    ...(payload.inputTokens !== undefined ? { inputTokens: payload.inputTokens } : {}),
    ...(payload.outputTokens !== undefined ? { outputTokens: payload.outputTokens } : {}),
    ...(payload.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: payload.cacheReadInputTokens } : {}),
    ...(payload.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: payload.cacheCreationInputTokens } : {}),
    ...(payload.reasoningTokens !== undefined ? { reasoningTokens: payload.reasoningTokens } : {}),
    ...(payload.totalCostUsd !== undefined ? { totalCostUsd: payload.totalCostUsd } : {}),
    ...(payload.toolUses !== undefined ? { toolUses: payload.toolUses } : {}),
    resultBytes: payload.resultBytes,
    resultSha256: payload.resultSha256,
    resultPreview: payload.resultPreview,
    result: payload.result,
    publications: payload.publications,
    completedAt: event.timestamp,
    completionPosition: event.position,
    completionEventId: event.id,
  }
}

function interruptedRunEntry(
  existing: SubagentRunEntry,
  payload: Extract<SubagentRunFact, { type: "subagent.interrupted" }>["payload"],
  event: StoredFact,
): SubagentRunEntry {
  return {
    ...existing,
    status: "interrupted",
    completedAt: event.timestamp,
    interruptedAt: event.timestamp,
    interruptionEventId: event.id,
    interruptionReason: payload.reason,
    recoveryId: payload.recoveryId,
  }
}

function requireSubagentRun(state: SubagentRunState, childRunId: string, event: StoredFact): SubagentRunEntry {
  const existing = Option.getOrUndefined(HashMap.get(state.runs, childRunId))?.entry
  if (existing) return existing
  throw new InvariantViolation({
    kind: "missing-producer-event",
    eventType: event.type,
    eventPosition: event.position,
    aggregateId: event.aggregateId,
    detail: `child_run.created has not been observed for childRunId ${childRunId}`,
  })
}

function requireOpenSubagentRun(state: SubagentRunState, childRunId: string, event: StoredFact): SubagentRunEntry {
  const existing = requireSubagentRun(state, childRunId, event)
  if (existing.status === "created" || (existing.status === "interrupted" && existing.interruptionReason === "runtime_restarted")) return existing
  throw new InvariantViolation({
    kind: "duplicate-event",
    eventType: event.type,
    eventPosition: event.position,
    aggregateId: event.aggregateId,
    detail: `subagent ${childRunId} is already terminal (${existing.status})`,
  })
}

/** A run with no terminal completion: running, paused, or interrupted by a
 *  crash. It continues from a pause, from a crash, or from a planned
 *  replacement that authorized it while it still ran, and a person's Stop
 *  completes it from any of these. A build that predates the Stop of a paused
 *  run rejects the `subagent.paused` then `subagent.completed` sequence, so a
 *  fallback to such a build cannot read the runs of a child stopped while
 *  paused. */
function requireUnsettledSubagentRun(state: SubagentRunState, childRunId: string, event: StoredFact): SubagentRunEntry {
  const existing = requireSubagentRun(state, childRunId, event)
  if (existing.status === "paused") return existing
  return requireOpenSubagentRun(state, childRunId, event)
}

function commitRun(
  state: SubagentRunState,
  next: SubagentRunEntry,
  increments: Partial<Pick<SubagentRunState, "runCount" | "completedCount" | "failedCount" | "interruptedCount">> = {},
): SubagentRunState {
  const ordinal = Option.getOrUndefined(HashMap.get(state.runs, next.childRunId))?.ordinal ?? state.runCount
  return {
    ...state,
    runCount: state.runCount + (increments.runCount ?? 0),
    completedCount: state.completedCount + (increments.completedCount ?? 0),
    failedCount: state.failedCount + (increments.failedCount ?? 0),
    interruptedCount: state.interruptedCount + (increments.interruptedCount ?? 0),
    runs: HashMap.set(state.runs, next.childRunId, { entry: next, ordinal }),
  }
}

/** When a run began: the first of its creation, prompt, and completion times it records. */
export function firstTimestamp(entry: SubagentRunEntry): number {
  return entry.createdAt ?? entry.promptedAt ?? entry.completedAt ?? 0
}
