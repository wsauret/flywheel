import { afterEach, describe, expect, it } from "bun:test"

import { EventBus } from "../../../../src/infra/substrate/events/event-bus"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import type { StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { BackgroundExecutionOwner } from "../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types"
import type { SessionEntry } from "../../../../src/orchestration/session-store/types"
import { createChatSession } from "../../../../src/orchestration/chat/session"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { CONTINUATION_MESSAGES, interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/command-handover"
import { createConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications"
import { newTestRunner } from "../../../helpers/agent-runner.js"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { SAVED_WORK_IN_FLIGHT_KIND, writeSavedWork } from "../../../../src/orchestration/session/control/saved-work"
import { fakeContainer, handedOverRow, handoverAuthority, savedScriptRow } from "../agent-runtime/_command-handover-fixtures"
import { asModelClient } from "../agent-runtime/_model-client"
import { appendTurnEnd, createStoredChatSession, createTestChatSessionDeps } from "./_chat-session-agent-runtime-fixtures"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

describe("a chat host built with a command handover", () => {
  let session: ChatRunner | null = null

  let database: ReturnType<typeof createSqliteEventStore>
  function openStore(dir: string) {
    database = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)))
    return database
  }

  afterEach(async () => {
    try {
      await session?.dispose()
    } finally {
      session = null
      database.close()
    }
  })

  it("adopts the command handed to its conversation before its first request, and publishes that command's completion once", async () => {
    const dir = temporary("chat-command-handover-")
    const store = openStore(dir)
    const sessionId = "chat-handover"
    const conversationId = `conversation-${sessionId}`
    const events: string[] = []
    const container = fakeContainer(events)
    const row = handedOverRow(dir, { sessionId, conversationId }, { summary: "Serve the site" })
    await Bun.write(row.logPath, "compiled 12 modules\nfixture-command-finished\n")
    store.putInFlight(sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, row)
    const authority = handoverAuthority({
      reader: store,
      writer: asAsyncEventWriter(store),
      adopt: () => { events.push("adopt"); return { kind: "adopted", owned: container.owned } },
    })
    const calls: ConversationMessage[][] = []
    const runningAtRequest: string[][] = []
    let background: BackgroundExecutionOwner | undefined
    const parks: PromiseWithResolvers<void>[] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const awaitedWork: SessionEntry["awaitedWork"][] = []
    const eventBus = new EventBus()
    eventBus.subscribeToType("agent.turn.parked", () => { parks[calls.length - 1]?.resolve() })
    const createClient = async () => asModelClient({
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(options: StreamOptions) {
        calls.push([...options.messages])
        events.push(`request ${calls.length}`)
        runningAtRequest.push(background?.tasks.activeBackgroundCommands().map((command) => command.id) ?? [])
        yield { kind: "text_delta", text: "answer", blockKey: "b0" } as const
        if ((background?.tasks.awaitedTaskCount() ?? 0) > 0) {
          expect(options.tools.some((tool) => tool.name === "process")).toBe(true)
          yield { kind: "tool_use", toolCall: { id: `wait-${calls.length}`, name: "process", input: { action: "wait", soft_timeout: 7200 } } } as const
          yield { kind: "done", stopReason: "tool_use" } as const
        } else {
          yield { kind: "done", stopReason: "end_turn" } as const
        }
      },
    })
    const deps = createTestChatSessionDeps({
      sessionId,
      conversationId,
      eventBus,
      commandHandover: authority,
      updateEntry: (patch) => { if (patch.awaitedWork) awaitedWork.push(patch.awaitedWork) },
      createAgent: (options) => {
        background = options.runtimeSurfaces?.background
        return newTestRunner(options, createClient)
      },
    })

    session = createChatSession({ onError: () => {}, onEnded: () => {} }, deps)
    expect(await session.send("keep the dev server running")).toBe("accepted")
    await parks[0]?.promise

    // The command was this chat's before its first request, which parked on it.
    expect(events).toEqual(["adopt", "request 1"])
    expect(runningAtRequest[0]).toEqual([row.processId])
    expect(awaitedWork).toEqual([[{ kind: "command", name: "Serve the site" }]])
    expect(store.readInFlight(sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND)).toEqual([])

    container.end(0)
    await parks[1]?.promise

    expect(awaitedWork.at(-1)).toEqual([])
    expect(calls).toHaveLength(2)
    const delivered = JSON.stringify(calls[1]).split("fixture-command-finished").length - 1
    expect(delivered).toBe(1)
    expect(calls[1]).toContainEqual(expect.objectContaining({
      kind: "user", origin: "system", content: expect.stringContaining("<background_command_notification>"),
    }))
    expect(JSON.stringify(calls[1])).toContain("exited with code 0")
  })

  it.each([
    { start: "a turn that assembles its tools", createAgent: undefined, reason: "the tool that started it is not available to this agent now" },
    { start: "a turn that fails", createAgent: () => { throw new Error("no model can serve the chat") }, reason: "its session could not prepare its tools" },
  ])("settles the attempt to continue its saved script with $start, which makes no request, and ends the script when it cannot continue", async ({ createAgent, reason }) => {
    const dir = temporary("chat-saved-script-")
    const store = openStore(dir)
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const owner = { sessionId: "chat-saved", conversationId: "conversation-chat-saved" }
    await writeSavedWork(writer, savedScriptRow(owner, { payload: { sha256: "0", bytes: 1 } }))
    const { chat, calls } = await createStoredChatSession({
      ...owner, projectRoot: dir, reader, writer,
      seed: async (tree) => {
        await tree.appendMessage({ kind: "user", content: "run it", origin: "human" })
        // The chat waits for its script, as each chat does that has no more to do meanwhile.
        await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "wait", name: "process", input: { action: "wait", soft_timeout: 3600 } }] })
        await tree.appendMessage({ kind: "toolResult", toolUseId: "wait", content: [{ type: "text", text: "Wait acknowledged." }], isError: false })
        await appendTurnEnd(tree, interruptedTurnEnd("exit"))
      },
      overrides: { commandHandover: handoverAuthority({ reader: store, writer, projectRoot: dir }), ...(createAgent ? { createAgent } : {}) },
    })
    session = chat
    await chat.continueSavedWork()
    while (store.readInFlight(owner.sessionId, SAVED_WORK_IN_FLIGHT_KIND).length > 0) await Bun.sleep(1)
    const told = () => JSON.stringify([
      store.read({ aggregateId: `conversation:${owner.conversationId}`, types: ["chat.entries.appended"] }),
      store.readInFlight(owner.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND),
    ])
    expect(told()).toContain(`could not continue after the restart because ${reason}.`)
    // Only the report, which is a notice as any other, can lead to a request.
    for (const messages of calls) expect(JSON.stringify(messages)).toContain(reason)
  })

  it("makes its first request while it still looks for scripts that a crash ended", async () => {
    const store = openStore(temporary("chat-lost-scripts-"))
    const looks = Promise.withResolvers<void>()
    const found = Promise.withResolvers<void>()
    const parked = Promise.withResolvers<void>()
    const eventBus = new EventBus()
    eventBus.subscribeToType("agent.turn.parked", () => { parked.resolve() })
    const reader = asAsyncEventReadSurface(store)
    const createClient = async () => asModelClient({
      accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools() {
        yield { kind: "text_delta", text: "answer", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
      },
    })
    const base = createTestChatSessionDeps({ sessionId: "chat-lost", eventBus, createAgent: (options) => newTestRunner(options, createClient) })
    session = createChatSession({ onError: () => {}, onEnded: () => {} }, { ...base, infra: { ...base.infra, projectionReader: {
      ...reader,
      readPage: async (query, ...rest) => {
        if (query.types?.includes("tool.background_command.recorded")) { looks.resolve(); await found.promise }
        return reader.readPage(query, ...rest)
      },
    } } })
    try {
      expect(await session.send("go on")).toBe("accepted")
      await looks.promise
      await parked.promise
    } finally { found.resolve() }
  })

  // A command's completion is keyed, so a second delivery of one the
  // conversation committed, from a stray hold or a repeat, adds nothing.
  it("commits a command's completion once: a repeat of one its conversation committed retires its hold and starts no turn", async () => {
    const dir = temporary("chat-command-repeat-")
    const store = openStore(dir)
    const writer = asAsyncEventWriter(store)
    const sessionId = "chat-repeat"
    const conversationId = `conversation-${sessionId}`
    let requests = 0
    const parked = Promise.withResolvers<void>()
    const eventBus = new EventBus()
    eventBus.subscribeToType("agent.turn.parked", () => { parked.resolve() })
    const createClient = async () => asModelClient({
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools() {
        requests += 1
        yield { kind: "text_delta", text: "The build finished.", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
      },
    })
    const base = createTestChatSessionDeps({ sessionId, createAgent: (options) => newTestRunner(options, createClient) })
    session = createChatSession({ onError: () => {}, onEnded: () => {} }, {
      ...base,
      conversationId,
      eventBus,
      infra: { ...base.infra, eventStore: asAsyncEventReadSurface(store) },
      treeWriter: createConversationTreeWriterController({ conversationId, sessionId, ...projectFolders(dir), store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer }),
    })
    const completion = { key: "command:bash-bg-1", text: "<background_command_notification>exited with code 0</background_command_notification>" }

    expect(await session.deliverBackgroundNotification(completion)).toBe(true)
    await parked.promise
    expect(requests).toBe(1)

    // A stray hold of the same completion, as a second publisher would leave.
    store.putInFlight(sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, completion.key, { conversationId, text: completion.text })
    expect(await session.deliverBackgroundNotification(completion)).toBe(true)
    await Bun.sleep(20)

    expect(requests).toBe(1)
    expect(store.readInFlight(sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    expect(store.read({ aggregateId: `conversation:${conversationId}`, types: ["chat.entries.appended"] })
      .flatMap((fact) => (Array.isArray(fact.payload.entries) ? fact.payload.entries : []))
      .filter((entry) => typeof entry === "object" && entry !== null && "id" in entry && entry.id === completion.key)).toHaveLength(1)
  })

  // A successor adopts the command before it resumes the cut turn. A Resume
  // or a second publisher can arrive while the completion is still committing.
  it.each(["Resume", "repeat delivery"] as const)("continues once when %s arrives during a command completion commit", async (arrival) => {
    const dir = temporary("chat-command-resume-")
    const store = openStore(dir)
    const writer = asAsyncEventWriter(store)
    const sessionId = "chat-resume"
    const conversationId = `conversation-${sessionId}`
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer })
    await tree.appendMessage({ kind: "user", content: "keep the dev server running", origin: "human" })
    const cut = interruptedTurnEnd("exit")
    await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(cut.pausedBy, false), origin: "system" }, turnEndEntryId(cut, crypto.randomUUID()))
    tree.dispose()
    const parked = Promise.withResolvers<void>()
    const eventBus = new EventBus()
    eventBus.subscribeToType("agent.turn.parked", () => { parked.resolve() })
    const calls: ConversationMessage[][] = []
    const createClient = async () => asModelClient({
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(options: StreamOptions) {
        calls.push([...options.messages])
        yield { kind: "text_delta", text: "The server is up.", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
      },
    })
    const treeWriter = createConversationTreeWriterController({ conversationId, sessionId, ...projectFolders(dir), store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer })
    const committing = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const base = createTestChatSessionDeps({ sessionId, createAgent: (options) => newTestRunner(options, createClient) })
    session = createChatSession({ onError: () => {}, onEnded: () => {} }, {
      ...base,
      eventBus,
      conversationId,
      infra: { ...base.infra, eventStore: asAsyncEventReadSurface(store) },
      treeWriter: {
        ...treeWriter,
        async commitBackgroundNotification(notification) {
          committing.resolve()
          await commit.promise
          return await treeWriter.commitBackgroundNotification(notification)
        },
      },
    })
    const completion = { key: "command:bash-bg-1", text: "<background_command_notification>fixture-command-finished, exited with code 0</background_command_notification>" }

    const first = session.deliverBackgroundNotification(completion)
    await committing.promise
    try {
      if (arrival === "Resume") expect(session.resume({ announce: false })).toBe(true)
      const second = arrival === "repeat delivery" ? session.deliverBackgroundNotification(completion) : undefined
      commit.resolve()
      expect(await first).toBe(true)
      if (second) {
        expect(await second).toBe(true)
        expect(session.resume({ announce: false })).toBe(true)
      }
      await parked.promise
      expect(calls).toHaveLength(1)
      expect(JSON.stringify(calls[0]).split("fixture-command-finished").length - 1).toBe(1)
      expect(JSON.stringify(calls[0])).toContain(CONTINUATION_MESSAGES.resumed)
      expect(store.read({ aggregateId: `conversation:${conversationId}`, types: ["chat.entries.appended"] })
        .flatMap((fact) => (Array.isArray(fact.payload.entries) ? fact.payload.entries : []))
        .filter((entry) => JSON.stringify(entry).includes("fixture-command-finished"))).toHaveLength(1)
    } finally {
      commit.resolve()
    }
  })
})
