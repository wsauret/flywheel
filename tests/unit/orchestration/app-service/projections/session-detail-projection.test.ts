import { describe, expect, mock, test } from "bun:test"
import { Schema } from "effect"
import { join } from "node:path"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"
import { FIXTURE_EXECUTION_CWD, temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type LocalSqliteEventStore, type EventStoreReadSurface, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionDetailReader } from "../../../../../src/orchestration/app-service/projections/session-detail-projection.js"
import { createProjectControlClient } from "../../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { fixture } from "../_project-control-client-fixture.js"
import { projectSessionCatalogRow } from "../../../../../src/orchestration/session/control/session-catalog-row.js"
import { durableRow } from "../_frontend-projection-fixtures.js"
import { buildDurableSubagentCreated, buildSubagentPaused } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { createConversationTree, tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId, type TurnInterruption, CONTINUATION_MESSAGES } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { dropCapacityWait, putCapacityWait } from "../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import type { ChatSessionEntry } from "../../../../helpers/session-entries.js"
import type { SessionSummaryIndex } from "../../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import type { SessionManager } from "../../../../../src/orchestration/session/manager.js"
import { isInterruptible, offeredSessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import { formatMoment } from "../../../../../src/protocol/client/format.js"
import { SessionCatalogRowSchema } from "../../../../../src/protocol/session/session-catalog-protocol-schemas.js"
import type { RuntimeSessionDetailResult } from "../../../../../src/protocol/session/session-detail-protocol-types.js"
import { createOutputSession } from "../../../../../src/orchestration/session-store/output-session.js"
import { branchBlocks } from "../../../../helpers/branch-blocks.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../../session/_session-manager-fixtures.js"
import { testSessionDetailProjection } from "../../../../helpers/session-detail-projection.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()

function createSessionDetailProjection(deps: Omit<Parameters<typeof testSessionDetailProjection>[0], "reader" | "projectionReader"> & {
  reader: EventStoreReadSurface
  projectionReader?: Parameters<typeof testSessionDetailProjection>[0]["projectionReader"]
}) {
  const reader = asAsyncEventReadSurface(deps.reader)
  return testSessionDetailProjection({ ...deps, reader, projectionReader: deps.projectionReader ?? reader })
}

function entry(activeForegroundBashToolCallIds: readonly string[]): ChatSessionEntry {
  return {
    kind: "chat", runner: null, conversationId: "conv-1", description: "Chat", entryEpoch: 1,
    outputBlocks: () => [],
    outputSequenceStart: 0,
    visibleMessageCountPrefix: 0,
    visibleMessageCountSuffix: 0,
    streamingToolText: {},
    tokens: 0, cost: 0,
    billedCost: 0,
    priceUnavailable: false,
    contextPercent: 0,
    streamingOutputChars: 0,
    contextPromptTokens: 0,
    startedAt: 100,
    streamPhase: null,
    runnerState: "idle",
    activityStartedAt: 100,
    streamingStartedAt: null,
    accumulatedActiveMs: 0,
    connectionState: "connected",
    notices: [],
    compactionStartedAt: null,
    activeSubagents: new Set(),
    waitingOnBackgroundWork: false,
    activeBackgroundCommands: [],
    awaitedWork: [],
    activeForegroundBashToolCallIds,
  }
}

function metadata(lifecycleState: "active" | "inactive") {
  return {
    label: "Chat",
    lastUpdated: "2026-01-01T00:00:00.000Z",
    lifecycleState,
    executionCwd: FIXTURE_EXECUTION_CWD,
    name: "Chat",
    kind: "chat" as const,
    command: "chat" as const,
    conversationId: "conv-1",
  }
}

function subagentMetadata(lifecycleState: "active" | "inactive") {
  return {
    label: "Child",
    lastUpdated: "2026-01-01T00:00:00.000Z",
    lifecycleState,
    executionCwd: FIXTURE_EXECUTION_CWD,
    name: "Child",
    kind: "subagent" as const,
    command: "subagent" as const,
    conversationId: "child-conv",
    launchedFrom: { parentSessionId: "parent", conversationId: "parent-conv", toolUseId: "toolu_child" },
  }
}

/** The account history's detail of one chat whose totals the summary
 *  index states. */
function backgroundDetail(lifecycleState: "active" | "inactive", readImmediate: SessionSummaryIndex["readImmediate"]) {
  const reader = asAsyncEventReadSurface(inMemoryEventReader([]))
  return {
    sessionDetail: createSessionDetailReader({
      projectRoot: FIXTURE_EXECUTION_CWD,
      manager: { read: async () => metadata(lifecycleState) },
      reader,
      projectionReader: reader,
      source: { kind: "background", summaryIndex: { readImmediate } },
    }),
    dispose: async () => {},
  }
}

describe("history query status projection", () => {
  test("ordinary member output keeps its live tail after durable history without another member's output", async () => {
    const directories = temporaryDirectories()
    const projectRoot = directories("fw-roster-tail-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
    const flow = await publishTestWorkflow(manager)
    const memberId = await startTestWorkflowMember(manager, store, flow)
    const member = await manager.read(memberId)
    if (member?.kind !== "workflow-agent") throw new Error("Missing member")
    const tree = await tryOpenConversationTree({ conversationId: member.conversationId, sessionId: memberId, store: reader, writer })
    if (!tree) throw new Error("Missing member conversation")
    await tree.appendMessage({ kind: "user", content: "Seed prompt.", origin: "system" })
    await tree.appendMessage({ kind: "user", content: interruptedTurnMessage("person", true), origin: "system" }, turnEndEntryId(interruptedTurnEnd("person"), "cut"))
    await tree.appendMessage({ kind: "user", content: CONTINUATION_MESSAGES.resumed, origin: "system" })
    await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: "Durable answer." }] })
    const live = createOutputSession({ updateEntry: () => {}, sessionId: memberId, executionCwd: projectRoot, prior: { blocks: branchBlocks(await tree.getBranch(), { executionCwd: projectRoot }), sequenceStart: 0 } })
    tree.dispose()
    live.pushSystemMessage("Background work still runs.", 2)
    live.pushUserMessage("Wrap up.", 3, { queued: true })
    live.flush()
    let attached = true
    const history = createSessionDetailProjection({
      projectRoot, reader: store,
      sessionStore: { get: (id) => attached && id === memberId ? { ...entry([]), kind: "workflow-agent", workflowId: flow, operations: null, conversationId: member.conversationId, outputBlocks: live.getBlocks } : undefined },
      manager,
    })
    try {
      const request = { anchor: { kind: "tail" }, maxBlocks: 10, maxBytes: 10_000 } as const
      const range = await history.outputRange(memberId, request)
      expect(range.kind).toBe("ok")
      if (range.kind !== "ok") throw new Error("Expected output range")
      expect(range.blocks.map((block) => block.kind)).toEqual(["system", "system", "text", "system", "userMessage"])
      expect(range.blocks.filter((block) => block.kind === "system").map(({ message }) => message)).toEqual(["Interrupted", "Resumed", "Background work still runs."])
      expect(range.blocks[3]).toMatchObject({ message: "Background work still runs." })
      attached = false
      const durable = await history.outputRange(memberId, request)
      if (durable.kind !== "ok") throw new Error("Expected output range")
      expect(durable.blocks.map((block) => block.kind)).toEqual(["system", "system", "text"])
    } finally {
      await history.dispose()
      live.dispose()
      store.close()
    }
  })
  test.each([
    { mode: "indexed", live: false, source: "index", loading: false },
    { mode: "durable summary", live: false, source: "summaries", loading: false },
    { mode: "live summary", live: true, source: "summaries", loading: false },
    { mode: "loading summary", live: true, source: "summaries", loading: true },
  ] as const)("detail budget carries the speed its summary states, and the account facade passes it on without a history read ($mode)", async ({ live, source, loading }) => {
    const totals = { totalCost: 1, totalBilledCost: 0.5, priceUnavailable: false, totalTokens: 42, contextPercent: 20, contextPromptTokens: 200 }
    const row = {
      id: "chat-1", kind: "chat" as const, title: "Chat", lifecycleState: "inactive" as const,
      notices: [], inputMode: { kind: "chat" as const }, lastUpdated: "2026-01-01T00:00:00.000Z",
      executionCwd: FIXTURE_EXECUTION_CWD, totalsLoading: false as const, ...totals, durationMs: 100,
    }
    const history = source === "index" ? backgroundDetail("inactive", async (sessionIds) => ({
      status: "ready", throughPosition: 1,
      summaries: new Map(sessionIds.map((sessionId) => [sessionId, {
        budget: { ...totals, outputTokens: 10 }, duration: { accumulatedActiveMs: 100 }, diffStats: null,
        averageGenerationTokensPerSecond: 18.2, errors: {},
      }])),
    })) : createSessionDetailProjection({
      projectRoot: FIXTURE_EXECUTION_CWD, manager: { read: async () => metadata("inactive") },
      sessionStore: { get: () => live ? entry([]) : undefined },
      reader: inMemoryEventReader([]),
      summaries: {
        admit: async () => {},
        view: () => loading ? { totalsLoading: true as const } : { totalsLoading: false as const, row, averageGenerationTokensPerSecond: 18.2 },
        subscribe: () => () => {}, settled: async () => {}, dispose() {},
      },
    })
    const f = fixture()
    f.metadata.set("chat-1", durableRow("chat-1", { lifecycleState: "inactive" }))
    let historyReads = 0
    const options = { ...f.options, state: {
      ...f.options.state,
      async readPage(...args: Parameters<typeof f.options.state.readPage>) {
        historyReads++
        return f.options.state.readPage(...args)
      },
    }, history: {
      ...f.options.history,
      sessionDetail: ({ sessionId }: { sessionId: string }) => history.sessionDetail(sessionId),
      // The account answers a budget batch from the background summary that states the same totals.
      sessionSummaryImmediate: async () => ({ rows: [loading ? projectSessionCatalogRow(durableRow("chat-1")) : row], errors: [], totalsLoading: loading, generationSpeeds: { "chat-1": 18.2 } }),
    } }
    const client = createProjectControlClient(options)
    try {
      const budget = (await client.query({ type: "sessionDetail", sessionId: "chat-1" })).view?.budget
      if (loading) expect(budget).toEqual({ totalsLoading: true })
      else expect(budget).toEqual({ totalsLoading: false, tokens: 42, cost: 1, billedCost: 0.5, priceUnavailable: false, contextPercent: 20, contextPromptTokens: 200, averageGenerationTokensPerSecond: 18.2 })
      expect((await client.query({ type: "budgetSnapshot", sessionIds: ["chat-1"] })).views[0]?.view).toEqual(budget)
      expect(historyReads).toBe(0)
    } finally {
      await client.close()
      await history.dispose()
    }
  })

  test("one transcript read reads session metadata once", async () => {
    let reads = 0
    const history = createSessionDetailProjection({
      projectRoot: FIXTURE_EXECUTION_CWD,
      sessionStore: { get: () => entry([]) },
      manager: { read: async () => { reads += 1; return metadata("active") } },
      reader: inMemoryEventReader([]),
    })
    const range = { anchor: { kind: "tail" }, maxBlocks: 10, maxBytes: 10_000 } as const
    const counted = async (read: () => Promise<object>): Promise<number> => {
      reads = 0
      await read().catch(() => {})
      return reads
    }
    expect(await counted(() => history.outputWindow("s1", range))).toBe(1)
    expect(await counted(() => history.outputRange("s1", range))).toBe(1)
    expect(await counted(() => history.outputGroupChildren("s1", { groupBlockIds: [], maxBytes: 10_000 }))).toBe(1)
    expect(await counted(() => history.outputBlockBody("s1", { blockId: "missing" }))).toBe(1)
    await history.dispose()
  })

  test("a row's directory is the one in effect when it was written, read without the live display tail", async () => {
    const projectRoot = temporaryDirectory("fw-row-directory-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    const session = { ...metadata("active"), executionCwd: projectRoot }
    const worktree = join(projectRoot, "worktree")
    const tree = await createConversationTree({ conversationId: session.conversationId, sessionId: "s1", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    let tailReads = 0
    const history = createSessionDetailProjection({
      projectRoot, reader: store,
      sessionStore: { get: () => ({ ...entry([]), outputBlocks: () => { tailReads += 1; return [] } }) },
      manager: { read: async () => session },
    })
    try {
      const say = async (content: string) => `text:${await tree.appendMessage({ kind: "assistant", content })}`
      await tree.appendMessage({ kind: "user", origin: "human", content: "Start" })
      const before = await say("Before")
      await tree.appendMessage({ kind: "user", origin: "human", content: "Move" })
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "move", name: "change_directory", input: { path: worktree } }] })
      await tree.appendMessage({ kind: "toolResult", toolUseId: "move", content: [{ type: "text", text: "moved" }], executionDirectory: worktree })
      const after = await say("After")
      expect(await history.directoryOf("s1", before)).toBe(projectRoot)
      expect(await history.directoryOf("s1", after)).toBe(worktree)
      // A row that still streams is in no history yet, and it is written in the current directory.
      expect(await history.directoryOf("s1", "text:streaming")).toBe(worktree)
      expect(tailReads).toBe(0)
    } finally {
      await history.dispose()
      tree.dispose()
      store.close()
    }
  })

  test("a chat without a short title exposes foreground Bash IDs only while active and live", async () => {
    let liveEntry: ChatSessionEntry | undefined = entry(["toolu_1", "toolu_2"])
    let lifecycleState: ReturnType<typeof metadata>["lifecycleState"] = "active"
    const row = {
      id: "chat-1", kind: "chat" as const, title: "Chat", notices: [], inputMode: { kind: "chat" as const },
      lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: FIXTURE_EXECUTION_CWD, totalsLoading: false as const,
      totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalTokens: 0, contextPercent: 0, contextPromptTokens: 0, durationMs: 0,
    }
    const history = createSessionDetailProjection({
      projectRoot: FIXTURE_EXECUTION_CWD,
      sessionStore: { get: () => liveEntry },
      manager: { read: async () => metadata(lifecycleState) },
      reader: inMemoryEventReader([]),
      summaries: { admit: async () => {}, view: () => ({ totalsLoading: false, row: { ...row, lifecycleState } }), subscribe: () => () => {}, settled: async () => {}, dispose() {} },
    })

    const result = await history.sessionDetail("chat-1")

    if (result.view?.kind !== "chat") throw new Error("expected a live chat view")
    expect(result.view.status.activeForegroundBashToolCallIds).toEqual(["toolu_1", "toolu_2"])
    expect(result.view.status.settledOutputPosition).toBeNull()
    expect(result.view.budget).toMatchObject({ priceUnavailable: false })
    expect(result.view.row).not.toHaveProperty("shortTitle")
    expect(Schema.decodeUnknownSync(SessionCatalogRowSchema)(result.view.row)).toEqual(result.view.row)
    const expected = {
      status: { activeForegroundBashToolCallIds: [], settledOutputPosition: null },
      budget: { priceUnavailable: false },
    }
    lifecycleState = "inactive"
    expect((await history.sessionDetail("chat-1")).view).toMatchObject(expected)
    liveEntry = undefined
    expect((await history.sessionDetail("chat-1")).view).toMatchObject(expected)
    await history.dispose()
  })


  test("subagent detail keeps durable identity and controls with or without a live entry", async () => {
    let session = subagentMetadata("inactive")
    const live = mock((): ReturnType<typeof entry> | undefined => undefined)
    const read = mock(async () => session)
    const history = createSessionDetailProjection({
      projectRoot: FIXTURE_EXECUTION_CWD,
      sessionStore: { get: () => {
        const current = live()
        return current ? { ...current, kind: "subagent", conversationId: "child-conv" } : undefined
      } },
      manager: { read },
      reader: inMemoryEventReader([]),
    })

    await expect(history.sessionDetail("child-1")).resolves.toMatchObject({
      view: {
        kind: "subagent",
        conversationId: "child-conv",
        row: {
          kind: "subagent",
          parentSessionId: "parent",
          inputMode: { kind: "message" },
          admittedActions: ["session.delete"],
        },
      },
    })
    expect(read).toHaveBeenCalledTimes(1)
    session = { ...session, label: "Renamed child" }
    await expect(history.sessionDetail("child-1")).resolves.toMatchObject({
      view: { row: { title: "Renamed child" } },
    })
    expect(read).toHaveBeenCalledTimes(2)
    live.mockReturnValue(entry([]))
    await expect(history.sessionDetail("child-1")).resolves.toMatchObject({
      view: { row: { title: "Renamed child", lastUpdated: session.lastUpdated } },
    })
    await history.dispose()
  })

  test("durable detail distinguishes loading totals from a settled budget-scope error", async () => {
    const loading = backgroundDetail("inactive", async () => ({ status: "loading", throughPosition: 0, summaries: new Map() }))
    const pending = await loading.sessionDetail("chat-1")
    expect(pending).toMatchObject({
      view: {
        budget: { totalsLoading: true },
        row: { id: "chat-1" },
      },
    })
    expect(pending.view?.row.totalCost).toBeUndefined()

    const lastKnown = { totalCost: 1, totalBilledCost: 0.5, priceUnavailable: false, totalTokens: 42, contextPercent: 20, contextPromptTokens: 200 }
    const rebuilding = backgroundDetail("inactive", async () => ({ status: "loading", throughPosition: 0, summaries: new Map([["chat-1", { updating: true as const, budget: lastKnown, duration: { accumulatedActiveMs: 7 }, errors: {} }]]) }))
    expect(await rebuilding.sessionDetail("chat-1")).toMatchObject({
      view: {
        budget: { totalsLoading: false, totalsUpdating: true, cost: 1, tokens: 42 },
        row: { totalsLoading: false, totalsUpdating: true, ...lastKnown, durationMs: 7 },
      },
    })

    const failedBudget = backgroundDetail("inactive", async (sessionIds) => ({
      status: "ready",
      throughPosition: 4,
      summaries: new Map(sessionIds.map((sessionId) => [sessionId, {
        duration: { accumulatedActiveMs: 9 },
        diffStats: { added: 2, modified: 1, removed: 0 },
        errors: { budget: "damaged usage" },
      }])),
    }))
    const failed = await failedBudget.sessionDetail("chat-1")
    expect(failed).toMatchObject({
      view: {
        budget: null,
        row: { totalsLoading: true },
        status: { accumulatedActiveMs: 9 },
      },
    })
    expect(failed.view?.row.durationMs).toBeUndefined()
    expect(failed.view?.row.diffStats).toBeUndefined()
    await loading.dispose()
    await failedBudget.dispose()
  })
})

