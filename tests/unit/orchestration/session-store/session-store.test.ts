import { afterAll, describe, it, expect, mock, spyOn } from "bun:test"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import type { SessionStore } from "../../../../src/orchestration/session-store/types"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types"
import { NO_MODULE_RUNTIMES } from "../../../../src/infra/definitions/modules/module-runtime"
import { DebugLog, type DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect"
import { createSessionStore } from "../../../../src/orchestration/session-store/store"
import { createOutputSession } from "../../../../src/orchestration/session-store/output-session"
import { createSessionStoreTestContext } from "./_session-store-fixtures"
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work"

const { runtime, cleanup } = createSessionStoreTestContext()
afterAll(cleanup)

// ── Helpers ──

function createMockChatRunner(sessionId: string): ChatRunner & { calls: string[] } {
  const calls: string[] = []
  return {
    sessionId,
    chatModuleHosts: NO_MODULE_RUNTIMES,
    backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
    applyProjectionEvent: () => {},
    abort: () => { calls.push("abort") },
    interrupt: () => false,
    resume: () => { calls.push("resume"); return true },
    terminateBackgroundWork: (toolUseId: string) => { calls.push(`terminate:${toolUseId}`); return true },
    releaseForegroundBash: () => false,
    transferForegroundForReplacement: async () => {},
    adoptHandedOver: async () => {},
    continueSavedWork: async () => {},
    adoptHeldInput: async () => {},
    dispose: async () => { calls.push("dispose") },
    send: async (text: string) => { calls.push(`send:${text}`); return "accepted" },
    deliverHeldMessage: async () => ({ status: "held", reason: "no_reader" }), messageState: async () => "at_rest",
    recallQueuedMessage: async () => null,
    compact: async () => { calls.push("compact"); return false },
    awaitTurnSettlement: async () => {},
    awaitLogicalTurnDurability: async () => {},
    deliverCommitted: () => true,
    deliverBackgroundNotification: async () => true,
    requestWithContext: () => true,
    answerQuestion: () => {},
    cancelQuestion: () => {},
    resumeCommitted: () => false,
    awaitOwedCapacity: async () => false,
    setShown: () => {},
    holdsRunningTurn: () => false,
    prepareForShutdown: () => {},
    interruptExitCut: async () => "running",
    hold: async () => NO_MODULE_RUNTIMES,
    capabilities: async () => () => true,
    promptSections: async () => [],
    seedDisplayBlocks: () => {},
    calls,
  }
}

/** Production protocol in miniature: open the shell entry, then attach the
 *  live runner (shell-then-attach; there is no one-shot spawn path). */
function attachChat(sessionStore: SessionStore, sessionId: string, runner: ChatRunner): void {
  sessionStore.openSessionRuntime({ sessionId, conversationId: `conv-${sessionId}` })
  if (!sessionStore.attachChatRunner(sessionId, runner)) throw new Error(`attachChatRunner refused for ${sessionId}`)
}

describe("SessionStore", () => {
  it("starts the activity clock only when the reported activity changes", () => {
    const clock = spyOn(Date, "now").mockReturnValue(1000)
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    try {
      attachChat(sessionStore, "activity-clock", createMockChatRunner("activity-clock"))
      sessionStore.updateChatEntry("activity-clock", { runnerState: "streaming", streamPhase: "thinking" })
      expect(sessionStore.get("activity-clock")?.activityStartedAt).toBe(1000)
      clock.mockReturnValue(9000)
      sessionStore.updateChatEntry("activity-clock", { tokens: 500, streamPhase: "thinking" })
      expect(sessionStore.get("activity-clock")?.activityStartedAt).toBe(1000)
      sessionStore.updateChatEntry("activity-clock", { streamPhase: "generating" })
      expect(sessionStore.get("activity-clock")?.activityStartedAt).toBe(9000)
      clock.mockReturnValue(12000)
      sessionStore.updateChatEntry("activity-clock", { streamPhase: "tool_executing" })
      expect(sessionStore.get("activity-clock")?.activityStartedAt).toBe(12000)
      clock.mockReturnValue(15000)
      sessionStore.updateChatEntry("activity-clock", { runnerState: "idle", waitingOnBackgroundWork: true })
      expect(sessionStore.get("activity-clock")?.activityStartedAt).toBe(15000)
    } finally {
      clock.mockRestore()
    }
  })

  it("gives the active runner of an attached session only, and none once its removal starts", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const runner = createMockChatRunner("chat-active")
    const release = Promise.withResolvers<void>()
    const disposing = Promise.withResolvers<void>()
    runner.dispose = async () => {
      runner.calls.push("dispose:start")
      disposing.resolve()
      await release.promise
      runner.calls.push("dispose:done")
    }
    sessionStore.openSessionRuntime({ sessionId: "chat-active", conversationId: "conv-chat-active" })
    expect(sessionStore.activeRunner("chat-active")).toBeNull()

    expect(sessionStore.attachChatRunner("chat-active", runner)).toBe(true)
    expect(sessionStore.activeRunner("chat-active")).toBe(runner)
    expect(sessionStore.activeRunner("other-session")).toBeNull()

    const removing = sessionStore.remove("chat-active")
    expect(sessionStore.get("chat-active")).toBeDefined()
    expect(sessionStore.activeRunner("chat-active")).toBeNull()
    await disposing.promise
    expect(runner.calls).toEqual(["dispose:start"])
    expect(sessionStore.get("chat-active")).toBeDefined()
    release.resolve()
    await removing
    expect(runner.calls).toEqual(["dispose:start", "dispose:done"])
    expect(sessionStore.get("chat-active")).toBeUndefined()
  })

  it("skips an unnamed failing runner on targeted refresh and reports it on full refresh", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const target = createMockChatRunner("refresh-target")
    const other = createMockChatRunner("refresh-other")
    target.refreshDeps = async () => { target.calls.push("refresh") }
    other.refreshDeps = async () => {
      other.calls.push("refresh")
      throw new Error("refresh failed")
    }
    attachChat(sessionStore, "refresh-target", target)
    attachChat(sessionStore, "refresh-other", other)

    await sessionStore.refreshDeps(["refresh-target"])

    expect(target.calls).toEqual(["refresh"])
    expect(other.calls).toEqual([])

    await expect(sessionStore.refreshDeps()).rejects.toThrow("refresh-other")
    expect(target.calls).toEqual(["refresh", "refresh"])
    expect(other.calls).toEqual(["refresh"])
  })

  it("opens and controls a subagent through the shared conversation runtime", () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const baseRunner = createMockChatRunner("child")
    const runner: ChatRunner & { calls: string[] } = {
      ...baseRunner,
      interrupt: () => {
        baseRunner.calls.push("interrupt")
        return true
      },
    }

    sessionStore.openSessionRuntime({
      sessionId: "child",
      conversationId: "child-conversation",
      kind: "subagent",
    })

    expect(sessionStore.get("child")).toMatchObject({
      kind: "subagent",
      conversationId: "child-conversation",
      runner: null,
    })
    expect(sessionStore.attachChatRunner("child", runner)).toBe(true)
    expect(sessionStore.activeRunner("child")?.interrupt()).toBe(true)
    expect(runner.calls).toEqual(["interrupt"])
  })

  it("disposeAll aborts parked turns and waits for idle runner disposal", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const question = createMockChatRunner("question")
    const background = createMockChatRunner("background")
    const idle = createMockChatRunner("idle")
    const release = Promise.withResolvers<void>()
    const disposing = Promise.withResolvers<void>()
    idle.dispose = async () => {
      idle.calls.push("dispose:start")
      disposing.resolve()
      await release.promise
      idle.calls.push("dispose:done")
    }
    attachChat(sessionStore, "question", question)
    attachChat(sessionStore, "background", background)
    attachChat(sessionStore, "idle", idle)
    sessionStore.updateEntry("question", { runnerState: "awaiting_user" })
    sessionStore.updateEntry("background", { runnerState: "idle", waitingOnBackgroundWork: true })
    sessionStore.updateEntry("idle", { runnerState: "idle" })

    const disposal = sessionStore.disposeAll()
    await disposing.promise
    expect(sessionStore.get("idle")).toBeDefined()
    expect(idle.calls).toEqual(["dispose:start"])
    release.resolve()
    await disposal
    expect(idle.calls).toEqual(["dispose:start", "dispose:done"])
    expect(question.calls).toEqual(["abort", "dispose"])
    expect(background.calls).toEqual(["abort", "dispose"])
    expect(sessionStore.allIds()).toEqual([])
    expect(sessionStore.get("idle")).toBeUndefined()
  })

  it("tracks explicit session order and reorders by before-id", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))

    for (const sessionId of ["first", "second", "third"]) {
      attachChat(sessionStore, sessionId, createMockChatRunner(sessionId))
    }

    expect(sessionStore.allIds()).toEqual(["first", "second", "third"])
    expect(sessionStore.reorder("third", "first")).toBe(true)
    expect(sessionStore.allIds()).toEqual(["third", "first", "second"])
    expect(sessionStore.reorder("first", null)).toBe(true)
    expect(sessionStore.allIds()).toEqual(["third", "second", "first"])
    expect(sessionStore.reorder("missing", "third")).toBe(false)

    await sessionStore.remove("second")
    expect(sessionStore.allIds()).toEqual(["third", "first"])
  })

  it("batches pre-runner upserts at absolute indexes and advances the visible suffix count", () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const seeded: AnyBlock = { kind: "userMessage", id: "seed", content: "history", timestamp: 1, pending: false, injected: false }
    sessionStore.openSessionRuntime({ sessionId: "pre-runner-001", conversationId: "conv-1", priorBlocks: [seeded], outputSequenceStart: 7 })
    sessionStore.drainOutputChanges("pre-runner-001")

    const block: AnyBlock = { kind: "userMessage", id: "m1", content: "hello", timestamp: 2, pending: false, injected: false }
    expect(sessionStore.appendPreRunnerOutput("pre-runner-001", block)).toBe(true)

    expect(sessionStore.get("pre-runner-001")?.visibleMessageCountSuffix).toBe(1)
    const second = { ...block, id: "m2", content: "next", timestamp: 3 }
    expect(sessionStore.appendPreRunnerOutput("pre-runner-001", second)).toBe(true)
    const batch = sessionStore.drainOutputChanges("pre-runner-001")
    expect(batch.fullResync).toBe(false)
    expect(batch.changes).toEqual([{ kind: "upsert", index: 8, block }, { kind: "upsert", index: 9, block: second }])
    expect(sessionStore.get("pre-runner-001")?.visibleMessageCountSuffix).toBe(2)
  })

  it("a system line shown while a runner holds the display stays before the turn that follows it", () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    sessionStore.openSessionRuntime({ sessionId: "line-001", conversationId: "conv-1", priorBlocks: [] })
    const output = createOutputSession({ executionCwd: "/workspace", updateEntry: (patch) => sessionStore.updateChatEntry("line-001", patch) })
    const runner: ChatRunner = {
      ...createMockChatRunner("line-001"),
      seedDisplayBlocks: (blocks, sequenceStart) => output.seedBlocks(blocks, sequenceStart),
      applyProjectionEvent: (event) => { output.applyProjectionEvent(event); output.flush() },
    }
    expect(sessionStore.attachChatRunner("line-001", runner)).toBe(true)
    output.flush()
    sessionStore.drainOutputChanges("line-001")

    expect(sessionStore.appendSystemLine("line-001", "Creating the experiment worktree...", "info")).toBe(true)
    output.pushUserMessage("design the experiment", 2)
    output.applyProjectionEvent({ type: "push-text", text: "answer", timestamp: 3, blockKey: "answer" })
    output.flush()

    expect(sessionStore.get("line-001")!.outputBlocks().map((block) => block.kind)).toEqual(["system", "userMessage", "text"])
    const changes = sessionStore.drainOutputChanges("line-001").changes
    expect(changes.map((change) => [change.index, "block" in change ? change.block.kind : change.kind])).toEqual([[0, "system"], [1, "userMessage"], [2, "text"]])
    output.dispose()
  })

  it("forwards unchanged the absolute indexes that a runner seeded with its window start mints", () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const prior = [0, 1, 2].map((index): AnyBlock => ({ kind: "text", id: `seed-${index}`, content: "history", timestamp: index }))
    sessionStore.openSessionRuntime({ sessionId: "window-500", conversationId: "conv-1", priorBlocks: prior, outputSequenceStart: 500 })
    const output = createOutputSession({ executionCwd: "/workspace", updateEntry: (patch) => sessionStore.updateChatEntry("window-500", patch) })
    const runner: ChatRunner = { ...createMockChatRunner("window-500"), seedDisplayBlocks: (blocks, sequenceStart) => output.seedBlocks(blocks, sequenceStart) }
    expect(sessionStore.attachChatRunner("window-500", runner)).toBe(true)
    output.flush()
    sessionStore.drainOutputChanges("window-500")

    output.applyProjectionEvent({ type: "push-text", text: "fourth", timestamp: 4, blockKey: "fourth" })
    output.flush()

    expect(sessionStore.drainOutputChanges("window-500").changes).toEqual([{ kind: "insert", index: 503, block: expect.objectContaining({ id: "fourth" }) }])
    output.dispose()
  })

  it("defers one notification per burst, naming changed sessions unless order changed", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    attachChat(sessionStore, "first", createMockChatRunner("first"))
    attachChat(sessionStore, "second", createMockChatRunner("second"))
    await Promise.resolve()
    const notifications: (ReadonlySet<string> | undefined)[] = []
    const unsubscribe = sessionStore.onChange((changed) => { notifications.push(changed) })
    try {
      const revision = sessionStore.revision("second")
      sessionStore.updateChatEntry("second", { tokens: 1 })
      sessionStore.updateChatEntry("second", { tokens: 2, cost: 1.23, contextPercent: 42, streamPhase: "thinking" })
      expect(notifications).toEqual([])
      expect(sessionStore.revision("second")).toBe(revision + 2)
      expect(sessionStore.get("second")).toMatchObject({ tokens: 2, cost: 1.23, contextPercent: 42, streamPhase: "thinking" })
      await Promise.resolve()
      expect(notifications).toEqual([new Set(["second"])])

      // A first move adds a key that the entry did not carry yet.
      sessionStore.updateChatEntry("first", { executionCwd: "/workspace/.worktrees/moved" })
      await Promise.resolve()
      expect(sessionStore.get("first")?.executionCwd).toBe("/workspace/.worktrees/moved")
      expect(notifications).toEqual([new Set(["second"]), new Set(["first"])])

      expect(sessionStore.reorder("second", "first")).toBe(true)
      await Promise.resolve()
      expect(notifications).toEqual([new Set(["second"]), new Set(["first"]), undefined])
    } finally {
      unsubscribe()
    }
  })
})

