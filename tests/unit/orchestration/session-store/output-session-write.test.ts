import { describe, it, expect, afterEach, jest, spyOn } from "bun:test"
import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect"
import { createSessionStore } from "../../../../src/orchestration/session-store/store"
import { countStateRequests } from "../../../helpers/state-requests"
import { createSessionStoreTestContext } from "./_session-store-fixtures"
import { createOutputSession, type OutputSession } from "../../../../src/orchestration/session-store/output-session"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import { createMocks, makeAssistantEvent, makeAssistantTextEvent, makeAssistantThinkingEvent } from "./_output-session-fixtures"

/** Every block snapshot the session synced to the store, in call order. */
function blockSnapshots(updateEntry: ReturnType<typeof createMocks>["updateEntry"]): (readonly AnyBlock[])[] {
  return updateEntry.mock.calls.flatMap(([patch]) => patch.outputBlocks === undefined ? [] : [patch.outputBlocks])
}

function findBlock<K extends AnyBlock["kind"]>(blocks: readonly AnyBlock[], kind: K): Extract<AnyBlock, { kind: K }> | undefined {
  return blocks.find((block): block is Extract<AnyBlock, { kind: K }> => block.kind === kind)
}

describe("createOutputSession — write/push behaviors", () => {
  let session: OutputSession | null = null

  afterEach(() => {
    session?.dispose()
    session = null
  })

  function openLiveSession() {
    const { updateEntry } = createMocks()
    const output = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    session = output
    const step = () => {
      output.flush()
      return updateEntry.mock.calls.findLast(([patch]) => "step" in patch)?.[0].step
    }
    return { output, step }
  }

  it("shows only the newest live intent, restoring the prior step when a draft or preview disappears", () => {
    const { output, step } = openLiveSession()
    output.beginTurn()
    output.dispatchRuntimeEvent(makeAssistantEvent([
      { type: "tool_use", id: "shell", name: "bash", input: { summary: "Check   result", command: "printf private" } },
    ]))
    expect(step()).toBe("Check result")
    output.applyProjectionEvent({ type: "push-thinking", text: "private", timestamp: 1, blockKey: "thinking" })
    expect(step()).toBe("Check result")
    output.applyProjectionEvent({ type: "push-text", text: "  ", timestamp: 2, blockKey: "draft" })
    expect(step()).toBe("Check result")
    output.applyProjectionEvent({ type: "push-text", text: "Next\n  action  ", timestamp: 2, blockKey: "draft" })
    expect(step()).toBe("Next action")
    for (const [name, input, intent] of [
      ["subagent", { persona: "advisor", description: "Check launch" }, "Check launch"],
      ["workflow", { summary: "Check workflow", source: "review" }, "Check workflow"],
    ] as const) {
      output.applyProjectionEvent({ type: "tool-use", name, input: {}, toolUseId: name, timestamp: 3 })
      output.dispatchRuntimeEvent({ type: "tool.input.delta", data: { tool_use_id: name, partial_json: JSON.stringify(input) } })
      expect(step()).toBe(intent)
      output.applyProjectionEvent({ type: "abandon-tool-inputs" })
      expect(step()).toBe("Next action")
    }
    for (let i = 0; i < 36; i++) {
      output.applyProjectionEvent({ type: "tool-use", name: "bash", input: {}, toolUseId: `preview-${i}`, timestamp: 3 })
    }
    expect(step()).toBe("Next action")
    output.applyProjectionEvent({ type: "abandon-tool-inputs" })
    expect(step()).toBe("Next action")
    output.applyProjectionEvent({ type: "retract-draft", kind: "text", blockKeys: ["draft"], timestamp: 4 })
    expect(step()).toBe("Check result")
    output.dispatchRuntimeEvent(makeAssistantEvent([
      { type: "tool_use", id: "unsummarized", name: "bash", input: { command: "printf private" } },
    ]))
    expect(step()).toBe("Bash")
    output.endTurn()
    expect(step()).toBeUndefined()
    output.beginTurn()
    output.dispatchRuntimeEvent({ type: "tool.result.available", data: { tool_use_id: "shell", outcome: "ok", content: [] } })
    expect(step()).toBeUndefined()
  })

  it("keeps the prior step until a streaming call says what it does, and names a call without a summary once its input is known", () => {
    const { output, step } = openLiveSession()
    const start = (name: string, toolUseId: string) => { output.applyProjectionEvent({ type: "tool-use", name, input: {}, toolUseId, timestamp: 1 }) }
    const delta = (tool_use_id: string, partial_json: string) => { output.dispatchRuntimeEvent({ type: "tool.input.delta", data: { tool_use_id, partial_json } }) }
    output.beginTurn()
    start("bash", "shell")
    expect(step()).toBeUndefined()
    delta("shell", '{"summary":"Check the build"')
    expect(step()).toBeUndefined()
    delta("shell", ',"command":"bun')
    expect(step()).toBe("Check the build")
    // A file's body can stream for long after its path, so the path alone names the call.
    start("write", "file")
    expect(step()).toBe("Check the build")
    delta("file", '{"path":"src/index.ts","content":"export')
    expect(step()).toBe("Write")
    start("workflow", "flow")
    expect(step()).toBe("Write")
    delta("flow", '{"summary":"Review the change"')
    expect(step()).toBe("Review the change")
    // Input that is complete without any detail is known too.
    start("models", "models")
    expect(step()).toBe("Review the change")
    output.applyProjectionEvent({ type: "tool-input-complete", toolUseId: "models", name: "models", input: {}, timestamp: 2 })
    expect(step()).toBe("List Models")
  })

  it("publishes the final prefix during silence and cancels a pending publication on disposal", () => {
    jest.useFakeTimers()
    const { updateEntry } = createMocks()
    const output = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    session = output
    const append = (text: string) => {
      output.applyProjectionEvent({ type: "push-text", blockKey: "live", timestamp: 1, text })
      output.flush()
    }
    try {
      append("Check")
      append(" the")
      append(" results")
      expect(updateEntry.mock.calls.at(-1)?.[0].step).toBe("Check")
      jest.advanceTimersByTime(260)
      expect(updateEntry.mock.calls.at(-1)?.[0].step).toBe("Check the results")
      append(" now")
      output.dispose()
      const writes = updateEntry.mock.calls.length
      jest.advanceTimersByTime(260)
      expect(updateEntry.mock.calls).toHaveLength(writes)
    } finally {
      jest.useRealTimers()
    }
  })

  it.each([3, 100])("paces and caps prose without reading history across %i sessions", async size => {
    const { runtime, cleanup } = createSessionStoreTestContext()
    let now = 1_000
    const clock = spyOn(performance, "now").mockImplementation(() => now)
    try {
      const store = createSessionStore(runtime, runtime.runSync(EventReaderService))
      for (let i = 0; i < size; i++) store.openSessionRuntime({ sessionId: `${i}`, conversationId: `conv-${i}` })
      const requests = countStateRequests({
        ...store,
        historyKind: (): "text" => "text",
      })
      const blocks = Array.from({ length: size }, (_, i) => ({
        get kind() { return requests.reader.historyKind() },
        id: `old-${i}`, timestamp: i, content: "prior turn",
      }))
      const output = createOutputSession({
        updateEntry: patch => requests.reader.updateEntry("0", patch),
        executionCwd: "/workspace",
        prior: { blocks, sequenceStart: 100 },
      })
      session = output
      output.pushUserMessage("New request", size)
      expect(store.get("0")?.step).toBeUndefined()
      requests.take()
      const delta = (text: string) => {
        now += 20
        output.applyProjectionEvent({ type: "push-text", text, timestamp: now, blockKey: "live" })
        expect(requests.take().map(request => request.method)).toEqual(["updateEntry"])
        return store.get("0")?.step
      }
      expect(delta("Start")).toBe("Start")
      for (let i = 0; i < 10; i++) expect(delta("x")).toBe("Start")
      now += 250
      expect(delta("y".repeat(200))).toBe(`Start${"x".repeat(10)}${"y".repeat(145)}`)
      output.beginTurn()
      output.flush()
      expect(store.get("0")?.step).toBeUndefined()
    } finally {
      clock.mockRestore()
      await cleanup()
    }
  })

  it("only a top-level provider response starts the parent thinking clock", () => {
    const clock = spyOn(performance, "now").mockReturnValue(1_000)
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    try {
      session.beginTurn()
      const countBeforeNested = updateEntry.mock.calls.length
      clock.mockReturnValue(1_020)
      session.dispatchRuntimeEvent({
        type: "agent.provider_response.started",
        data: { parent_tool_use_id: "subagent-tool" },
      }, 4000)
      expect(session.streamPhase).toBeNull()
      expect(updateEntry.mock.calls).toHaveLength(countBeforeNested)

      session.dispatchRuntimeEvent({ type: "agent.provider_response.started", data: {} }, 5000)
      session.dispatchRuntimeEvent(makeAssistantEvent([
        { type: "tool_use", id: "t1", name: "Read", input: { path: "test.ts" } },
      ]), 6000)
      session.dispatchRuntimeEvent(makeAssistantThinkingEvent("initial thinking"), 6000)
      session.flush()
      const blocks = blockSnapshots(updateEntry).at(-1) ?? []
      expect(findBlock(blocks, "thinking")).toMatchObject({ timestamp: 5000, content: "initial thinking" })
    } finally {
      clock.mockRestore()
    }
  })

  // ── pushUserMessage ──

  it("publishes injected messages without queuing them", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.pushUserMessage("injected message", 3000, { injected: true })
    expect(blockSnapshots(updateEntry).at(-1)).toEqual([
      expect.objectContaining({ kind: "userMessage", content: "injected message", injected: true, pending: false }),
    ])
  })

  // Seeding must not latch the change notification before its listener is wired.
  // The session must publish each subsequent answer without an explicit flush.
  it("publishes each new answer and its visible suffix count after seeding", () => {
    jest.useFakeTimers()
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({
        updateEntry,
        prior: { blocks: [{ kind: "text", id: "durable", content: "history", timestamp: 0 }], sequenceStart: 0 },
        executionCwd: "/workspace",
      })
      jest.advanceTimersByTime(20)
      expect(updateEntry.mock.calls.at(-1)?.[0].visibleMessageCountSuffix).toBe(1)
      session.dispatchRuntimeEvent(makeAssistantTextEvent("first"))
      jest.advanceTimersByTime(20)
      expect(updateEntry.mock.calls.at(-1)?.[0].visibleMessageCountSuffix).toBe(2)
      expect(blockSnapshots(updateEntry).at(-1)?.[1]).toMatchObject({ kind: "text", content: "first" })
      session.dispatchRuntimeEvent(makeAssistantTextEvent("second"))
      jest.advanceTimersByTime(20)
      expect(updateEntry.mock.calls.at(-1)?.[0].visibleMessageCountSuffix).toBe(3)
      expect(blockSnapshots(updateEntry).at(-1)?.map((block) => block.kind === "text" && block.content)).toEqual(["history", "first", "second"])
    } finally {
      jest.useRealTimers()
    }
  })

  // The sync throttle reads performance.now(). A stubbed clock keeps a stall of
  // the test process between flush and the first delta from making the first
  // delta overdue, and moves time past the throttle without letting the
  // pending timer fire, which is the overdue state under test.
  it("forces an overdue pending sync from the next streamed update", () => {
    const realNow = performance.now
    let now = 1000
    performance.now = () => now
    const { updateEntry } = createMocks()
    try {
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      session.flush()
      ;updateEntry.mockClear()

      session.dispatchRuntimeEvent({
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "text_delta", text: "first " }, block_key: "answer" },
      })
      expect(updateEntry.mock.calls).toHaveLength(0)

      now += 25
      session.dispatchRuntimeEvent({
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "text_delta", text: "second" }, block_key: "answer" },
      })
    } finally {
      performance.now = realNow
    }

    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls).toHaveLength(1)
    const blocks = blockCalls[0] ?? []
    const text = findBlock(blocks, "text")
    expect(text).toMatchObject({ content: "first second" })
  })
})
