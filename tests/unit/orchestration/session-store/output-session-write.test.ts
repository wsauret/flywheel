import { describe, it, expect, afterEach, jest, spyOn } from "bun:test"
import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect"
import { createSessionStore } from "../../../../src/orchestration/session-store/store"
import { countStateRequests } from "../../../helpers/state-requests"
import { createSessionStoreTestContext } from "./_session-store-fixtures"
import { createOutputSession, type OutputSession } from "../../../../src/orchestration/session-store/output-session"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import { createMocks, flushMicrotasks, makeAssistantEvent, makeAssistantTextEvent, makeAssistantThinkingEvent } from "./_output-session-fixtures"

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

  it("shows only the newest live intent, restoring the prior step when a draft or preview disappears", () => {
    const { updateEntry } = createMocks()
    const output = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    session = output
    function step() {
      output.flush()
      return updateEntry.mock.calls.findLast(([patch]) => "step" in patch)?.[0].step
    }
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
    expect(step()).toBe("Bash")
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

  it("assistant thinking runtime event alone creates standalone thinking block", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.dispatchRuntimeEvent(makeAssistantThinkingEvent("deep thoughts"))
    await flushMicrotasks()

    // Thinking without tool context creates a standalone thinking block
    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.kind).toBe("thinking")
  })

  it("assistant text runtime event updates the store with a TextBlock", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.dispatchRuntimeEvent(makeAssistantTextEvent("Hello world"))
    await flushMicrotasks()

    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []
    const textBlock = findBlock(blocks, "text")
    expect(textBlock).toBeDefined()
    expect(textBlock?.content).toContain("Hello world")
  })

  it("pushSystemMessage updates the store with a SystemBlock", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.pushSystemMessage("something went wrong", 1000)

    await flushMicrotasks()
    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []
    const systemBlock = findBlock(blocks, "system")
    expect(systemBlock).toBeDefined()
    expect(systemBlock?.message).toBe("something went wrong")
  })

  // ── beginTurn ──

  it("provider response start sets thinking start time for top-level thinking blocks", async () => {
    const realNow = Date.now
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    try {
      session.beginTurn()
      Date.now = () => 5000
      session.dispatchRuntimeEvent({ type: "agent.provider_response.started", data: {} })

      Date.now = () => 6000
      session.dispatchRuntimeEvent(makeAssistantEvent([
        { type: "tool_use", id: "t1", name: "Read", input: { path: "test.ts" } },
      ]))
      session.dispatchRuntimeEvent(makeAssistantThinkingEvent("initial thinking"))
      await flushMicrotasks()
    } finally {
      Date.now = realNow
    }

    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []
    const thinking = findBlock(blocks, "thinking")
    expect(thinking).toBeDefined()
    expect(thinking).toMatchObject({ timestamp: 5000, content: "initial thinking" })
  })

  it("nested provider response start does not drive the parent model phase", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.dispatchRuntimeEvent({
      type: "agent.provider_response.started",
      data: { parent_tool_use_id: "subagent-tool" },
    })
    await flushMicrotasks()

    expect(updateEntry.mock.calls).toHaveLength(0)
  })

  // ── pushUserMessage ──

  it("pushUserMessage pushes an injected user message", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.pushUserMessage("injected message", 3000, { injected: true })
    await flushMicrotasks()

    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []

    const userMsg = findBlock(blocks, "userMessage")
    expect(userMsg).toBeDefined()
    expect(userMsg?.content).toBe("injected message")
    expect(userMsg?.injected).toBe(true)
    expect(userMsg?.pending).toBe(false)
  })

  it("pushUserMessage with queued=true marks message as queued (not system-injected)", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    const images = [{ mediaType: "image/png", data: "aGk=" }]
    session.pushUserMessage("pending message [Image #1]", 3000, { queued: true, submissionIds: ["queued-1"], images })
    expect(session.getBlocks()).toContainEqual(expect.objectContaining({ kind: "userMessage", pending: true, submissionIds: ["queued-1"], images }))
    await flushMicrotasks()

    const blockCalls = blockSnapshots(updateEntry)
    const blocks = blockCalls.at(-1) ?? []
    const userMsg = findBlock(blocks, "userMessage")
    expect(userMsg).toBeDefined()
    expect(userMsg?.pending).toBe(true)
    expect(userMsg?.injected).toBe(false)
    session.drainQueued()
    expect(session.getBlocks()).toContainEqual(expect.objectContaining({ kind: "userMessage", pending: false, images }))
  })

  // ── pushSystemMessage ──

  it("multiple assistant runtime events accumulate blocks", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    session.dispatchRuntimeEvent(makeAssistantTextEvent("first"))
    session.dispatchRuntimeEvent(makeAssistantTextEvent("second"))
    await flushMicrotasks()

    const blocks = session.getBlocks()
    // Text blocks get merged, so we have at least 1
    expect(blocks.length).toBeGreaterThanOrEqual(1)
    expect(blocks[0]?.kind).toBe("text")
  })

  // ── Seeded sessions still stream ──

  // Regression: seedBlocks fires the builder's change notification during
  // construction. If that happens before onChange is wired, the change latch
  // arms with no consumer to re-arm it and every later streamed update stays
  // silent until the end-of-turn flush — blocks render all at once.
  it("session seeded with priorBlocks still syncs streamed updates incrementally", async () => {
    const { updateEntry } = createMocks()
    const prior: AnyBlock[] = [{ kind: "userMessage", id: "user-1", content: "hi", timestamp: 1, pending: false, injected: false }]
    session = createOutputSession({ updateEntry, prior: { blocks: prior, sequenceStart: 0 }, executionCwd: "/workspace" })
    await flushMicrotasks()
    ;updateEntry.mockClear()

    session.dispatchRuntimeEvent(makeAssistantTextEvent("streamed"))
    await flushMicrotasks()

    const blockCalls = blockSnapshots(updateEntry)
    expect(blockCalls.length).toBeGreaterThan(0)
    const blocks = blockCalls.at(-1) ?? []
    expect(blocks.some((b) => b.kind === "text")).toBe(true)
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

  it("output session writes the visible suffix count with every coalesced block patch", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({
      updateEntry,
      prior: { blocks: [{ kind: "text", id: "durable", content: "history", timestamp: 0 }], sequenceStart: 0 },
      executionCwd: "/workspace",
    })
    await flushMicrotasks()
    expect(updateEntry.mock.calls.at(-1)?.[0]).toMatchObject({ visibleMessageCountSuffix: 1 })

    session.dispatchRuntimeEvent(makeAssistantTextEvent("new answer"))
    await flushMicrotasks()
    expect(updateEntry.mock.calls.at(-1)?.[0]).toMatchObject({ visibleMessageCountSuffix: 2 })

    session.dispatchRuntimeEvent(makeAssistantTextEvent(" continued"))
    await flushMicrotasks()
    expect(updateEntry.mock.calls.at(-1)?.[0]).toMatchObject({ visibleMessageCountSuffix: 3 })
  })
})
