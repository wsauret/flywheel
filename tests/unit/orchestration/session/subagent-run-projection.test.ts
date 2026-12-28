import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { InvariantViolation } from "../../../../src/infra/guards/invariant"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { loadSubagentRunsFromEvents, readSubagentRuns } from "../../../../src/orchestration/modules/subagents/history/subagent-run-projection"
import type { SubagentRunFact } from "../../../../src/orchestration/modules/subagents/facts"
import { childRunCreated } from "../../../helpers/subagent-runs"
import { buildSubagentCompleted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { countStateRequests, factsRead } from "../../../helpers/state-requests"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

let tmpDir: string

function appendFact(store: LocalSqliteEventStore, sessionId: string, fact: SubagentRunFact): StoredFact {
  return store.append({
    aggregateId: `session:${sessionId}`,
    type: fact.type,
    version: fact.version,
    timestamp: Date.now(),
    actor: fact.actor,
    sessionId,
    payload: fact.payload,
  })
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "flywheel-subagent-projection-"))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe("subagent-run projection invariants", () => {
  test("run reads advance without rereading prior runs", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    try {
      for (const count of [2, 40]) {
        const sessionId = `history-${count}`
        for (let i = 0; i < count; i += 1) {
          appendFact(store, sessionId, childRunCreated({ childSessionId: sessionId, parentSessionId: "parent", parentToolCallId: `run-${i}` }))
        }
        const counter = countStateRequests(asAsyncEventReadSurface(store))
        expect(await readSubagentRuns(counter.reader, sessionId)).toHaveLength(count)
        counter.take()
        appendFact(store, sessionId, {
          type: "subagent.prompted", version: 3, actor: "flywheel",
          payload: { childRunId: "run-0", prompt: "review", task: "review", toolNames: [] },
        })
        const runs = await readSubagentRuns(counter.reader, sessionId)
        expect(runs[0]?.prompt).toBe("review")
        expect(factsRead(counter.take())).toBe(1)
      }
    } finally {
      store.close()
    }
  })

  test("subagent.prompted without prior child_run.created throws InvariantViolation kind=missing-producer-event", () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const sessionId = "subagent-orphan-1"
    appendFact(store, sessionId, {
      type: "subagent.prompted",
      version: 3,
      actor: "flywheel",
      payload: {
        childRunId: "ghost-run",
        prompt: "do the thing",
        task: "you are an agent",
        toolNames: ["read"],
      },
    })

    let caught: unknown
    try {
      loadSubagentRunsFromEvents(store.read({ aggregateId: `session:${sessionId}` }))
    } catch (err) {
      caught = err
    }
    store.close()

    expect(caught).toBeInstanceOf(InvariantViolation)
    if (!(caught instanceof InvariantViolation)) throw new TypeError("expected invariant violation")
    const violation = caught
    expect(violation.kind).toBe("missing-producer-event")
    expect(violation.eventType).toBe("subagent.prompted")
    expect(violation.detail).toContain("ghost-run")
  })

  test("happy path: created -> prompted -> completed assembles a full timeline entry", () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const sessionId = "subagent-happy"
    appendFact(store, sessionId, childRunCreated({ childSessionId: sessionId, parentSessionId: "parent", parentToolCallId: "run-1", persona: { name: "reviewer", kind: "persona" }, model: "claude-test" }))
    appendFact(store, sessionId, {
      type: "subagent.prompted",
      version: 3,
      actor: "flywheel",
      payload: {
        childRunId: "run-1",
        prompt: "review the diff",
        task: "You are a reviewer",
        toolNames: ["read", "search"],
      },
    })
    appendFact(store, sessionId, buildSubagentCompleted({
      childRunId: "run-1", status: "completed", isError: false, content: "looks ok", durationMs: 250, totalTokens: 30, inputTokens: 20, outputTokens: 10,
      cacheReadInputTokens: 5, cacheCreationInputTokens: 2, reasoningTokens: 3, totalCostUsd: 0.04, toolUses: 2,
    }))

    const runs = loadSubagentRunsFromEvents(store.read({ aggregateId: `session:${sessionId}` }))
    store.close()

    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      childRunId: "run-1",
      status: "completed",
      agentType: "reviewer",
      model: "claude-test",
      prompt: "review the diff",
      // The launch fact records the composed task instructions, NOT the
      // assembled system prompt the provider later received.
      task: "You are a reviewer",
      totalTokens: 30,
      inputTokens: 20,
      outputTokens: 10,
      cacheReadInputTokens: 5,
      cacheCreationInputTokens: 2,
      reasoningTokens: 3,
      totalCostUsd: 0.04,
      toolUses: 2,
      resultPreview: "looks ok",
    })
  })

  test("projects a run binding with complete recovery authority", () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const sessionId = "child-session"
    appendFact(store, sessionId, {
      type: "child_run.created",
      version: 4,
      actor: "flywheel",
      payload: {
        childSessionId: sessionId,
        childRunId: "run-2",
        conversationId: "child-conversation",
        parentSessionId: "parent-session",
        parentConversationId: "parent-conversation",
        parentToolCallId: "tool-2",
        persona: { name: "explorer", kind: "persona" },
        capabilityGrant: {
          operation: "the subagent tool",
          required: ["subagents"],
          capabilities: ["subagents"],
          moduleIds: ["subagents"],
          requireWorkflowConfirmation: true,
          workflowsMode: "off",
          identity: "grant-1",
        },
        admittedModuleIds: ["subagents"],
        skillsRevision: 7,
        model: "claude-test",
        effort: "medium",
        tools: ["read", "handoff"],
        executionCwd: tmpDir,
        budget: { maxTurns: 30, maxTokens: 12_000 },
        parentDepth: 1,
        description: "inspect child sessions",
      },
    })

    const runs = loadSubagentRunsFromEvents(store.read({ aggregateId: `session:${sessionId}` }))
    store.close()

    expect(runs).toEqual([
      expect.objectContaining({
        childSessionId: sessionId,
        childRunId: "run-2",
        conversationId: "child-conversation",
        parentSessionId: "parent-session",
        parentConversationId: "parent-conversation",
        toolUseId: "tool-2",
        agentType: "explorer",
        model: "claude-test",
        tools: ["read", "handoff"],
        executionCwd: tmpDir,
        parentDepth: 1,
        status: "created",
      }),
    ])
  })

  test("projects an agent-requested cancellation as a terminal cancelled run", () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const sessionId = "subagent-cancelled"
    appendFact(store, sessionId, childRunCreated({ childSessionId: sessionId, parentSessionId: "parent", parentToolCallId: "run-cancelled" }))
    appendFact(store, sessionId, buildSubagentCompleted({ childRunId: "run-cancelled", status: "cancelled", isError: false, content: "canceled", durationMs: 10 }))

    const runs = loadSubagentRunsFromEvents(store.read({ aggregateId: `session:${sessionId}` }))
    store.close()
    expect(runs[0]).toMatchObject({ status: "cancelled", isError: false, resultPreview: "canceled" })
  })
})