describe("detail of a session after an interruption", () => {
  function detail(by: TurnInterruption, lifecycle: "active" | "inactive", liveEntry?: ChatSessionEntry) {
    const timestamp = "2026-09-25T00:00:00.000Z"
    const facts: StoredFact[] = [{
      ...buildSessionMetadataAppend("chat-1", buildSessionCreatedFact(metadata(lifecycle))),
      id: "created", position: 1, seq: 0,
    }, {
      id: "c-1", position: 2, seq: 0, aggregateId: "conversation:conv-1", sessionId: "chat-1", timestamp: 2, actor: "flywheel",
      type: "chat.entries.appended", version: 3,
      payload: { conversationId: "conv-1", entries: [
        { kind: "message", id: "u-1", parentId: null, timestamp, message: { kind: "user", content: "fix it" } },
        { kind: "message", id: turnEndEntryId(interruptedTurnEnd(by), "k"), parentId: "u-1", timestamp, message: { kind: "user", content: interruptedTurnMessage(interruptedTurnEnd(by).pausedBy, true), origin: "system" } },
      ] },
    }]
    return createSessionDetailProjection({ projectRoot: FIXTURE_EXECUTION_CWD, sessionStore: { get: () => liveEntry }, manager: { read: async () => metadata(lifecycle) }, reader: inMemoryEventReader(facts) })
  }

  test("shows the session waiting while a successor owes it the continuation, whether or not a runner holds it", async () => {
    for (const liveEntry of [undefined, entry([])]) {
      const history = detail("exit", "active", liveEntry)
      try {
        expect((await history.sessionDetail("chat-1")).view?.status).toMatchObject({ activity: "waiting", settledOutputPosition: null })
      } finally {
        await history.dispose()
      }
    }
  })

  test("shows a person's interrupt, and a cut no successor owes, at rest", async () => {
    const byPerson = detail("person", "active")
    const unowed = detail("exit", "inactive", entry([]))
    try {
      expect((await byPerson.sessionDetail("chat-1")).view?.status.activity).toBe("absent")
      expect((await unowed.sessionDetail("chat-1")).view?.status.activity).toBe("idle")
    } finally {
      await byPerson.dispose()
      await unowed.dispose()
    }
  })
})

