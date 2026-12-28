import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import type { LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { hashSystemPrompt, hashToolSurface } from "../../../../../../src/orchestration/session/diagnostics/provider-request-audit-hash"
import type { ProviderRequestAuditFact } from "../../../../../../src/orchestration/session/runtime-facts/provider-request-audit-facts"
import type { SessionRuntimeFact } from "../../../../../../src/orchestration/session/runtime-facts/session-runtime-event-types"
import { childRunCreated } from "../../../../../helpers/subagent-runs"
import { buildSubagentCompleted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import type { SubagentRunFact } from "../../../../../../src/orchestration/modules/subagents/facts"
import type { WorkflowQueueFact } from "../../../../../../src/workflows/view/view-facts"
import { plainAgentTree } from "../../../../../helpers/workflow-view"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

type TestFact = ProviderRequestAuditFact | SessionRuntimeFact | SubagentRunFact | WorkflowQueueFact

interface UsageInput {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens?: number
  reasoningTokens?: number
  workflowAttemptId?: string
  parentToolUseId?: string
}

export function withEfficiencyStore(sessionId: string, run: (store: LocalSqliteEventStore) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "step-efficiency-"))
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmp)))
  try {
    run(store)
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function appendFact(store: LocalSqliteEventStore, sessionId: string, fact: TestFact, timestamp: number): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type: fact.type,
    version: fact.version,
    timestamp,
    actor: fact.actor,
    sessionId,
    payload: fact.payload,
  })
}

export function appendSingleStepStarted(store: LocalSqliteEventStore, sessionId: string): void {
  appendQueueCreated(store, sessionId)
  appendFact(store, sessionId, {
    type: "step.resume_state.recorded",
    version: 2,
    actor: "flywheel",
    payload: { attemptId: "step-1", conversationId: "conv-worker" },
  }, 1_100)
  appendStepStatus(store, sessionId, "running", 1_200)
}

export function appendStepStatus(
  store: LocalSqliteEventStore,
  sessionId: string,
  status: "running" | "completed" | "failed" | "skipped",
  timestamp: number,
): void {
  appendFact(store, sessionId, {
    type: "step.status.changed",
    version: 2,
    actor: "flywheel",
    payload: { attemptId: "step-1", status },
  }, timestamp)
}

export function appendPrompt(
  store: LocalSqliteEventStore,
  sessionId: string,
  requestId: string,
  conversationId: string,
  turn: number,
  timestamp: number,
  parentToolUseId?: string,
): void {
  appendFact(store, sessionId, {
    type: "prompt.assembled",
    version: 5,
    actor: "flywheel",
    payload: {
      requestId,
      identity: { providerSessionKey: conversationId, conversationId },
      turn,
      promptKind: parentToolUseId ? "subagent" : "worker",
      systemPromptHash: hashSystemPrompt("test system prompt"),
      toolSurfaceHash: hashToolSurface([], []),
      systemPrompt: "test system prompt",
      promptSha256: "a".repeat(64),
      messageCount: 1,
      estimatedContextTokens: 100,
      attemptStaticTokens: 10,
      contextWindow: 200_000,
      ...(parentToolUseId ? { parentToolUseId } : { treeLeafEntryId: "leaf-1" }),
    },
  }, timestamp)
  appendFact(store, sessionId, {
    type: "tool_surface.selected",
    version: 5,
    actor: "flywheel",
    payload: {
      requestId,
      identity: { providerSessionKey: conversationId, conversationId },
      turn,
      toolSurfaceHash: hashToolSurface([], []),
      tools: [],
      omittedTools: [],
    },
  }, timestamp + 1)
  appendFact(store, sessionId, {
    type: "model.requested",
    version: 6,
    actor: "flywheel",
    payload: {
      requestId,
      identity: { providerSessionKey: conversationId, conversationId },
      turn,
      model: "test-model",
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      interactionProfileId: "default",
    },
  }, timestamp + 2)
}

export function appendResponse(
  store: LocalSqliteEventStore,
  sessionId: string,
  requestId: string,
  conversationId: string,
  turn: number,
  timestamp: number,
  input: { durationMs: number; outcome?: "ok" | "stream_error" | "context_overflow" },
): void {
  const outcome = input.outcome ?? "ok"
  appendFact(store, sessionId, {
    type: "model.response_received",
    version: 3,
    actor: "provider",
    payload: {
      requestId,
      identity: { providerSessionKey: conversationId, conversationId },
      turn,
      outcome,
      durationMs: input.durationMs,
      ...(outcome === "ok" ? { stopReason: "end_turn" } : { error: { tag: "TransientDisconnect", message: "retryable" } }),
    },
  }, timestamp)
}

