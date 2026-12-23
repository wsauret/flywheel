import { Database } from "bun:sqlite"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import type { StoredFact } from "../../src/infra/substrate/store/event-store-types.js"
import { configureSqliteEventStore } from "../../src/infra/substrate/store/sqlite-event-store-core.js"
import { resolveEventStoreDbFile } from "../../src/infra/platform/files/paths.js"
import { WORKSPACE_STATE_EPOCH } from "../../src/orchestration/workspace-state/workspace-state-generation.js"

export const SESSION_SUMMARY_FIXTURE_FACT_TYPES = [
  "budget.process.started",
  "budget.invocation.recorded",
  "budget.stream.completed",
  "model.context.measured",
  "model.usage.measured",
  "model.turn.completed",
  "session.duration.recorded",
  "file.changed",
  "session.created",
  "session.child.linked",
] as const

export interface SessionSummaryFixtureDimensions {
  readonly relevantFacts: number
  readonly semanticUsageIds: number
  readonly sessions: number
}

const FIXTURE_SESSION_COUNT = 633

/** One session in eleven is a chat, the root included, and every other session is a subagent. */
function fixtureSessionKind(index: number): "chat" | "subagent" {
  return index % 11 === 0 ? "chat" : "subagent"
}

export const LARGE_SESSION_SUMMARY_HISTORY = {
  relevantFacts: 530_000,
  semanticUsageIds: 59_000,
  sessions: FIXTURE_SESSION_COUNT,
  /** The session catalog lists only chats. */
  listedSessions: Array.from({ length: FIXTURE_SESSION_COUNT }, (_, index) => fixtureSessionKind(index)).filter((kind) => kind === "chat").length,
  createFacts(): Iterable<StoredFact> {
    return generateLargeSessionSummaryHistory()
  },
} as const

/** Materialize the lazy large-history generator as one real workspace event
 * store. The returned dimensions come from inserted rows, not manifest
 * constants, so the performance scenario can refuse a partial fixture before
 * it starts any clock. */
export function createSessionSummaryHistoryFixture(projectRoot: string): SessionSummaryFixtureDimensions {
  const dbFile = resolveEventStoreDbFile(projectRoot)
  const db = new Database(dbFile, { create: true })
  let relevantFacts = 0
  const semanticUsageIds = new Set<string>()
  const sessions = new Set<string>()
  try {
    // A workspace store the current release creates is in incremental
    // auto-vacuum mode, which SQLite fixes at the first page write. Without
    // it the service converts the store at its first idle check and closes
    // the project the scenario measures.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL")
    configureSqliteEventStore(db)
    const putSequence = db.query("insert or ignore into event_sequence (aggregate_id, seq) values (?, ?)")
    for (let index = 0; index < LARGE_SESSION_SUMMARY_HISTORY.sessions; index++) {
      const sessionId = `session-${index}`
      putSequence.run(`session:${sessionId}`, LARGE_SESSION_SUMMARY_HISTORY.relevantFacts)
      putSequence.run(`conversation:conversation-${sessionId}`, 1)
    }
    const insert = db.query(`
      insert into event (
        position, id, aggregate_id, seq, type, version, timestamp, actor,
        session_id, run_id, payload
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)
    `)
    db.transaction(() => {
      for (const fact of LARGE_SESSION_SUMMARY_HISTORY.createFacts()) {
        insert.run(
          fact.position,
          fact.id,
          fact.aggregateId,
          fact.seq,
          fact.type,
          fact.version,
          fact.timestamp,
          fact.actor,
          fact.sessionId,
          JSON.stringify(fact.payload),
        )
        relevantFacts++
        sessions.add(fact.sessionId)
        const semanticId = fact.payload.attemptId
        if (fact.type === "model.usage.measured" && typeof semanticId === "string") semanticUsageIds.add(semanticId)
      }
      let position = relevantFacts + 1
      for (let index = 0; index < LARGE_SESSION_SUMMARY_HISTORY.sessions; index++) {
        const sessionId = `session-${index}`
        const conversationId = `conversation-${sessionId}`
        insert.run(
          position, `search-tree-${index}`, `conversation:${conversationId}`, 0,
          "chat.tree.created", 1, position, "flywheel", sessionId,
          JSON.stringify({ conversationId, createdAt: "2026-01-01T00:00:00.000Z" }),
        )
        position++
        insert.run(
          position,
          `search-fact-${index}`,
          `conversation:${conversationId}`,
          1,
          "chat.entries.appended",
          1,
          position,
          "flywheel",
          sessionId,
          JSON.stringify({
            conversationId,
            entries: [{
              kind: "message",
              id: `search-entry-${index}`,
              parentId: null,
              timestamp: "2026-01-01T00:00:00.000Z",
              message: { kind: "user", content: `summary fixture searchable marker ${index}` },
            }],
          }),
        )
        position++
      }
      db.exec(`pragma user_version = ${WORKSPACE_STATE_EPOCH}`)
    }).immediate()
  } finally {
    db.close()
  }
  return { relevantFacts, semanticUsageIds: semanticUsageIds.size, sessions: sessions.size }
}

