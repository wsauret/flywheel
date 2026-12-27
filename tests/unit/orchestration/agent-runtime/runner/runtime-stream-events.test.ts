import { describe, expect, test } from "bun:test"

import type { ConnectionState } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { applySessionNoticeOperation, type SessionNotice, type SessionNoticeOperation } from "../../../../../src/infra/substrate/events/session-notice.js"
import type { StreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { createRuntimeStreamEvents } from "../../../../../src/orchestration/agent-runtime/runner/stream-events/runtime-stream-events.js"
import { createTurnUsageTracker } from "../../../../../src/orchestration/agent-runtime/request/usage/turn-usage-tracker.js"
import type { RunnableAgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { RequestToolMap, testCapabilityModules, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js"

/** The session state that one runner's notices and connection state fold into, across its runs. */
function sessionState() {
  let notices: readonly SessionNotice[] = []
  const states: ConnectionState[] = []
  const operations: SessionNoticeOperation[] = []
  const onNotice = (operation: SessionNoticeOperation): void => {
    operations.push(operation)
    notices = applySessionNoticeOperation(notices, operation, Date.now())
  }
  return {
    onNotice,
    onConnectionState: (state: ConnectionState) => { states.push(state) },
    notices: () => notices.map((notice) => notice.title),
    current: () => notices[0],
    states,
    resolves: () => operations.filter((operation) => operation.type === "resolve-scope").length,
  }
}

/** The stream events of one run, as runtime assembly creates them for the run. */
async function runStream(session: ReturnType<typeof sessionState>) {
  const modules = testCapabilityModules()
  const options: RunnableAgentOptions = {
    model: "test",
    ...testDirectories(process.cwd()),
    purpose: { kind: "interactive-chat" },
    agentsMd: "",
    onEvent: () => {},
    onNotice: session.onNotice,
    awaitModelAccessSettled: async () => {}, captureRuntimeConfig: testRuntimeConfigCapture,
    captureProviderConnection: () => { throw new Error("unused in this test") },
    runtimeSurfaces: { accountRequests: noAccountRequests, launcher: refusingLauncher },
    moduleSelection: () => modules,
    conversation: { kind: "stateless" },
    lifecycle: { kind: "one-shot", onConnectionState: session.onConnectionState },
  }
  const surface = new RequestToolMap()
  await surface.resolve()
  return createRuntimeStreamEvents({
    options,
    contextWindow: () => 100_000,
    costTracker: createTurnUsageTracker({ emit: () => {}, budgetStreamId: "test" }),
    providerSessionKey: "provider-session",
    sessionId: "session-1",
    parentToolUseId: undefined,
    surface,
  })
}

const text: StreamEvent = { kind: "text_delta", blockKey: "a", text: "token" }
const retry: StreamEvent = {
  kind: "stream_retry", attempt: 1, maxAttempts: 3, reason: "overloaded", delayMs: 10,
  error: { name: "Error", message: "overloaded" },
}
const resample: StreamEvent = { kind: "stream_resample", attempt: 1, maxAttempts: 2, nextAttemptDisablesReasoning: false }
const status: StreamEvent = { kind: "provider_status", message: "Degraded", level: "info" }

describe("runtime stream events: notices and connection state change on transitions", () => {
  test.each([
    ["stream_retry", retry, "Reconnecting to model provider"],
    ["stream_resample", resample, "Model repeated itself"],
    ["provider_status", status, "Provider status"],
  ] as const)("after a %s notice the first text delta resolves notices once and sets connected; 100 more resolve nothing", async (_kind, notice, title) => {
    const session = sessionState()
    const stream = await runStream(session)
    stream.onEvent(text)
    const before = { resolves: session.resolves(), states: session.states.length }
    stream.onEvent(notice)
    expect(session.notices()).toEqual([title])
    stream.onEvent(text)
    expect(session.notices()).toEqual([])
    expect(session.resolves()).toBe(before.resolves + 1)
    expect(session.states.at(-1)).toBe("connected")
    const settled = { resolves: session.resolves(), states: session.states.length }
    for (let index = 0; index < 100; index++) stream.onEvent(text)
    expect({ resolves: session.resolves(), states: session.states.length }).toEqual(settled)
  })

  test.each([
    text,
    { kind: "thinking_delta", blockKey: "r", text: "" },
    { kind: "tool_input_start", toolUseId: "t", name: "read" },
    { kind: "done", stopReason: "end_turn" },
  ] as const)("retry notices survive acknowledgement until output or settlement: %o", async (output) => {
    const session = sessionState()
    const stream = await runStream(session)
    stream.onEvent(retry)
    stream.onEvent({ kind: "context_update", promptTokens: 10, contextWindow: 100 })
    stream.onEvent({ kind: "compaction_start" })
    stream.onEvent({ kind: "stream_attempt_start", disableReasoning: false })
    expect(session.notices()).toEqual(["Reconnecting to model provider"])
    expect(session.states).toEqual(["retrying"])
    expect(session.resolves()).toBe(0)

    stream.onEvent({ kind: "provider_response_started" })
    stream.onEvent({ kind: "usage", final: false, inputTokens: 1, outputTokens: 0, cacheReadTokens: null, cacheCreateTokens: 0, reasoningTokens: 0 })
    stream.onEvent({ kind: "text_delta", blockKey: "a", text: "" })
    expect(session.current()).toMatchObject({ message: "overloaded", retry: { count: 1, maxRetries: 3 } })
    expect(session.states).toEqual(["retrying"])
    stream.onEvent(output)
    expect(session.notices()).toEqual([])
    expect(session.states).toEqual(["retrying", "connected"])
  })

  test("each run connects once on its first text and clears any notice left by the previous run", async () => {
    const session = sessionState()
    const firstRun = await runStream(session)
    firstRun.onEvent(text)
    firstRun.onEvent(text)
    expect(session.states).toEqual(["connected"])

    const secondRun = await runStream(session)
    secondRun.onEvent(text)
    secondRun.onEvent(text)
    expect(session.states).toEqual(["connected", "connected"])
    secondRun.onEvent(retry)

    const nextRun = await runStream(session)
    nextRun.onEvent({ kind: "context_update", promptTokens: 10, contextWindow: 100 })
    expect(session.notices()).toEqual(["Reconnecting to model provider"])
    nextRun.onEvent(text)
    expect(session.notices()).toEqual([])
    expect(session.states).toEqual(["connected", "connected", "retrying", "connected"])
  })
})
