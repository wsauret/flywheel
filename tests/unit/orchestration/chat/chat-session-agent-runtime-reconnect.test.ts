import { afterEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter, PersistenceWriteRefused, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createChatSession } from "../../../../src/orchestration/chat/session"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types"
import type { ChatCallbacks, ChatSessionDeps } from "../../../../src/orchestration/chat/types"
import type { LiveAgent } from "../../../../src/orchestration/agent-runtime/runner/runner"
import { newTestRunner } from "../../../helpers/agent-runner.js"
import type { AgentRunResult, Agent, AgentOptions } from "../../../../src/orchestration/agent-runtime/types"
import type { BackgroundExecutionOwner } from "../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { chain, fakeAvailability } from "../agent-runtime/llm/_provider-chain-harness"
import { LlmStreamError, StreamIdleTimeoutError } from "../../../../src/orchestration/agent-runtime/llm/errors"
import { normalizeProviderAttemptFailure } from "../../../../src/orchestration/agent-runtime/llm/stream/provider-failure"
import { CONTINUATION_MESSAGES } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { branchBlocks } from "../../../helpers/branch-blocks"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { forkConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-fork"
import { applySessionNoticeOperation, type SessionNotice } from "../../../../src/infra/substrate/events/session-notice"
import { EventBus } from "../../../../src/infra/substrate/events/event-bus"
import { captureBlocks, createTestChatSessionDeps, inFlightCellsIn } from "./_chat-session-agent-runtime-fixtures"
import { ownHistoryTarget } from "../agent-runtime/_model-client.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { projectFolders } from "../../../helpers/directories.js";

/** `deps` with the session's in-flight cells in `store`, where its
 *  conversation commits retire them. */
function withStoreCells(deps: ChatSessionDeps, store: LocalSqliteEventStore): ChatSessionDeps {
  return { ...deps, infra: { ...deps.infra, sessionEventWriter: inFlightCellsIn(deps.sessionId, asAsyncEventWriter(store)) } }
}

describe("chat session with agent runtime request-owned recovery", () => {
  let session: ChatRunner | null = null
  const persistentReminder = { kind: "user", origin: "system", framing: "turn-context", content: expect.stringContaining('<system-reminder mode="persistent" state="on">') } as const

  afterEach(async () => {
    await session?.dispose()
    session = null
  })

  it.each(["refused save point before a provider retry", "clean exit"] as const)("keeps one local persistence transcript record when a %s meets a failed durability end", async (source) => {
    const error = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 }, "final-result")
    const retryable = source !== "clean exit"
    const failures: unknown[] = []
    let sends = 0
    const view = captureBlocks()
    const deps = createTestChatSessionDeps({
      sessionId: "local-refusal",
      createAgent: () => ({
        send() { sends++ },
        abort() {},
        done: Promise.resolve<AgentRunResult>({
          servedRequests: 0, durationMs: 0,
          terminal: retryable && sends === 0
            ? { kind: "api_error", message: "rate limited", recovery: { kind: "at", atMs: Date.now(), hold: { kind: "rate_limit" } } }
            : { kind: "completed" },
        }),
      }),
      onTreeFailure: (err) => { failures.push(err) },
      updateEntry: view.updateEntry,
    })
    const { endTurn, flushSavePoint } = deps.treeWriter
    if (retryable) deps.treeWriter.flushSavePoint = async () => { throw error }
    deps.treeWriter.endTurn = async () => { throw retryable ? new PersistenceWriteRefused(error.refusal) : error }
    try {
      session = createChatSession({ onError() {}, onEnded() {} }, deps)
      await session.send("work")
      await session.awaitTurnSettlement()
      if (retryable) expect(failures[0]).toBe(error)
      expect(sends).toBe(1)
      expect(view.blocks().filter((block) => block.kind === "system").map((block) => block.message)).toEqual([
        "Local persistence limit exceeded. Flywheel could not save this operation: its encoded request is 129 bytes; the limit is 128 bytes. The file changes already settled. Their final tool result could not be saved.",
      ])
    } finally {
      deps.treeWriter.endTurn = endTurn
      deps.treeWriter.flushSavePoint = flushSavePoint
    }
  })

  it("commits a fork's command goal and its turn context once before its first request and keeps both after reconnect", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-chat-fork-command-"))
    const database = resolveEventStoreDbFile(projectStateDir(tmpDir))
    let store = createSqliteEventStore(database)
    const source = createConversationTreeWriterController({
      ...projectFolders(tmpDir), sessionId: "source", conversationId: "source", store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
    })
    const privateContext = "Private loop instructions for this request only."
    const recordedContext: ConversationMessage = { kind: "user", content: privateContext, origin: "system", framing: "turn-context" }
    const goal = { text: "Start the experiment loop.", invocation: { label: "/experiment start" } }
    const requests: Array<{ messages: StreamOptions["messages"]; durable: StreamOptions["messages"] }> = []
    const firstRequest = Promise.withResolvers<void>()
    const secondRequest = Promise.withResolvers<void>()
    const startupFailure = Promise.withResolvers<void>()
    const createTree = () => createConversationTreeWriterController({
      ...projectFolders(tmpDir), sessionId: "fork", conversationId: "fork", store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
    })
    const reader = createTree()
    const createClient = async () => {
      const adapter: LLMClient = { historyTarget: ownHistoryTarget,
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test",
        contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        toolPresentation: FUNCTION_TOOL_PRESENTATION,
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
        async *streamWithTools(options) {
          const durableReader = createTree()
          try {
            requests.push({
              messages: structuredClone(options.messages),
              durable: await durableReader.captureCommittedForkMessages(),
            })
          } finally {
            await durableReader.dispose()
          }
          if (requests.length === 1) firstRequest.resolve()
          else secondRequest.resolve()
          yield { kind: "text_delta", text: "Charter response.", blockKey: "b0" } as const
          yield { kind: "done", stopReason: "end_turn" } as const
        },
      }
      return chain({ availability: fakeAvailability({}).availability, build: async () => adapter })
    }
    const openSession = () => {
      const treeWriter = createTree()
      const buildContext = treeWriter.buildContext
      treeWriter.buildContext = async (options) => {
        try { return await buildContext(options) }
        catch (error) { startupFailure.resolve(); throw error }
      }
      return createChatSession({ onError() {}, onEnded() {} }, createTestChatSessionDeps({
        sessionId: "fork", conversationId: "fork", ...projectFolders(tmpDir), executionCwd: tmpDir, hasPriorBlocks: true,
        treeWriter, createAgent: (options) => newTestRunner(options, createClient),
      }))
    }
    try {
      await source.commitUserTurn("parent request")
      source.beginTurn()
      await source.recordCanonicalMessage({ kind: "assistant", content: [{ type: "text", text: "parent settled reply" }] })
      await source.endTurn()
      const storage = await ConversationTreeStorage.open({
        sessionId: "source", conversationId: "source", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
      })
      const branch = await storage.captureCommittedActiveBranch()
      storage.dispose()
      await forkConversationTree({ source: branch, sourceSessionId: "source", destinationSessionId: "fork", destinationConversationId: "fork", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const prefix = await reader.captureCommittedForkMessages()
      session = openSession()
      expect(session.requestWithContext(goal, privateContext)).toBe(true)
      await Promise.race([firstRequest.promise, startupFailure.promise])
      expect(requests).toHaveLength(1)
      await session.awaitLogicalTurnDurability()
      expect(requests[0]?.messages.slice(0, 2)).toEqual(prefix)
      // The turn context is a hidden entry of the history, recorded once after the goal (ARCH-CONTEXT-042).
      expect(requests[0]?.durable).toEqual([
        ...prefix,
        { kind: "user", content: goal.text, invocation: goal.invocation, origin: "human" },
        persistentReminder,
        recordedContext,
      ])
      expect(requests[0]?.messages.filter((message) => message.kind === "user" && message.invocation)).toHaveLength(1)
      expect(requests[0]?.messages.at(-1)).toEqual(recordedContext)
      await session.dispose()
      session = null
      await reader.dispose()
      await source.dispose()
      store.close()
      store = createSqliteEventStore(database)

      session = openSession()
      await session.send("continue the loop")
      await secondRequest.promise
      await session.awaitLogicalTurnDurability()
      expect(requests).toHaveLength(2)
      expect(requests[1]?.messages.slice(0, 2)).toEqual(prefix)
      expect(requests[1]?.durable.filter((message) => message.kind === "user" && message.invocation)).toEqual([
        { kind: "user", content: goal.text, invocation: goal.invocation, origin: "human" },
      ])
      expect(requests[1]?.messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]!.messages)
      expect(requests[1]?.messages.filter((message) => JSON.stringify(message).includes(privateContext))).toEqual([recordedContext])
      expect(requests[1]?.durable.filter((message) => JSON.stringify(message).includes(privateContext))).toEqual([recordedContext])
    } finally {
      await session?.dispose()
      session = null
      await reader.dispose()
      await source.dispose()
      store.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("keeps request-owned provider fallback inside one runner", async () => {
    const streamCalls: number[] = []
    const connectionStates: string[] = []
    const noticeTitles: string[] = []
    const noticeSnapshots: string[][] = []
    let notices: readonly SessionNotice[] = []
    let runner: LiveAgent | null = null
    let runnerCount = 0
    let releaseSecondStream = (): void => {}
    const secondStreamRelease = new Promise<void>((resolve) => { releaseSecondStream = resolve })
    const fallbackStreamEntered = Promise.withResolvers<void>()
    const fallbackRendered = Promise.withResolvers<void>()
    const fallbackParked = Promise.withResolvers<void>()
    const eventBus = new EventBus()
    eventBus.subscribeToType("agent.turn.parked", () => { fallbackParked.resolve() })

    const createClient = async () => {
      const adapter: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(_: StreamOptions) {
        const idx = streamCalls.length
        streamCalls.push(idx)
        if (idx === 1) fallbackStreamEntered.resolve()
        if (idx === 0) {
          // The first provider attempt fails inside the admitted request.
          throw normalizeProviderAttemptFailure(new LlmStreamError("idle timeout", "transient"))
        }
        // The fallback attempt completes inside the same runner.
        yield { kind: "text_delta", text: "back online", blockKey: "b0" } as const
        await secondStreamRelease
        yield { kind: "done", stopReason: "end_turn" } as const
      },
      }
      return chain({ availability: fakeAvailability({}).availability, build: async () => adapter })
    }

    const createAgent = (options: AgentOptions): Agent => {
        runnerCount++
        runner = newTestRunner(options, createClient)
        return runner
    }

    const callbacks: ChatCallbacks = {
      onError: () => {},
      onEnded: () => {},
    }

    const blockView = captureBlocks((patch) => {
      if (patch.outputBlocks?.some((block) => block.kind === "text" && block.content.includes("back online"))) {
        fallbackRendered.resolve()
      }
      if (patch.connectionState) connectionStates.push(patch.connectionState)
      if (patch.noticeOperation) {
        // Mirror the store patcher's fold: the adapter forwards operations,
        // the entry owner materializes the notice list.
        notices = applySessionNoticeOperation(notices, patch.noticeOperation.operation, patch.noticeOperation.timestamp)
        const titles = notices.map((notice) => notice.title)
        noticeTitles.push(...titles)
        noticeSnapshots.push(titles)
      }
    })
    session = await createChatSession(callbacks, createTestChatSessionDeps({
      sessionId: "chat-reconnect-test",
      createAgent,
      eventBus,
      updateEntry: blockView.updateEntry,
    }))

    void session.send("kick off")

    await fallbackStreamEntered.promise
    expect(runnerCount).toBe(1)

    await fallbackRendered.promise

    // The first provider attempt failed; the fallback attempt succeeded.
    expect(streamCalls).toEqual([0, 1])

    // Request-owned fallback does not change the session connection state.
    expect(connectionStates).not.toContain("reconnecting")
    expect(noticeSnapshots).toContainEqual([])
    releaseSecondStream()
    await fallbackParked.promise

    // Provider fallback adds no session reconnect notice or transcript row.
    expect(noticeTitles).not.toContain("Connection lost")
    const blocks = blockView.blocks()
    const reconnectMsg = blocks.find(
      (b): b is Extract<AnyBlock, { kind: "system" }> =>
        b.kind === "system" && b.message.includes("Connection lost"),
    )
    expect(reconnectMsg).toBeUndefined()

    void runner
  })

  it("replays the stable user turn without exposing an incomplete stream fragment", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-chat-retry-tree-"))
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const requestMessages: StreamOptions["messages"][] = []
    const treeFailures: unknown[] = []
    const replayStreamEntered = Promise.withResolvers<void>()

    const createClient = async () => {
      const adapter: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(options: StreamOptions) {
        // Snapshot: the loop owns and mutates this array across turns.
        requestMessages.push([...options.messages])
        if (requestMessages.length === 2) replayStreamEntered.resolve()
        if (requestMessages.length === 1) {
          yield { kind: "text_delta", text: "partial", blockKey: "b0" } as const
          yield { kind: "tool_use", toolCall: { id: "tool_a", name: "search", input: { pattern: "alpha" } } } as const
          throw normalizeProviderAttemptFailure(new LlmStreamError("overloaded", "overload"))
        }
        yield { kind: "text_delta", text: "resumed", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
      },
      }
      return chain({ availability: fakeAvailability({}).availability, build: async () => adapter })
    }

    try {
      session = await createChatSession({ onError: () => {}, onEnded: () => {} }, withStoreCells(createTestChatSessionDeps({
        sessionId: "chat-retry-tree-context-test",
        createAgent: (options) => newTestRunner(options, createClient),
        ...projectFolders(tmpDir),
        executionCwd: tmpDir,
        treeWriter: createConversationTreeWriterController({
          conversationId: "conv-chat-retry-tree-context-test",
          sessionId: "chat-retry-tree-context-test",
          ...projectFolders(tmpDir),
          store: asAsyncEventReadSurface(store),
          projectionReader: asAsyncEventReadSurface(store),
          writer: asAsyncEventWriter(store),
        }),
        onTreeFailure: (err) => { treeFailures.push(err) },
      }), store))

      void session.send("start")
      await replayStreamEntered.promise

      expect(treeFailures).toEqual([])
      expect(requestMessages.length).toBeGreaterThanOrEqual(2)
      const retryMessages = requestMessages[1]!
      expect(retryMessages).toEqual([
        expect.objectContaining({ kind: "user", content: "start" }),
        persistentReminder,
        expect.objectContaining({ kind: "assistant" }),
        expect.objectContaining({ kind: "toolResult", toolUseId: "tool_a" }),
      ])
      expect(JSON.stringify(retryMessages)).not.toContain("previous response")
      expect(JSON.stringify(retryMessages)).not.toContain("conversationHistoryGap")
      const partial = retryMessages[2]
      expect(partial?.kind).toBe("assistant")
      if (partial?.kind !== "assistant") throw new Error("expected partial assistant message")
      expect(partial.incomplete).toBe(true)
      expect(Array.isArray(partial.content)).toBe(true)
      if (!Array.isArray(partial.content)) throw new TypeError("expected partial assistant blocks")
      expect(partial.content.map((block) => block.type)).toEqual(["text", "tool_use"])
    } finally {
      await session?.dispose()
      session = null
      store.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("records the stall guidance once after each stalled generation of a request-owned stall", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-chat-stall-recovery-"))
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const requestMessages: StreamOptions["messages"][] = []
    const recoveryStreamEntered = Promise.withResolvers<void>()
    const recoveryRendered = Promise.withResolvers<void>()
    const recoveryDirective = CONTINUATION_MESSAGES.stream_stalled
    const treeWriter = createConversationTreeWriterController({
      conversationId: "conv-chat-stall-recovery-test",
      sessionId: "chat-stall-recovery-test",
      ...projectFolders(tmpDir),
      store: asAsyncEventReadSurface(store),
      projectionReader: asAsyncEventReadSurface(store),
      writer: asAsyncEventWriter(store),
    })
    const connectionStates: string[] = []
    let notices: readonly SessionNotice[] = []
    const blockView = captureBlocks((patch) => {
      if (patch.outputBlocks?.some((block) => block.kind === "text" && block.content.includes("recovered"))) {
        recoveryRendered.resolve()
      }
      if (patch.connectionState) connectionStates.push(patch.connectionState)
      if (patch.noticeOperation) {
        notices = applySessionNoticeOperation(notices, patch.noticeOperation.operation, patch.noticeOperation.timestamp)
      }
    })
    const createClient = async () => {
      const adapter: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "chatgpt",
      modelFamily: "openai",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(options: StreamOptions) {
        requestMessages.push([...options.messages])
        const request = requestMessages.length
        if (request === 4) recoveryStreamEntered.resolve()
        if (request === 1) {
          yield { kind: "text_delta", text: "planning a large batch", blockKey: "b0" } as const
          throw normalizeProviderAttemptFailure(new StreamIdleTimeoutError("OpenAI stream idle timeout", "idle"))
        }
        if (request === 2) {
          yield { kind: "text_delta", text: "still planning a large batch", blockKey: "b0" } as const
          throw normalizeProviderAttemptFailure(new StreamIdleTimeoutError("OpenAI stream idle timeout", "idle"))
        }
        if (request === 3) {
          yield { kind: "tool_use", toolCall: { id: "tool_chunk", name: "search", input: { pattern: "split", path: tmpDir } } } as const
          yield { kind: "done", stopReason: "tool_use" } as const
          return
        }
        yield { kind: "text_delta", text: request === 4 ? "recovered" : "later work", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
      },
      }
      return chain({ availability: fakeAvailability({}).availability, build: async () => adapter })
    }

    try {
      session = await createChatSession({ onError: () => {}, onEnded: () => {} }, withStoreCells(createTestChatSessionDeps({
        sessionId: "chat-stall-recovery-test",
        createAgent: (options) => newTestRunner(options, createClient),
        ...projectFolders(tmpDir),
        executionCwd: tmpDir,
        treeWriter,
        updateEntry: blockView.updateEntry,
      }), store))

      void session.send("start")
      await recoveryStreamEntered.promise
      await recoveryRendered.promise

      expect(requestMessages).toHaveLength(4)
      // Each stalled generation is followed by one recorded notice, and every request extends the one before it.
      const stallNotices = (messages: StreamOptions["messages"] | undefined) => messages?.filter((message) => message.kind === "user" && message.content === recoveryDirective).length
      expect(requestMessages.map(stallNotices)).toEqual([0, 1, 2, 2])
      for (let index = 1; index < requestMessages.length; index += 1) {
        expect(requestMessages[index]?.slice(0, requestMessages[index - 1]!.length)).toEqual(requestMessages[index - 1]!)
      }
      expect(notices).toEqual([])
      expect(connectionStates).not.toContain("reconnecting")
      const durableContext = await treeWriter.buildContext({ allowAssistantTail: true })
      expect(stallNotices(durableContext.messages)).toBe(2)

    } finally {
      await session?.dispose()
      session = null
      store.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it.each(["message", "command"] as const)("requires a person's %s after a terminal stall without carrying recovery context", async (retry) => {
    const optionsSeen: AgentOptions[] = []
    let runnerDetached = false
    let background: BackgroundExecutionOwner | undefined
    const blockView = captureBlocks((patch) => {
      if (patch.runnerState === "absent") runnerDetached = true
    })
    const createAgent = (options: AgentOptions): Agent => {
      const index = optionsSeen.length
      optionsSeen.push(options)
      background = options.runtimeSurfaces?.background
      return {
        done: Promise.resolve(index === 0
          ? { servedRequests: 0, durationMs: 1, terminal: { kind: "stream_stalled", message: "idle timeout", attribution: { kind: "unattributed" } } }
          : { servedRequests: 0, durationMs: 1, terminal: { kind: "completed" } }),
        send() {},
        abort() {},
      }
    }

    const backgroundTurns: string[] = []
    const deps = createTestChatSessionDeps({
      sessionId: "chat-stall-terminal-test",
      createAgent,
      updateEntry: blockView.updateEntry,
    })
    const commitBackgroundNotification = deps.treeWriter.commitBackgroundNotification
    deps.treeWriter.commitBackgroundNotification = async (notification) => {
      backgroundTurns.push(notification.text)
      return commitBackgroundNotification(notification)
    }

    try {
      session = await createChatSession({ onError: () => {}, onEnded: () => {} }, deps)

      void session.send("start")
      const stalledDeadline = Date.now() + 3000
      while (Date.now() < stalledDeadline) {
        const surfaced = blockView.blocks().some(
          (block) => block.kind === "system" && block.message.includes("Model response stalled"),
        )
        if (surfaced && runnerDetached) break
        await Bun.sleep(10)
      }
      expect(blockView.blocks()).toContainEqual(expect.objectContaining({
        kind: "system",
        message: expect.stringContaining("Model response stalled"),
      }))
      expect(runnerDetached).toBe(true)

      if (!background) throw new Error("expected session background owner")
      background.tasks.track({
        done: Promise.resolve({ status: "completed", content: "background result" }),
        meta: { id: "task-after-stall", type: "background_command", description: "Late background work" },
      })
      const backgroundDeadline = Date.now() + 3000
      while (backgroundTurns.length < 1 && Date.now() < backgroundDeadline) await Bun.sleep(10)
      expect(backgroundTurns).toHaveLength(1)
      expect(optionsSeen).toHaveLength(1)

      if (retry === "message") void session.send("retry")
      else expect(session.requestWithContext("Run the campaign.", "backlog")).toBe(true)
      const resumedDeadline = Date.now() + 3000
      while (optionsSeen.length < 2 && Date.now() < resumedDeadline) await Bun.sleep(10)
      expect(optionsSeen).toHaveLength(2)
      // The command's own context, and none of the stall's.
      expect(optionsSeen[1]?.requestContext).toBe(retry === "message" ? undefined : "backlog")
    } finally {
      await session?.dispose()
      session = null
    }
  })

  it("keeps the reason a turn failed in the conversation, after what the turn wrote, under the id and level of its live row, and out of the next request", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-chat-failure-"))
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const handle = { conversationId: "conv-chat-failure", sessionId: "chat-failure", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) }
    const contexts: string[] = []
    const view = captureBlocks()
    try {
      session = createChatSession({ onError() {}, onEnded() {} }, withStoreCells(createTestChatSessionDeps({
        sessionId: handle.sessionId,
        createAgent: (options): Agent => {
          contexts.push(JSON.stringify(options.conversation))
          const done = Promise.withResolvers<AgentRunResult>()
          const send = () => {
            if (contexts.length > 1) { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "completed" } }); return }
            if (options.conversation.kind === "durable-tree") options.conversation.append({ kind: "assistant", content: "partial answer" })
            // A run that throws reaches no save point before the failure's row.
            done.reject(new Error("the disk is full"))
          }
          return { send, abort() {}, done: done.promise }
        },
        ...projectFolders(tmpDir),
        executionCwd: tmpDir,
        treeWriter: createConversationTreeWriterController({ ...handle, ...projectFolders(tmpDir), projectionReader: handle.store }),
        updateEntry: view.updateEntry,
      }), store))
      await session.send("start")
      await session.awaitTurnSettlement()
      const live = view.blocks().filter((block) => block.kind === "system")
      expect(live).toMatchObject([{ level: "error", message: expect.stringContaining("the disk is full") }])

      using reopened = { tree: (await tryOpenConversationTree(handle))!, [Symbol.dispose]() { this.tree.dispose() } }
      const rows = branchBlocks(await reopened.tree.getBranch(), { executionCwd: tmpDir })
      expect(rows.map((block) => block.kind)).toEqual(["userMessage", "text", "system"])
      expect(rows.at(-1)).toEqual({ ...live[0]!, timestamp: expect.any(Number) })

      await session.send("again")
      await session.awaitTurnSettlement()
      expect(contexts).toHaveLength(2)
      expect(contexts[1]).toContain("start")
      expect(contexts[1]).not.toContain("the disk is full")
    } finally {
      await session?.dispose()
      session = null
      store.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("does not trigger reconnect when a clean runner exit follows a user interrupt + queued send", async () => {
    const callbacks: ChatCallbacks = {
      onError: () => {},
      onEnded: () => {},
    }
    const connectionStates: string[] = []
    const runners: Array<Agent & {
      options: AgentOptions
      resolve: (result: AgentRunResult) => void
      sends: string[]
      interruptCalls: number
    }> = []

    const createAgent = (options: AgentOptions): Agent => {
      const { promise, resolve } = Promise.withResolvers<AgentRunResult>()
      const sends: string[] = []
      const runner = {
        options,
        resolve,
        sends,
        interruptCalls: 0,
        done: promise,
        // The loop reads its queue as it starts.
        send(text: string) { sends.push(text); options.lifecycle.inputSource?.drainPending() },
        interruptGeneration() { this.interruptCalls++; return true },
        abort() { resolve({ servedRequests: 0, durationMs: 1, providerSessionKey: "agent-test", terminal: { kind: "aborted" } }) },
      }
      runners.push(runner)
      return runner
    }

    const blockView = captureBlocks((patch) => {
      if (patch.connectionState) connectionStates.push(patch.connectionState)
    })
    session = await createChatSession(callbacks, createTestChatSessionDeps({
      sessionId: "chat-interrupt-queued-send-test",
      createAgent,
      initialProviderConversationId: "agent-test",
      updateEntry: blockView.updateEntry,
    }))

    void session.send("hello")
    const spawnDeadline = Date.now() + 200
    while (runners.length < 1 && Date.now() < spawnDeadline) {
      await Bun.sleep(5)
    }
    expect(runners).toHaveLength(1)

    // User interrupts mid-turn, then types a new message before the runner has wound down.
    expect(session.interrupt()).toBe(true)
    expect(runners[0]!.interruptCalls).toBe(1)
    void session.send("no thats terrible.")

    // Runner finishes cleanly with a typed completed terminal — under the old
    // contract this exit was synthesized into transient_disconnect, triggering
    // a spurious reconnect; the typed terminal makes it a finished turn.
    runners[0]!.resolve({ servedRequests: 0, durationMs: 1, providerSessionKey: "agent-test", terminal: { kind: "completed" } })
    await Bun.sleep(20)

    expect(connectionStates).not.toContain("reconnecting")
    // The queued send parked in the mailbox after the loop stopped draining;
    // the teardown respawn consumes it with a fresh runner (no reconnect
    // machinery involved) instead of stranding it.
    expect(runners).toHaveLength(2)
    const reconnectMsg = blockView.blocks().find(
      (b): b is Extract<AnyBlock, { kind: "system" }> =>
        b.kind === "system" && b.message.includes("Connection lost"),
    )
    expect(reconnectMsg).toBeUndefined()
  })
})