/** Create an explicit stale summary watermark immediately before a cold
 * rebuild request. */
export function createStaleSessionSummaryIndex(projectRoot: string): void {
  const db = new Database(join(projectRoot, ".flywheel", "session-summary.sqlite"), { create: true })
  try {
    db.exec(`
      pragma user_version = 3;
      create table session_summary_watermark (position integer not null);
      insert into session_summary_watermark values (0);
    `)
  } finally {
    db.close()
  }
}

export function sessionSummaryFact(
  position: number,
  sessionId: string,
  type: string,
  version: number,
  payload: Record<string, unknown>,
): StoredFact {
  return {
    aggregateId: `session:${sessionId}`,
    sessionId,
    type,
    version,
    actor: type.startsWith("model.") ? "provider" : "flywheel",
    timestamp: position,
    payload,
    position,
    id: `fact-${position}`,
    seq: position - 1,
  }
}

export function createdFact(position: number, sessionId: string, kind: "chat" | "workflow" | "subagent", parentSessionId?: string): StoredFact {
  return sessionSummaryFact(position, sessionId, "session.created", 1, {
    kind,
    command: kind,
    ...(kind === "workflow" ? { workflowDefinitionId: "fixture-workflow" } : { conversationId: `conversation-${sessionId}` }),
    label: sessionId,
    lastUpdated: "2026-01-01T00:00:00.000Z",
    lifecycleState: "inactive",
    ...(parentSessionId ? { launchedFrom: { parentSessionId, toolUseId: `tool-${sessionId}` } } : {}),
  })
}

/** The creation of a workflow agent `sessionId` that `workflowId` launched
 *  from `parentSessionId`, as one attempt of the workflow. */
export function memberCreated(sessionId: string, workflowId: string, parentSessionId: string): StoredFact {
  const fact = createdFact(0, sessionId, "subagent", parentSessionId)
  return {
    ...fact,
    version: 6,
    payload: {
      label: sessionId,
      lastUpdated: "2026-01-01T00:00:00.000Z",
      lifecycleState: "inactive",
      createdAt: "2026-01-01T00:00:00.000Z",
      launchedFrom: { parentSessionId, conversationId: `conversation-${parentSessionId}`, toolUseId: `tool-${sessionId}` },
      conversationId: `agent-${sessionId}`,
      kind: "workflow-agent",
      command: "workflow-agent",
      workflowMembership: { kind: "attempt", workflowId, attemptId: `attempt-${sessionId}` },
      importedResources: { workflowId, conversationId: `agent-${sessionId}` },
    },
  }
}

export function linkedFact(position: number, parentSessionId: string, childSessionId: string): StoredFact {
  return sessionSummaryFact(position, parentSessionId, "session.child.linked", 1, {
    childSessionId,
    lastUpdated: "2026-01-01T00:00:00.000Z",
  })
}

export function usageV4Fact(position: number, sessionId: string, semanticId: string, cost = 2): StoredFact {
  return sessionSummaryFact(position, sessionId, "model.usage.measured", 4, {
    usageEntryId: semanticId,
    costUsdDelta: cost,
    billedCostUsdDelta: cost,
    inputTokensDelta: 100,
    outputTokensDelta: 10,
    cacheReadTokensDelta: 0,
    cacheCreateTokensDelta: 0,
    reasoningTokensDelta: 0,
    budgetStreamId: `stream-${semanticId}`,
  })
}

export function usageV5Fact(position: number, sessionId: string, sequence: number, cost = 3): StoredFact {
  const hex = sequence.toString(16).padStart(12, "0")
  const attemptId = `00000000-0000-4000-8000-${hex}`
  return sessionSummaryFact(position, sessionId, "model.usage.measured", 5, {
    attemptId,
    occurredAt: "2026-01-01T00:00:00.000Z",
    profileId: "profile",
    attribution: { kind: "candidate", providerId: "provider", instanceId: "instance" },
    spendMode: "direct_api",
    credentialLineage: "00000000-0000-4000-8000-000000000001",
    model: "model",
    tokens: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    classification: "real_spend",
    price: { kind: "priced", estimatedUsd: cost, rateCard: {}, provenance: "fixture" },
    currency: "USD",
    budgetStreamId: `stream-${attemptId}`,
  })
}

