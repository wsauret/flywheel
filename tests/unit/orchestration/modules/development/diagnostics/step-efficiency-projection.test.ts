import { describe, expect, test } from "bun:test"
import { loadStepEfficiencyFromEvents } from "../../../../../../src/orchestration/modules/development/diagnostics/step-efficiency-projection"
import {
  appendFact,
  appendParentSubagentScenario,
  appendPrompt,
  appendResponse,
  appendQueueCreated,
  appendSingleStepStarted,
  appendStepStatus,
  appendSubagentCompleted,
  appendSubagentTool,
  appendUsage,
  withEfficiencyStore,
} from "./_step-efficiency-fixtures"

function entriesFor(store: Parameters<Parameters<typeof withEfficiencyStore>[1]>[0], sessionId: string) {
  return loadStepEfficiencyFromEvents(store.read({ aggregateId: `session:${sessionId}` }))
}

describe("step efficiency projection", () => {
  test("counts output recovery breadcrumbs by truncation cause", () => {
    const sessionId = "session-efficiency-output-recovery"
    withEfficiencyStore(sessionId, (store) => {
      appendSingleStepStarted(store, sessionId)
      appendPrompt(store, sessionId, "req-parent", "conv-worker", 1, 1_300)
      appendFact(store, sessionId, {
        type: "tool.input.completed",
        version: 2,
        actor: "agent",
        payload: {
          toolUseId: "tool-bash", providerCallId: "tool-bash", providerToolName: "bash",
          toolName: "bash",
          input: { command: "bun run test" },
          inputBytes: 24,
          inputSha256: "input",
          inputPreview: "{\"command\":\"bun run test\"}",
          executionMode: "foreground",
          traceKind: "tool",
          childHasOwnViewport: false,
          modelRequestId: "req-parent",
        },
      }, 1_500)
      appendFact(store, sessionId, {
        type: "tool.result.recorded",
        version: 3,
        actor: "flywheel",
        payload: {
          toolUseId: "tool-bash",
          outcome: "ok",
          modelRequestId: "req-parent",
          contentTruncated: true,
          originalContentBytes: 60_000,
          originalContentSha256: "original",
          fullContentPath: "/scratch/flywheel-output.txt",
          semanticOutputTruncated: true,
          byteOutputTruncated: false,
        },
      }, 1_550)
      appendStepStatus(store, sessionId, "completed", 2_000)

      const [entry] = entriesFor(store, sessionId)
      expect(entry).toMatchObject({
        outputRecoveryCount: 1,
        semanticOutputRecoveryCount: 1,
        byteOutputRecoveryCount: 0,
      })
    })
  })

  test("counts the request of a script's model call in the step whose request made the script", () => {
    const sessionId = "session-efficiency-script-call"
    withEfficiencyStore(sessionId, (store) => {
      appendSingleStepStarted(store, sessionId)
      appendPrompt(store, sessionId, "req-parent", "conv-worker", 1, 1_300)
      appendResponse(store, sessionId, "req-parent", "conv-worker", 1, 1_400, { durationMs: 100 })
      appendFact(store, sessionId, {
        type: "tool.input.completed", version: 2, actor: "agent",
        payload: {
          toolUseId: "tool-code#1", providerCallId: "tool-code#1", providerToolName: "llm", toolName: "llm",
          input: { label: "classify" }, inputBytes: 2, inputSha256: "input", inputPreview: "{}",
          executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
          parentToolUseId: "tool-code", modelRequestId: "req-parent",
        },
      }, 1_450)
      appendPrompt(store, sessionId, "req-call", "call-1", 1, 1_500, "tool-code#1")
      appendUsage(store, sessionId, "req-call", "call-1", 1, 1_600, { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 0, parentToolUseId: "tool-code#1" })
      appendResponse(store, sessionId, "req-call", "call-1", 1, 1_610, { durationMs: 50 })
      appendStepStatus(store, sessionId, "completed", 2_000)

      expect(entriesFor(store, sessionId)[0]).toMatchObject({ modelRequests: 2, parentRequests: 2, subagentRequests: 0, modelLatencyMs: 150, inputTokens: 7, outputTokens: 3 })
    })
  })

  test("counts thinking-stall escape-hatch telemetry from stream summaries", () => {
    const sessionId = "session-efficiency-thinking-summary"
    withEfficiencyStore(sessionId, (store) => {
      appendSingleStepStarted(store, sessionId)
      appendPrompt(store, sessionId, "req-parent", "conv-worker", 1, 1_300)
      appendFact(store, sessionId, {
        type: "model.stream.summary.recorded",
        version: 3,
        actor: "flywheel",
        payload: {
          requestId: "req-parent",
          identity: { providerSessionKey: "conv-worker", conversationId: "conv-worker" },
          turn: 1,
          rawEventCount: 10,
          startedAt: 1_350,
          completedAt: 1_500,
          countsBySource: { normalized: 8, watchdog: 2 },
          countsByKind: { thinking_stall: 2, stream_retry: 1 },
          interDelta: { count: 1, meanMs: 10, p50Ms: 10, p90Ms: 10, p99Ms: 10, maxMs: 10, ge1s: 0, ge2s: 0, ge5s: 0, ge10s: 0 },
          watchdog: { thinkingStallCount: 2, maxStallMs: 120_000 },
          recovery: { streamRetryCount: 1, reasoningDisabledRetryCount: 1 },
          bigGapTransitions: [],
          generation: { kind: "unavailable", reason: "tokenizer-preparation-failed" },
        },
      }, 1_510)
      appendStepStatus(store, sessionId, "completed", 2_000)

      const [entry] = entriesFor(store, sessionId)
      expect(entry).toMatchObject({
        thinkingStallCount: 2,
        thinkingStallRecoveryCount: 1,
      })
    })
  })

  test("separates parent and subagent work across the full step and an inclusive interval", () => {
    const sessionId = "session-efficiency-subagent"
    withEfficiencyStore(sessionId, (store) => {
      appendParentSubagentScenario(store, sessionId)

      const events = store.read({ aggregateId: `session:${sessionId}` })
      const [entry] = loadStepEfficiencyFromEvents(events)
      expect(entry).toMatchObject({
        attemptId: "step-1",
        agentName: "Implement",
        status: "completed",
        durationMs: 800,
        modelRequests: 2,
        successfulModelRequests: 2,
        failedModelRequests: 0,
        modelLatencyMs: 280,
        parentModelLatencyMs: 200,
        subagentModelLatencyMs: 80,
        parentRequests: 1,
        subagentRequests: 1,
        inputTokens: 130,
        outputTokens: 30,
        cacheReadInputTokens: 70,
        cacheCreationInputTokens: 10,
        reasoningTokens: 7,
        promptTokens: 210,
        subagentCostUsd: 0.04,
        toolCallCount: 2,
        toolCompletedCount: 2,
        toolLatencyMs: 60,
        foregroundToolLatencyMs: 10,
        subagentToolLatencyMs: 50,
        subagentCount: 1,
        failedSubagentCount: 0,
        subagentDurationMs: 300,
      })
      expect(entry?.cacheHitRatio).toBeCloseTo(70 / 210, 10)
      const [interval] = loadStepEfficiencyFromEvents(events, { after: 1_400, before: 1_610 })
      expect(interval).toMatchObject({
        modelRequests: 2,
        parentRequests: 1,
        subagentRequests: 1,
        modelLatencyMs: 280,
        inputTokens: 130,
        outputTokens: 30,
        cacheReadInputTokens: 70,
        subagentCostUsd: 0,
        toolCallCount: 1,
        subagentCount: 0,
      })
    })
  })

  // A reopened agent continues in its failed attempt's conversation, so the
  // failed attempt's request that recorded no usage stays its own.
  test("counts each request of a reopened conversation on the attempt that made it", () => {
    const sessionId = "session-efficiency-reopened"
    withEfficiencyStore(sessionId, (store) => {
      appendQueueCreated(store, sessionId, ["step-1", "step-2"])
      const start = (attemptId: string, timestamp: number) => {
        appendFact(store, sessionId, { type: "step.resume_state.recorded", version: 2, actor: "flywheel", payload: { attemptId, conversationId: "conv-worker" } }, timestamp)
        appendFact(store, sessionId, { type: "step.status.changed", version: 2, actor: "flywheel", payload: { attemptId, status: "running" } }, timestamp)
      }
      start("step-1", 1_200)
      appendPrompt(store, sessionId, "req-failed", "conv-worker", 1, 1_300)
      appendResponse(store, sessionId, "req-failed", "conv-worker", 1, 1_450, { durationMs: 150, outcome: "stream_error" })
      appendStepStatus(store, sessionId, "failed", 1_700)
      start("step-2", 2_000)
      appendPrompt(store, sessionId, "req-reopened", "conv-worker", 2, 2_100)
      appendResponse(store, sessionId, "req-reopened", "conv-worker", 2, 2_200, { durationMs: 100 })

      const entries = entriesFor(store, sessionId)
      expect(entries).toMatchObject([
        { attemptId: "step-1", status: "failed", durationMs: 500, modelRequests: 1, successfulModelRequests: 0,
          failedModelRequests: 1, modelLatencyMs: 150, inputTokens: 0, outputTokens: 0 },
        { attemptId: "step-2", modelRequests: 1, failedModelRequests: 0, modelLatencyMs: 100 },
      ])
    })
  })

  test("uses subagent completion totals when child request usage is unavailable", () => {
    const sessionId = "session-efficiency-subagent-fallback"
    withEfficiencyStore(sessionId, (store) => {
      appendSingleStepStarted(store, sessionId)
      appendPrompt(store, sessionId, "req-parent", "conv-worker", 1, 1_300)
      appendResponse(store, sessionId, "req-parent", "conv-worker", 1, 1_410, { durationMs: 200 })
      appendSubagentTool(store, sessionId)
      appendSubagentCompleted(store, sessionId)
      appendStepStatus(store, sessionId, "completed", 2_000)

      const [entry] = entriesFor(store, sessionId)
      expect(entry).toMatchObject({
        modelRequests: 1,
        parentRequests: 1,
        subagentRequests: 0,
        inputTokens: 30,
        outputTokens: 10,
        cacheReadInputTokens: 20,
        reasoningTokens: 2,
        subagentCostUsd: 0.04,
        subagentCount: 1,
        subagentDurationMs: 300,
      })
    })
  })

})
