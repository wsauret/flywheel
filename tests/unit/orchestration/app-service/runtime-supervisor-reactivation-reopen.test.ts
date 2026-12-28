import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManagedRuntime } from "effect"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { EventReaderService, EventStoreLive, EventStoreWriterService, LocalEventStoreService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { isVisibleMessageBlock, type AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { createKeyedLanes } from "../../../../src/infra/async/ordered-lane.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection.js"
import { createSessionStore } from "../../../../src/orchestration/session-store/store.js"
import { createWorkflowHosts } from "../../../../src/orchestration/modules/workflows/host-collection.js"
import { childSessionProjectionAttachment } from "../../../../src/orchestration/session-store/child-session-projection.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import { createHistoryCorrection, registerHistoryCorrection } from "../../../../src/orchestration/session/conversation/tree/conversation-history-correction-pass.js"
import { removeOwnerPid } from "../../../../src/orchestration/session/pid-lock.js"
import { createProjectStateSessionManager } from "../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import { ensureSessionRoleSnapshot } from "../../../../src/orchestration/config/models/session-role-resolver.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorBaseDeps } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { testDirectories, projectFolders } from "../../../helpers/directories.js"
import { openProjectState } from "../../../helpers/project-recovery.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

async function openExistingTree(options: Parameters<typeof tryOpenConversationTree>[0]) {
  const tree = await tryOpenConversationTree(options)
  if (!tree) throw new Error(`expected conversation tree ${options.conversationId}`)
  return tree
}

describe("RuntimeSupervisor re-activation across SQLite reopen cycles", () => {
  test("durable chat survives two fresh SQLite reopen cycles and one appended turn", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "flywheel-reactivation-reopen-cycle-"))
    const sessionId = "reactivation-reopen-cycle"
    const initialMessages: ConversationMessage[] = Array.from({ length: 70 }, (_, index) => ({ kind: "user", content: `durable-${index}` }))

    function openCycle() {
      const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(baseDir))))
      const store = runtime.runSync(LocalEventStoreService)
      const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
      const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
      const workflowHosts = createWorkflowHosts({ runtime, writer: runtime.runSync(EventStoreWriterService), served: false, projectionReader: runtime.runSync(EventReaderService), attachChildProjection: childSessionProjectionAttachment(sessionStore) })
      const supervisor = createRuntimeSupervisor({
        ...supervisorBaseDeps({ baseDir, runtime, store, manager, sessionStore, workflowHosts, lanes: createKeyedLanes() }, sessionStore, { createRunner: async (deps) => mockRunner(deps.sessionId) }),
        sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) }),
      })
      return { runtime, store, manager, sessionStore, supervisor }
    }

    async function fullBlocks(cycle: ReturnType<typeof openCycle>, conversationId: string) {
      const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(cycle.store), executionCwd: baseDir })
      try {
        const history = await projection.read()
        return history ? await Promise.all(Array.from({ length: history.blockCount }, (_, index) => history.readBlock(index))) : []
      } finally {
        await projection.dispose()
      }
    }

    let cycle = openCycle()
    try {
      await cycle.manager.createChat({ name: "Reopen Cycle", initialState: "inactive", id: sessionId })
      const session = await cycle.manager.read(sessionId)
      if (session?.kind !== "chat") throw new Error("missing durable reopen chat")
      const conversationId = session.conversationId
      const tree = await openExistingTree({ conversationId, sessionId, store: asAsyncEventReadSurface(cycle.store), writer: asAsyncEventWriter(cycle.store) })
      const appended = await tree.appendMessages(initialMessages)
      await tree.dispose()
      if (appended.kind !== "committed") throw new Error(`initial append failed: ${appended.kind}`)

      expect(await cycle.supervisor.activateSession(sessionId)).toBe(true)
      const firstSeed = cycle.sessionStore.get(sessionId)
      expect(firstSeed?.outputBlocks()).toHaveLength(64)
      expect(firstSeed?.outputSequenceStart).toBe(6)
      const original = await fullBlocks(cycle, conversationId)
      expect(original).toHaveLength(70)
      expect(await cycle.supervisor.closeChat(sessionId)).toBe(true)
      await cycle.supervisor.disposeAll()
      await cycle.runtime.dispose()

      cycle = openCycle()
      expect(await cycle.supervisor.activateSession(sessionId)).toBe(true)
      expect(cycle.sessionStore.get(sessionId)?.outputBlocks()).toHaveLength(64)
      expect(cycle.sessionStore.get(sessionId)?.outputSequenceStart).toBe(6)
      const reopenedTree = await openExistingTree({ conversationId, sessionId, store: asAsyncEventReadSurface(cycle.store), writer: asAsyncEventWriter(cycle.store) })
      const suffixAppend = await reopenedTree.appendMessages([{ kind: "user", content: "durable-suffix" }])
      await reopenedTree.dispose()
      if (suffixAppend.kind !== "committed") throw new Error(`suffix append failed: ${suffixAppend.kind}`)
      expect(await cycle.supervisor.closeChat(sessionId)).toBe(true)
      await cycle.supervisor.disposeAll()
      await cycle.runtime.dispose()

      cycle = openCycle()
      expect(await cycle.supervisor.activateSession(sessionId)).toBe(true)
      const finalSeed = cycle.sessionStore.get(sessionId)
      expect(finalSeed?.outputBlocks()).toHaveLength(64)
      expect(finalSeed?.outputSequenceStart).toBe(7)
      const final = await fullBlocks(cycle, conversationId)
      expect(final.slice(0, original.length)).toEqual(original)
      expect(final.slice(original.length)).toEqual([expect.objectContaining({ kind: "userMessage", content: "durable-suffix" })])
      expect(new Set(final.map(block => blockIdentity(block))).size).toBe(71)
      expect(cycle.store.read({ aggregateId: `session:${sessionId}`, types: ["output.log.indexed", "output.block.indexed", "output.chunk.recorded"] })).toHaveLength(0)
      await cycle.supervisor.closeChat(sessionId)
      await cycle.supervisor.disposeAll()
      await cycle.runtime.dispose()
    } finally {
      rmSync(baseDir, { recursive: true, force: true })
    }
  })

  test("explicit activation reconciles before attaching an idle runner and seeds the reconciled display", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "flywheel-reactivation-reconcile-"))
    const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(baseDir))))
    const store = runtime.runSync(LocalEventStoreService)
    const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const workflowHosts = createWorkflowHosts({ runtime, writer: runtime.runSync(EventStoreWriterService), served: false, projectionReader: runtime.runSync(EventReaderService), attachChildProjection: childSessionProjectionAttachment(sessionStore) })
    const sessionId = await manager.createChat({ id: "cold-parent", name: "Cold parent", initialState: "inactive" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing durable chat")
    const initialTree = await openExistingTree({ conversationId: session.conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await initialTree.appendMessage({ kind: "user", content: "initial" })
    initialTree.dispose()
    let runnerStarts = 0
    let reconciliations = 0
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps({ baseDir, runtime, store, manager, sessionStore, workflowHosts, lanes: createKeyedLanes() }, sessionStore, {
        createRunner: async (deps) => {
          runnerStarts += 1
          return mockRunner(deps.sessionId)
        },
        reconcileChildSessionCompletions: async () => {
          reconciliations += 1
          const tree = await openExistingTree({ conversationId: session.conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
          await tree.appendMessage({ kind: "user", content: "reconciled completion" })
          tree.dispose()
          return { reconciledCount: 1, workflowAggregateReads: 0 }
        },
      }),
      sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) }),
    })

    try {
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(reconciliations).toBe(1)
      expect(runnerStarts).toBe(1)
      expect(sessionStore.get(sessionId)?.outputBlocks()).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "userMessage", content: "reconciled completion" }),
      ]))
      // A resident chat is already reconciled, so a tab switch or reattach sweeps nothing.
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(reconciliations).toBe(1)
    } finally {
      await supervisor.disposeAll()
      await runtime.dispose()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })

  // ARCH-SESSIONS-054: the turn parked on the ask holds the result of its
  // other call in its writer, so the committed branch does not show it.
  test("activating an open session whose turn waits on a question writes nothing into its open exchange", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "flywheel-reactivation-live-exchange-"))
    const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(baseDir))))
    const store = runtime.runSync(LocalEventStoreService)
    const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const workflowHosts = createWorkflowHosts({ runtime, writer: runtime.runSync(EventStoreWriterService), served: false, projectionReader: runtime.runSync(EventReaderService), attachChildProjection: childSessionProjectionAttachment(sessionStore) })
    const sessionId = await manager.createChat({ id: "live-exchange", name: "Live exchange", initialState: "inactive" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing durable chat")
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps({ baseDir, runtime, store, manager, sessionStore, workflowHosts, lanes: createKeyedLanes() }, sessionStore, { createRunner: async (deps) => mockRunner(deps.sessionId) }),
      sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) }),
    })
    const commit = async (message: ConversationMessage) => {
      const tree = await openExistingTree({ conversationId: session.conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const appended = await tree.appendMessages([message])
      tree.dispose()
      if (appended.kind !== "committed") throw new Error(`tree append failed: ${appended.kind}`)
    }
    const branch = async () => {
      const tree = await openExistingTree({ conversationId: session.conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      try { return await tree.getBranch() } finally { tree.dispose() }
    }
    await commit({ kind: "user", content: "save, then ask" })

    try {
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      await supervisor.ensureChatRunner(sessionId)
      await commit({ kind: "assistant", content: [
        { type: "tool_use", id: "checkpoint-1", name: "checkpoint_replace", input: {} },
        { type: "tool_use", id: "ask-1", name: "ask_user", input: {} },
      ] })
      await store.append({
        aggregateId: `session:${sessionId}`, sessionId, type: "agent_input.requested", version: 3, actor: "agent", timestamp: Date.now(),
        payload: { interactionId: "ask-1", conversationId: session.conversationId, toolUseId: "ask-1", request: [{ question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }] },
      })
      sessionStore.updateEntry(sessionId, { runnerState: "awaiting_user", streamingStartedAt: Date.now() })
      const before = await branch()

      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(await branch()).toEqual(before)
    } finally {
      await supervisor.disposeAll()
      await runtime.dispose()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })

  // ARCH-SUBSTRATE-032: a session that owes no claimed recovery may defer
  // its repair until the first use that depends on it.
  test("activating a chat whose owner is gone writes nothing into its open exchange, and the Resume that depends on it repairs it once", async () => {
    const ctx = createSupervisorTestContext(mkdtempSync(join(tmpdir(), "flywheel-reactivation-deferred-")))
    const reader = asAsyncEventReadSurface(ctx.store)
    const writer = asAsyncEventWriter(ctx.store)
    const sessionId = await ctx.manager.createChat({ id: "cut-chat", name: "Cut chat", initialState: "inactive" })
    const session = await ctx.manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing durable chat")
    const { conversationId } = session
    const tree = await openExistingTree({ conversationId, sessionId, store: reader, writer })
    await tree.appendMessages([{ kind: "user", content: "Inspect", origin: "human" }])
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "cut-read", name: "read", input: {} }] })
    // Committed before the capture's guard reads the session's sequence.
    await ctx.store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: 1,
      payload: { toolUseId: "cut-read", providerCallId: "cut-read", providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "input", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false } })
    removeOwnerPid(sessionId, projectStateDir(ctx.baseDir))
    // The state Worker's composition: its recovery gate, and the history
    // barrier of its `history.correct`, which settles an owed recovery first.
    const state = openProjectState({ directories: testDirectories(ctx.baseDir), reader, writer })
    const correction = createHistoryCorrection({ dbFile: resolveEventStoreDbFile(projectStateDir(ctx.baseDir)), store: state.projectionReader, writer })
    registerHistoryCorrection(state.projectionReader, { corrected: async (id, owner) => { await state.gate.settle([owner]); return correction.corrected(id, owner) } })
    ctx.store.writerLane.admitWritesThrough(state.gate.admission)
    const manager = {
      ...ctx.manager,
      deferRecovery: async (id: string, deferred: string, owner: "idle" | "gone") => { await state.sessions.request({ kind: "session.defer-recovery", id, conversationId: deferred, owner }) },
    }
    // A runner that starts captures the role snapshot this chat lacks, through
    // the Worker's session command, as a chat runner does.
    const workerSessions = createProjectStateSessionManager(state.sessions)
    let resumes = 0
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps(ctx, ctx.sessionStore, { reader: state.projectionReader, createRunner: async (deps) => {
        await ensureSessionRoleSnapshot({ manager: workerSessions, sessionId: deps.sessionId })
        return mockRunner(deps.sessionId, { resume: () => { resumes += 1; return true } })
      } }),
      manager,
    })
    const crashRecords = async () => (await tree.getBranch()).filter((entry) => entry.id.startsWith("itb-crash-")).length
    try {
      const before = await tree.getBranch()
      expect((await ctx.manager.read(sessionId))?.roleAssignments).toBeUndefined()
      expect(await supervisor.activateSession(sessionId, { shown: true })).toBe(true)
      await supervisor.ensureChatRunner(sessionId)
      expect(await tree.getBranch()).toEqual(before)
      expect((await ctx.manager.read(sessionId))?.roleAssignments).toBeDefined()
      expect(state.gate.owed()).toEqual([sessionId])

      expect(await supervisor.resumeChat(sessionId)).toEqual({ ok: true })
      expect(resumes).toBe(1)
      expect(state.gate.owed()).toEqual([])
      const repaired = await tree.getBranch()
      expect(repaired.filter((entry) => entry.kind === "message" && entry.message.kind === "toolResult")).toMatchObject([{ message: { toolUseId: "cut-read", interrupted: true } }])
      expect(await crashRecords()).toBe(1)
      expect(await supervisor.activateSession(sessionId, { shown: true })).toBe(true)
      expect(await tree.getBranch()).toEqual(repaired)
    } finally {
      tree.dispose()
      await supervisor.disposeAll()
      await disposeSupervisorTestContext(ctx)
    }
  })

  test.each([
    ["streaming", { runnerState: "streaming", waitingOnBackgroundWork: false }],
    ["parked on a question", { runnerState: "awaiting_user", waitingOnBackgroundWork: false }],
    ["parked on background work", { runnerState: "idle", waitingOnBackgroundWork: true }],
  ] as const)("activating an open session keeps the display of a turn in flight (%s) and re-reads a display at rest from the log", async (_inFlight, turn) => {
    const baseDir = mkdtempSync(join(tmpdir(), "flywheel-reactivation-open-"))
    const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(baseDir))))
    const store = runtime.runSync(LocalEventStoreService)
    const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const workflowHosts = createWorkflowHosts({ runtime, writer: runtime.runSync(EventStoreWriterService), served: false, projectionReader: runtime.runSync(EventReaderService), attachChildProjection: childSessionProjectionAttachment(sessionStore) })
    const sessionId = await manager.createChat({ id: "open-chat", name: "Open chat", initialState: "inactive" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing durable chat")
    const commit = async (message: ConversationMessage) => {
      const tree = await openExistingTree({ conversationId: session.conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const appended = await tree.appendMessages([message])
      await tree.dispose()
      if (appended.kind !== "committed") throw new Error(`tree append failed: ${appended.kind}`)
    }
    await commit({ kind: "user", content: "hello" })
    // An attached runner owns the display: it keeps its own block list, the
    // store shows what the runner last synced, and a seed replaces that list.
    let runnerBlocks: AnyBlock[] = []
    const syncRunnerDisplay = () => {
      sessionStore.updateChatEntry(sessionId, { outputBlocks: runnerBlocks, visibleMessageCountSuffix: runnerBlocks.filter(isVisibleMessageBlock).length })
    }
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps({ baseDir, runtime, store, manager, sessionStore, workflowHosts, lanes: createKeyedLanes() }, sessionStore, {
        createRunner: async (deps) => mockRunner(deps.sessionId, { seedDisplayBlocks: (blocks) => { runnerBlocks = [...blocks] } }),
      }),
      sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) }),
    })
    const shown = () => (sessionStore.get(sessionId)?.outputBlocks() ?? [])
      .flatMap((block) => block.kind === "text" || block.kind === "userMessage" ? [block.content] : [])

    try {
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      await supervisor.ensureChatRunner(sessionId)
      // The turn shows text that its own commit has not reached yet.
      sessionStore.updateEntry(sessionId, { ...turn, streamingStartedAt: Date.now() })
      runnerBlocks = [...runnerBlocks, { kind: "text", id: "streamed", content: "noticed", timestamp: Date.now() }]
      syncRunnerDisplay()

      // A reattach after a replacement, or a second client, opens the session mid-turn.
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(shown()).toEqual(["hello", "noticed"])

      // The turn commits its text and ends with the runner's last sync.
      await commit({ kind: "assistant", content: [{ type: "text", text: "noticed" }] })
      syncRunnerDisplay()
      sessionStore.updateEntry(sessionId, { runnerState: "idle", streamingStartedAt: null, waitingOnBackgroundWork: false })
      expect(shown()).toEqual(["hello", "noticed"])

      // Work committed without the runner leaves a display at rest behind the
      // log; activation reads it again into the store and into the runner.
      await commit({ kind: "user", content: "committed without the runner" })
      expect(await supervisor.activateSession(sessionId)).toBe(true)
      expect(shown()).toEqual(["hello", "noticed", "committed without the runner"])
      syncRunnerDisplay()
      expect(shown()).toEqual(["hello", "noticed", "committed without the runner"])
    } finally {
      await supervisor.disposeAll()
      await runtime.dispose()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })
})