/** One settled request as the current release records it. */
export function usageV6Fact(position: number, sessionId: string, sequence: number, cost = 3): StoredFact {
  const fact = usageV5Fact(position, sessionId, sequence, cost)
  return { ...fact, version: 6, payload: { ...fact.payload, coverage: "complete" } }
}

export function usageCumulativeFact(position: number, sessionId: string, cost: number): StoredFact {
  return sessionSummaryFact(position, sessionId, "model.usage.measured", 3, {
    totalCostUsd: cost,
    billedCostUsd: cost,
    inputTokens: cost * 10,
    outputTokens: cost,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    reasoningTokens: 0,
    budgetStreamId: "legacy-stream",
  })
}

const FIXTURE_TIME = "2026-01-01T00:00:00.000Z"

function fixtureParentIndex(index: number): number {
  return Math.floor((index - 1) / 2)
}

/** The creation of fixture session `index` in the version that the current release writes. */
function currentCreatedFact(position: number, index: number): StoredFact {
  const sessionId = `session-${index}`
  const kind = fixtureSessionKind(index)
  return sessionSummaryFact(position, sessionId, "session.created", 6, {
    kind, command: kind, conversationId: `conversation-${sessionId}`, label: sessionId, lastUpdated: FIXTURE_TIME, lifecycleState: "inactive",
    ...(index === 0 ? {} : { launchedFrom: fixtureLaunch(index) }),
    executionCwd: resolve(tmpdir()),
  })
}

function fixtureLaunch(index: number) {
  const parentSessionId = `session-${fixtureParentIndex(index)}`
  return { parentSessionId, conversationId: `conversation-${parentSessionId}`, toolUseId: `tool-session-${index}` }
}

function* generateLargeSessionSummaryHistory(): Generator<StoredFact> {
  let position = 1
  yield currentCreatedFact(position++, 0)
  for (let index = 1; index < LARGE_SESSION_SUMMARY_HISTORY.sessions; index++) {
    const sessionId = `session-${index}`
    yield linkedFact(position++, `session-${fixtureParentIndex(index)}`, sessionId)
    yield usageV6Fact(position++, sessionId, index - 1, 1)
    yield currentCreatedFact(position++, index)
  }
  for (let index = LARGE_SESSION_SUMMARY_HISTORY.sessions - 1; index < LARGE_SESSION_SUMMARY_HISTORY.semanticUsageIds; index++) {
    yield usageV6Fact(position++, `session-${index % LARGE_SESSION_SUMMARY_HISTORY.sessions}`, index, 1)
  }
  for (let index = 0; index < LARGE_SESSION_SUMMARY_HISTORY.semanticUsageIds; index++) {
    yield usageV6Fact(position++, `session-${index % LARGE_SESSION_SUMMARY_HISTORY.sessions}`, index, 1)
  }
  while (position <= LARGE_SESSION_SUMMARY_HISTORY.relevantFacts - 2) {
    const sessionId = `session-${position % LARGE_SESSION_SUMMARY_HISTORY.sessions}`
    yield summaryFillerFact(position, sessionId)
    position++
  }
  yield linkedFact(position++, "session-0", "session-1")
  yield currentCreatedFact(position, LARGE_SESSION_SUMMARY_HISTORY.sessions - 1)
}

function summaryFillerFact(position: number, sessionId: string): StoredFact {
  switch (position % 7) {
    case 0:
      return sessionSummaryFact(position, sessionId, "budget.process.started", 1, {})
    case 1:
      return sessionSummaryFact(position, sessionId, "budget.invocation.recorded", 1, { count: 1 })
    case 2:
      return sessionSummaryFact(position, sessionId, "budget.stream.completed", 2, { budgetStreamId: `fixture-stream-${sessionId}` })
    case 3:
      return sessionSummaryFact(position, sessionId, "model.context.measured", 1, {
        promptTokens: position % 1_000,
        contextWindow: 1_000,
      })
    case 4:
      return sessionSummaryFact(position, sessionId, "model.turn.completed", 1, {
        isError: false,
        totalCostUsd: 0,
        billedCostUsd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    case 5:
      return sessionSummaryFact(position, sessionId, "session.duration.recorded", 1, {
        accumulatedActiveMs: position % 100_000,
      })
    default:
      return sessionSummaryFact(position, sessionId, "file.changed", 1, {
        path: `${sessionId}.ts`,
        displayPath: `${sessionId}.ts`,
        changeKind: "modified",
        before: null,
        after: null,
        lineStats: { added: 1, modified: 1, removed: 1 },
      })
  }
}