describe("session duration bookkeeping", () => {
  async function settleBackgroundWork(): Promise<void> {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  }

  /** Runs `use`, lets the background work it starts settle, and returns the
   *  WARN and ERROR records it left. bun test fails the running test on an
   *  unhandled rejection, which in the executor would end the process. */
  async function observe(use: () => void): Promise<readonly DebugLogRecordInput[]> {
    spyOn(DebugLog, "isOpen").mockReturnValue(true)
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    try {
      use()
      await settleBackgroundWork()
      return record.mock.calls.map(([input]) => input).filter((input) => input.type === "log.warn" || input.type === "log.error")
    } finally {
      mock.restore()
    }
  }

  it("leaves a duration row that a newer build wrote in place and records nothing over it", async () => {
    const sessionId = "chat-newer-duration"
    const aggregateId = `session:${sessionId}`
    await runtime.runSync(EventStoreWriterService).append({ aggregateId, sessionId, type: "session.duration.recorded", version: 2, timestamp: 1, actor: "flywheel", payload: { accumulatedActiveMs: 9_000, pausedMs: 12 } })
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    attachChat(sessionStore, sessionId, createMockChatRunner(sessionId))

    const records = await observe(() => {
      sessionStore.updateChatEntry(sessionId, { accumulatedActiveMs: 5_000 })
    })

    expect(records).toEqual([
      expect.objectContaining({ type: "log.warn", sessionId, payload: expect.objectContaining({ message: "session duration row has a shape this release cannot read; it is left in place", version: 2 }) }),
    ])
    expect((await runtime.runSync(EventReaderService).readSlice({ aggregateId, types: ["session.duration.recorded"] })).facts).toEqual([
      expect.objectContaining({ version: 2, payload: { accumulatedActiveMs: 9_000, pausedMs: 12 } }),
    ])
    await sessionStore.remove(sessionId)
  })

  it("disposes the runner and removes the entry when the duration read fails at removal", async () => {
    const sessionId = "chat-duration-read-refused"
    const base = runtime.runSync(EventReaderService)
    const projectionReader = { ...base, readLatestByAggregateAndTypes: async () => { throw new Error("project state request refused: closed-generation") } }
    const sessionStore = createSessionStore(runtime, projectionReader)
    const runner = createMockChatRunner(sessionId)
    attachChat(sessionStore, sessionId, runner)
    spyOn(DebugLog, "isOpen").mockReturnValue(true)
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    try {
      await sessionStore.remove(sessionId)
      expect(record.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({ type: "log.warn", sessionId, payload: expect.objectContaining({ message: "record session duration failed" }) }),
      )
    } finally {
      mock.restore()
    }

    expect(runner.calls).toEqual(["dispose"])
    expect(sessionStore.get(sessionId)).toBeUndefined()
  })

  it("records a duration write that the closed store refuses at WARN, never as an unhandled rejection", async () => {
    const closed = createSessionStoreTestContext()
    try {
      const sessionStore = createSessionStore(closed.runtime, closed.runtime.runSync(EventReaderService))
      attachChat(sessionStore, "chat-closed-store", createMockChatRunner("chat-closed-store"))
      await closed.runtime.dispose()

      const records = await observe(() => {
        sessionStore.updateChatEntry("chat-closed-store", { accumulatedActiveMs: 5_000 })
      })

      expect(records).toEqual([
        expect.objectContaining({ type: "log.warn", sessionId: "chat-closed-store", payload: expect.objectContaining({ message: "record session duration failed", error: "Database has closed" }) }),
      ])
    } finally {
      await closed.cleanup()
    }
  })
})