export function appendUsage(
  store: LocalSqliteEventStore,
  sessionId: string,
  requestId: string,
  conversationId: string,
  turn: number,
  timestamp: number,
  input: UsageInput,
): void {
  appendFact(store, sessionId, {
    type: "model.usage.recorded",
    version: 5,
    actor: "provider",
    payload: {
      requestId,
      identity: { providerSessionKey: conversationId, conversationId },
      turn,
      attemptId: requestId,
      coverage: "complete",
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadInputTokens: input.cacheReadInputTokens,
      cacheCreationInputTokens: input.cacheCreationInputTokens ?? 0,
      reasoningTokens: input.reasoningTokens ?? 0,
      promptTokens: input.inputTokens + input.cacheReadInputTokens + (input.cacheCreationInputTokens ?? 0),
      ...(input.workflowAttemptId ? { workflowAttemptId: input.workflowAttemptId } : {}),
      ...(input.parentToolUseId ? { parentToolUseId: input.parentToolUseId } : {}),
    },
  }, timestamp)
}

export function appendSubagentTool(store: LocalSqliteEventStore, sessionId: string): void {
  appendFact(store, sessionId, {
    type: "tool.input.completed",
    version: 2,
    actor: "agent",
    payload: {
      toolUseId: "tool-sub", providerCallId: "tool-sub", providerToolName: "subagent",
      toolName: "subagent",
      input: { persona: "reviewer" },
      inputBytes: 2,
      inputSha256: "i",
      inputPreview: "{}",
      executionMode: "background",
      traceKind: "subagent",
      childHasOwnViewport: false,
      modelRequestId: "req-parent",
    },
  }, 1_500)
  appendFact(store, sessionId, {
    type: "tool.result.recorded",
    version: 3,
    actor: "flywheel",
    payload: { toolUseId: "tool-sub", outcome: "ok", modelRequestId: "req-parent" },
  }, 1_510)
  appendFact(store, sessionId, childRunCreated({ childSessionId: "child", parentSessionId: sessionId, parentToolCallId: "tool-sub", childRunId: "child-1", modelRequestId: "req-parent" }), 1_520)
}

export function appendChildTool(store: LocalSqliteEventStore, sessionId: string): void {
  appendFact(store, sessionId, {
    type: "tool.input.completed",
    version: 2,
    actor: "agent",
    payload: {
      toolUseId: "tool-read", providerCallId: "tool-read", providerToolName: "read",
      toolName: "read",
      input: { path: "src/a.ts" },
      inputBytes: 2,
      inputSha256: "i2",
      inputPreview: "{}",
      executionMode: "foreground",
      traceKind: "tool",
      childHasOwnViewport: false,
      modelRequestId: "req-child",
      parentToolUseId: "tool-sub",
    },
  }, 1_620)
  appendFact(store, sessionId, {
    type: "tool.result.recorded",
    version: 3,
    actor: "flywheel",
    payload: { toolUseId: "tool-read", outcome: "ok", modelRequestId: "req-child", parentToolUseId: "tool-sub" },
  }, 1_670)
}

export function appendSubagentCompleted(store: LocalSqliteEventStore, sessionId: string, timestamp = 1_800): void {
  appendFact(store, sessionId, buildSubagentCompleted({
    childRunId: "child-1", status: "completed", isError: false, content: "ok", durationMs: 300, totalTokens: 40, inputTokens: 30, outputTokens: 10,
    cacheReadInputTokens: 20, cacheCreationInputTokens: 0, reasoningTokens: 2, totalCostUsd: 0.04, toolUses: 1,
  }), timestamp)
}

export function appendParentSubagentScenario(store: LocalSqliteEventStore, sessionId: string): void {
  appendSingleStepStarted(store, sessionId)
  appendPrompt(store, sessionId, "req-parent", "conv-worker", 1, 1_300)
  appendUsage(store, sessionId, "req-parent", "conv-worker", 1, 1_400, {
    workflowAttemptId: "step-1",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadInputTokens: 50,
    cacheCreationInputTokens: 10,
    reasoningTokens: 5,
  })
  appendResponse(store, sessionId, "req-parent", "conv-worker", 1, 1_410, { durationMs: 200 })
  appendSubagentTool(store, sessionId)
  appendPrompt(store, sessionId, "req-child", "conv-child", 1, 1_550, "tool-sub")
  appendUsage(store, sessionId, "req-child", "conv-child", 1, 1_600, {
    parentToolUseId: "tool-sub",
    inputTokens: 30,
    outputTokens: 10,
    cacheReadInputTokens: 20,
    reasoningTokens: 2,
  })
  appendResponse(store, sessionId, "req-child", "conv-child", 1, 1_610, { durationMs: 80 })
  appendChildTool(store, sessionId)
  appendSubagentCompleted(store, sessionId)
  appendStepStatus(store, sessionId, "completed", 2_000)
}

export function appendQueueCreated(store: LocalSqliteEventStore, sessionId: string, attemptIds: readonly string[] = ["step-1"]): void {
  const attempts = attemptIds.map((id) => ({
    id,
    definitionId: "implement",
    briefId: "implement",
    workflowDefinitionId: "plan-implement",
    name: "Implement",
    status: "pending" as const,
    writes: [],
    resumeRevertCount: 0,
  }))
  appendFact(store, sessionId, {
    type: "queue.created",
    version: 10,
    actor: "flywheel",
    payload: { rows: { status: "running", cursor: 0, mutationLog: [], attempts } },
  }, 1_000)
  appendFact(store, sessionId, {
    type: "queue.tree.changed",
    version: 4,
    actor: "flywheel",
    payload: { tree: plainAgentTree(attempts) },
  }, 1_000)
}