type SessionMetadata = NonNullable<Awaited<ReturnType<SessionManager["read"]>>>

describe("controls of a session a successor owes its continuation", () => {
  const tmp = temporaryDirectories()

  function openStore() {
    const projectRoot = tmp("fw-owed-detail-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    return { store, writer: asAsyncEventWriter(store) }
  }

  /** Records a turn of `conversationId` and its exit cut. */
  async function cutTurn(store: LocalSqliteEventStore, writer: AsyncEventWriter, sessionId: string, conversationId: string): Promise<void> {
    const options = { conversationId, sessionId, store: asAsyncEventReadSurface(store), writer }
    const tree = await tryOpenConversationTree(options) ?? await createConversationTree(options)
    const end = interruptedTurnEnd("exit")
    await tree.appendMessage({ kind: "user", content: "Do the work.", origin: "human" })
    await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(end.pausedBy, false), origin: "system" }, turnEndEntryId(end, "cut"))
    tree.dispose()
  }

  /** The detail a client reads once the service that cut the session has
   *  released it: no runner holds it. */
  async function detailOf(store: LocalSqliteEventStore, sessionId: string, session: SessionMetadata): Promise<RuntimeSessionDetailResult> {
    const history = createSessionDetailProjection({ projectRoot: FIXTURE_EXECUTION_CWD, sessionStore: { get: () => undefined }, manager: { read: async () => session }, reader: store })
    try {
      return await history.sessionDetail(sessionId)
    } finally {
      await history.dispose()
    }
  }

  /** The one control every client offers from the detail: the child
   *  viewer, the prompt hint, the step bar, and the web composer. */
  function offered(detail: RuntimeSessionDetailResult) {
    return offeredSessionControls(detail.view?.row, isInterruptible(detail.view?.status)).primary
  }

  test("a child the cut paused names its persona and offers its Interrupt, not its Resume", async () => {
    const { store, writer } = openStore()
    try {
      const session = { ...subagentMetadata("active"), conversationId: "child-conversation" }
      await writer.append(buildSessionMetadataAppend("child", buildSessionCreatedFact(session)))
      await writer.append(prepareSessionFactAppend("child", buildDurableSubagentCreated({
        childSessionId: "child",
        childRunId: "run",
        conversationId: "child-conversation",
        parentSessionId: "parent",
        parentConversationId: "parent-conversation",
        parentToolCallId: "dispatch-1",
        persona: { name: "explorer", kind: "persona" },
        capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "test" },
        admittedModuleIds: [],
        skillsRevision: 1,
        model: "test/model",
        tools: ["read"],
        executionCwd: FIXTURE_EXECUTION_CWD,
        budget: { maxTurns: 10, maxTokens: 0 },
        parentDepth: 0,
        description: "child",
      })))
      await cutTurn(store, writer, "child", "child-conversation")
      await writer.append(prepareSessionFactAppend("child", buildSubagentPaused({ childRunId: "run", pausedBy: "runtime" })))

      const detail = await detailOf(store, "child", session)

      expect(detail.view?.status.activity).toBe("waiting")
      expect(detail.view?.row).toMatchObject({ kind: "subagent", agent: { persona: "Explorer" } })
      expect(detail.view?.row.admittedActions).toContain("subagent.interrupt")
      expect(detail.view?.row.admittedActions).not.toContain("subagent.resume")
      expect(offered(detail)).toBe("interrupt")
    } finally {
      store.close()
    }
  })

  test("a session whose capacity wait no run holds shows the wait with its model, its reason, and when it tries again, with or without an idle runner, until the wait is withdrawn (PI-MODEL-063)", async () => {
    const { store, writer } = openStore()
    const continuesAt = Date.parse("2026-10-29T02:00:00.000Z")
    const notices = async (liveEntry?: ChatSessionEntry) => {
      const history = createSessionDetailProjection({ projectRoot: FIXTURE_EXECUTION_CWD, sessionStore: { get: () => liveEntry }, manager: { read: async () => metadata("inactive") }, reader: store })
      try {
        return (await history.sessionDetail("chat-1")).view?.row.notices.map(({ title, message, retry, wait }) => ({ title, message, retry, wait }))
      } finally {
        await history.dispose()
      }
    }
    try {
      await putCapacityWait(writer, { sessionId: "chat-1", continuesAt })
      const waiting = [{ title: "Waiting for model capacity", message: `No provider can run the model now. This session tries again at ${formatMoment(continuesAt)}.`, retry: undefined, wait: { agentName: "Chat", continuesAt } }]
      // A wait without a recorded model names none.
      expect(await notices()).toEqual(waiting)
      expect(await notices(entry([]))).toEqual(waiting)
      await putCapacityWait(writer, { sessionId: "chat-1", continuesAt, unserved: { model: "claude-opus-5.5", reason: "spent" } })
      expect(await notices()).toEqual([{
        title: "Waiting for model capacity",
        message: `claude-opus-5.5: its usage limit is spent. This session tries again at ${formatMoment(continuesAt)}.`,
        retry: undefined, wait: { agentName: "Chat", continuesAt, model: "claude-opus-5.5", reason: "spent" },
      }])
      // A rate limit or an outage also names what the provider answered.
      const answer = "OpenAI: HTTP 503, busy."
      await putCapacityWait(writer, { sessionId: "chat-1", continuesAt, unserved: { model: "gpt-5.5", reason: "unavailable", answer } })
      expect(await notices()).toEqual([{
        title: "Waiting for model capacity",
        message: `gpt-5.5: its providers cannot serve it. OpenAI: HTTP 503, busy. This session tries again at ${formatMoment(continuesAt)}.`,
        retry: undefined, wait: { agentName: "Chat", continuesAt, model: "gpt-5.5", reason: "unavailable", answer },
      }])

      await dropCapacityWait(writer, "chat-1")
      expect(await notices()).toEqual([])
      expect(await notices(entry([]))).toEqual([])
    } finally {
      store.close()
    }
  })

  test("a chat an unexpected exit cut while it waited for model capacity shows waiting and offers its Interrupt, not its Resume, until the wait is withdrawn", async () => {
    const { store, writer } = openStore()
    try {
      const options = { conversationId: "conv-1", sessionId: "chat-1", store: asAsyncEventReadSurface(store), writer }
      const tree = await createConversationTree(options)
      await tree.appendMessage({ kind: "user", content: "Do the work.", origin: "human" })
      tree.dispose()
      await putCapacityWait(writer, { sessionId: "chat-1", continuesAt: Date.now() + 60_000 })

      const waiting = await detailOf(store, "chat-1", metadata("inactive"))
      expect(waiting.view?.status.activity).toBe("waiting")
      expect(waiting.view?.row.admittedActions).toEqual(["chat.interrupt", "session.delete"])
      expect(offered(waiting)).toBe("interrupt")

      await dropCapacityWait(writer, "chat-1")
      expect(offered(await detailOf(store, "chat-1", metadata("inactive")))).toBe("resume")
    } finally {
      store.close()
    }
  })

  test("a chat in the successor, before its duty resumes it, offers its Interrupt, not its Resume", async () => {
    const { store, writer } = openStore()
    try {
      const session = metadata("active")
      await writer.append(buildSessionMetadataAppend("chat-1", buildSessionCreatedFact(session)))
      await cutTurn(store, writer, "chat-1", "conv-1")

      const detail = await detailOf(store, "chat-1", session)

      expect(detail.view?.status.activity).toBe("waiting")
      expect(detail.view?.row.admittedActions).toEqual(["chat.interrupt", "session.delete"])
      expect(offered(detail)).toBe("interrupt")
    } finally {
      store.close()
    }
  })
})
