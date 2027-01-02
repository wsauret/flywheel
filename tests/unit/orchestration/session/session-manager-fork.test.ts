import { checkpointSave } from "../../../helpers/checkpoint-save.js"
import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, realpathSync, rmSync } from "node:fs"
import { join } from "node:path"
import { planSessionContent } from "../../../../src/infra/substrate/session-content"
import { newPersonShellId } from "../../../../src/infra/substrate/person-shell"
import { extractToolContentFact } from "../../../../src/infra/substrate/runtime-facts/tool-content-extraction"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type LocalSqliteEventStore, type GuardedEventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { SessionForkRefusal } from "../../../../src/orchestration/session/control/children/publication-refusals"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { parseSessionForkFact } from "../../../../src/orchestration/session/metadata/session-fork-facts"
import { readBudgetSummaryFromReader } from "../../../../src/orchestration/session/metadata/catalog/budget-summary"
import { createConversationCheckpointOwner, readConversationCheckpoint } from "../../../../src/orchestration/session/conversation-records/conversation-checkpoint"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { conversationPromptBaselines, promptContextOpening, readConversationPromptBaseline } from "../../../../src/orchestration/session/conversation-records/conversation-prompt-baseline"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestWorkflow, startTestWorkflowMember } from "./_session-manager-fixtures"
import { countStateRequests } from "../../../helpers/state-requests"
import { testSessionDetailProjection } from "../../../helpers/session-detail-projection"
import { projectSessionCatalogRow } from "../../../../src/orchestration/session/control/session-catalog-row"
import { chatEntry } from "../app-service/_frontend-projection-fixtures"

function message(id: string, parentId: string | null, kind: "user" | "assistant", content: string) {
  return {
    kind: "message" as const,
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { kind, content } as const,
  }
}

async function seedChat(
  manager: ReturnType<typeof createSessionManager>,
  store: LocalSqliteEventStore,
  options: Parameters<typeof manager.createChat>[0] = {},
) {
  const sourceSessionId = await manager.createChat({
    name: "Source session title",
    initialState: "inactive",
    initialRoles: {
      chat: { model: "anthropic/claude-sonnet-4-5", effort: "high" },
    },
    authProfileId: "profile-a",
    ...options,
  })
  await manager.replaceRoleSnapshot(
    sourceSessionId,
    { chat: { model: "anthropic/claude-sonnet-4-5", effort: "high" } },
    { chat: { model: "openai/gpt-5.2", effort: "low" } },
  )
  const source = await manager.read(sourceSessionId)
  if (source?.kind !== "chat") throw new Error("expected source chat")
  const tree = await ConversationTreeStorage.open({
    conversationId: source.conversationId,
    sessionId: sourceSessionId,
    store: asAsyncEventReadSurface(store),
    writer: asAsyncEventWriter(store),
  })
  await tree.appendEntries([
    message("root", null, "user", "question"),
    message("answer", "root", "assistant", "answer"),
  ])
  tree.dispose()
  return { sourceSessionId, source }
}

function publicationWriter(
  store: LocalSqliteEventStore,
  beforePublication: (attempt: number, events: readonly GuardedEventStoreAppend[]) => void | Promise<void>,
) {
  let attempts = 0
  const writer: AsyncEventWriter = {
    ...asAsyncEventWriter(store),
    appendBatchGuarded: async (events) => {
      if (events.some(({ type }) => type === "session.forked")) {
        attempts += 1
        await beforePublication(attempts, events)
      }
      return store.appendBatchGuarded(events)
    },
  }
  return {
    writer,
    attempts: () => attempts,
  }
}

function appendSourceTelemetry(store: LocalSqliteEventStore, sourceSessionId: string, value: number): void {
  store.append({
    aggregateId: `session:${sourceSessionId}`,
    type: "session.duration.recorded",
    version: 1,
    timestamp: Date.now(),
    actor: "flywheel",
    sessionId: sourceSessionId,
    payload: { accumulatedActiveMs: value },
  })
}

afterEach(cleanupTmpRoot)

describe("SessionManager.forkChat", () => {
  it("keeps the selected branch's shell results in the fork without taking its running command", async () => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    const manager = createSessionManager(deps)
    const { sourceSessionId, source } = await seedChat(manager, store)
    const writer = asAsyncEventWriter(store)
    const record = createSessionFactWriter({ writer, sessionId: sourceSessionId })
    const tree = new ConversationTree(await ConversationTreeStorage.open({
      conversationId: source.conversationId, sessionId: sourceSessionId, store: asAsyncEventReadSurface(store), writer,
    }))
    const commands = [
      { id: newPersonShellId(), output: "small", exitCode: 0 },
      { id: newPersonShellId(), output: "retained\n".repeat(500), exitCode: 2 },
      { id: newPersonShellId(), output: undefined, exitCode: undefined },
    ]
    try {
      for (const { id, output, exitCode } of commands) {
        const description = "echo example"
        const content = JSON.stringify({ shell: "Bash", projectRoot: "/original", command: description })
        await tree.appendMessage({ kind: "system", content, displayOnly: true }, id)
        const command = { toolUseId: id, processId: `process-${id}`, description, startedAtMs: 100 }
        await record.record({ type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, state: "running" } })
        if (output === undefined) continue
        await record.record({ type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: {
          ...command, state: "settled", status: exitCode === 0 ? "completed" : "failed", exitCode, settledAtMs: 150,
        } })
        const tail = extractToolContentFact({ type: "tool.execution_output.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, output } })
        await record.record(tail.fact, tail.contentRows)
      }
    } finally { tree.dispose(); record.dispose() }
    const sessionId = await manager.forkChat(sourceSessionId)
    const fork = await manager.read(sessionId)
    if (fork?.kind !== "chat") throw new Error("expected fork")
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["tool.background_command.recorded"] }).map(row => row.payload.state)).toEqual(["settled", "settled"])
    const projection = new SessionTranscriptProjection({ sessionId, conversationId: fork.conversationId, executionCwd: deps.projectRoot, store: asAsyncEventReadSurface(store) })
    try {
      const history = await projection.read()
      if (!history) throw new Error("expected fork history")
      for (const { id, output, exitCode } of commands) {
        if (exitCode === undefined) continue
        expect(await history.readBlock(history.indexOf(`tool:${id}`))).toMatchObject({
          id, exitCode, content: output, endedAt: 150, executionCwd: "/original", personShell: { shell: "Bash", outcome: exitCode === 0 ? "completed" : "failed" },
        })
      }
      expect(history.pendingWatchIds).toEqual([])
    } finally { await projection.dispose() }
  })

  it("copies private tool data across a reset, but not the open exchange or a context-only seed", async () => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    const counter = countStateRequests(deps.projectionReader)
    const staged: string[] = []
    const manager = createSessionManager({
      ...deps, projectionReader: counter.reader,
      writer: {
        ...asAsyncEventWriter(store),
        async stageSessionContentNodes(sessionId, nodes) {
          staged.push(...nodes.map(node => node.sha256))
          store.stageSessionContentNodes(sessionId, nodes)
        },
      },
    })
    const { sourceSessionId, source } = await seedChat(manager, store)
    const reader = asAsyncEventReadSurface(store)
    const open = async (sessionId: string) => {
      const session = await manager.read(sessionId)
      if (session?.kind !== "chat") throw new Error("expected chat")
      return new ConversationTree(await ConversationTreeStorage.open({
        conversationId: session.conversationId, sessionId, store: { ...reader }, writer: asAsyncEventWriter(store),
      }))
    }
    const write = (sessionId: string, call: string, json: string) => {
      const { reference, nodes } = planSessionContent(JSON.stringify([["key", json]]))
      store.stageSessionContentNodes(sessionId, nodes)
      return { kind: "toolResult" as const, toolUseId: call, content: [{ type: "text" as const, text: "ok" }], toolState: { type: "tool_state_reference" as const, owner: "sample", content: reference } }
    }
    const read = async (tree: ConversationTree) => {
      const state = await tree.getState()
      return state.toolState.snapshot(state.leafId, "sample")
    }
    const calls = (...ids: string[]) => ({ kind: "assistant" as const, content: ids.map(id => ({ type: "tool_use" as const, name: "sample", id, input: {} })) })
    const tree = await open(sourceSessionId)
    const data = JSON.stringify("x".repeat(250000))
    const saved = write(sourceSessionId, "second", data)
    try {
      const outcome = await tree.appendMessages([
        { kind: "user", content: "save" }, calls("first", "second", "third"),
        write(sourceSessionId, "first", "1"), saved, write(sourceSessionId, "third", data),
      ])
      if (outcome.kind !== "committed") throw outcome.cause
      expect((await tree.getBranch()).at(-1)).toMatchObject({ message: { toolState: saved.toolState } })
      const captured = await tree.buildContext()
      const context = await open(await manager.createChatFromContext(sourceSessionId, captured.messages))
      try { expect(await read(context)).toEqual([]) } finally { context.dispose() }
      const sourceLeafId = await tree.appendMessage({ kind: "assistant", content: "saved" })
      await tree.appendCompaction({ sourceLeafId, tokensBefore: 500, tokensAfter: 10, opening: [{ message: { kind: "user", content: "new opening" } }] })
      expect((await tree.buildContext()).messages.map(item => item.content)).toEqual(["new opening"])
      expect(await read(tree)).toEqual([["key", data]])
      expect((await tree.appendMessages([calls("pending", "late"), write(sourceSessionId, "pending", "3")])).kind).toBe("committed")
      counter.take()
      staged.length = 0
      const forkId = await manager.forkChat(sourceSessionId)
      const reads = counter.take().filter(request => request.method === "readSessionContentNode").map(request => request.args[1])
      expect(reads.length).toBeGreaterThan(1)
      expect(reads).toHaveLength(new Set(reads).size)
      expect(reads.toSorted()).toEqual(staged.toSorted())
      expect(await read(tree)).toEqual([["key", "3"]])
      expect(await reader.readSessionContentText?.(forkId, saved.toolState.content)).toEqual(JSON.stringify([["key", data]]))
      tree.dispose()
      const plan = await manager.admitDeletion(sourceSessionId)
      for (const target of plan.targets) await manager.finalizeDeletionTarget(target)
      expect(await reader.readSessionContentText?.(sourceSessionId, saved.toolState.content)).toBeNull()
      const fork = await open(forkId)
      try {
        expect(await read(fork)).toEqual([["key", data]])
        expect((await fork.appendMessages([calls("fork"), write(forkId, "fork", "4")])).kind).toBe("committed")
        expect(await read(fork)).toEqual([["key", "4"]])
      } finally { fork.dispose() }
      expect(JSON.stringify(store.read({ aggregateId: `conversation:${source.conversationId}` }))).not.toContain(data)
    } finally { tree.dispose() }
  })

  it("publishes captured context as an independent chat without copying later source changes", async () => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    const manager = createSessionManager(deps)
    const { sourceSessionId, source } = await seedChat(manager, store)
    const captured = [
      { kind: "user" as const, content: "question" },
      { kind: "assistant" as const, content: "answer" },
      { kind: "user" as const, origin: "human" as const, content: "side question" },
      { kind: "assistant" as const, content: "side answer" },
    ]
    const sourceTree = await ConversationTreeStorage.open({
      conversationId: source.conversationId,
      sessionId: sourceSessionId,
      store: asAsyncEventReadSurface(store),
      writer: asAsyncEventWriter(store),
    })
    try {
      await sourceTree.appendEntries([
        message("later-question", "answer", "user", "later question"),
        message("later-answer", "later-question", "assistant", "later answer"),
      ])
    } finally {
      sourceTree.dispose()
    }
    const notices: unknown[] = []
    manager.subscribe((change) => notices.push(change))
    const targetSessionId = await manager.createChatFromContext(sourceSessionId, captured)
    const target = await manager.read(targetSessionId)
    if (target?.kind !== "chat") throw new Error("expected captured-context chat")
    const tree = await tryOpenConversationTree({
      conversationId: target.conversationId,
      sessionId: targetSessionId,
      store: asAsyncEventReadSurface(store),
      writer: asAsyncEventWriter(store),
    })
    if (!tree) throw new Error("expected captured-context tree")
    try {
      expect((await tree.buildContext({ allowAssistantTail: true })).messages)
        .toEqual(captured)
    } finally {
      tree.dispose()
    }
    expect(target).toMatchObject({
      lifecycleState: "inactive",
      executionCwd: source.executionCwd,
      authProfileId: source.authProfileId,
      roleAssignments: source.roleAssignments,
      launchedFrom: { parentSessionId: sourceSessionId },
    })
    expect(await manager.read(sourceSessionId))
      .toMatchObject({ childSessionIds: [targetSessionId], lastUpdated: source.lastUpdated })
    expect(notices).toEqual([{ kind: "changed", sessionIds: [targetSessionId, sourceSessionId] }])
  })

  it.each(["forkChat", "createChatFromContext"] as const)("%s starts the branch with the source's checkpoint and fixed system prompt and leaves the source unchanged", async (branch) => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    const manager = createSessionManager(deps)
    const { sourceSessionId, source } = await seedChat(manager, store)
    const reader = asAsyncEventReadSurface(store)
    const sourceOwner = { kind: "session" as const, sessionId: sourceSessionId }
    const publish = () => branch === "forkChat"
      ? manager.forkChat(sourceSessionId)
      : manager.createChatFromContext(sourceSessionId, [{ kind: "user", content: "question" }])
    const checkpointOf = async (sessionId: string) => {
      const session = await manager.read(sessionId)
      if (session?.kind !== "chat") throw new Error("expected chat")
      return readConversationCheckpoint(reader, { kind: "session", sessionId }, session.conversationId)
    }

    const promptOf = async (sessionId: string) => {
      const session = await manager.read(sessionId)
      if (session?.kind !== "chat") throw new Error("expected chat")
      return readConversationPromptBaseline(reader, { kind: "session", sessionId }, session.conversationId)
    }

    const empty = await publish()
    expect(await checkpointOf(empty)).toBeUndefined()
    expect(await promptOf(empty)).toBeUndefined()

    const writer = createSessionFactWriter({ sessionId: sourceSessionId, writer: asAsyncEventWriter(store) })
    const saved = await createConversationCheckpointOwner(reader, writer, sourceOwner, source.conversationId).save(checkpointSave({ currentState: "source state" }))
    const baselines = conversationPromptBaselines(reader, writer, sourceOwner, source.conversationId)
    // Both branches copy a context that opens with the source's question.
    const fixed = { opening: promptContextOpening([{ kind: "user", content: "question" }]), identity: "code+model+tools", parts: [{ label: "chat body", tier: "stable" as const, change: "replace" as const, text: "BODY" }] }
    await baselines.record(fixed)
    const branched = await publish()
    expect(await checkpointOf(branched)).toEqual(saved)
    expect(await promptOf(branched)).toEqual(fixed)
    expect(await readConversationCheckpoint(reader, sourceOwner, source.conversationId)).toEqual(saved)
    expect(await readConversationPromptBaseline(reader, sourceOwner, source.conversationId)).toEqual(fixed)

    // The source's prompt for a later context, such as one that a compaction opened, is not the prompt of the
    // history that the branch copies.
    await baselines.record({ ...fixed, opening: promptContextOpening([{ kind: "user", content: "a fresh context" }]) })
    expect(await promptOf(await publish())).toBeUndefined()
  })

  it("does not publish a captured context with an orphan tool result", async () => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    const manager = createSessionManager(deps)
    const { sourceSessionId } = await seedChat(manager, store)
    await expect(manager.createChatFromContext(sourceSessionId, [{
      kind: "toolResult",
      toolUseId: "unmatched",
      content: [{ type: "text", text: "orphan result" }],
    }])).rejects.toThrow("Cannot publish captured conversation context")
    expect(store.read({ types: ["session.created"] }).map((row) => row.sessionId)).toEqual([sourceSessionId])
  })

  it("publishes an inactive independent chat with inherited metadata, copied history, and lineage", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    const manager = createSessionManager(deps)
    const notices: Array<readonly string[]> = []
    manager.subscribe((change) => {
      if (change.kind === "changed") notices.push(change.sessionIds)
    })
    const { sourceSessionId, source } = await seedChat(manager, store)
    store.append({
      aggregateId: `session:${sourceSessionId}`,
      type: "model.context.measured",
      version: 1,
      timestamp: Date.now(),
      actor: "provider",
      sessionId: sourceSessionId,
      payload: { promptTokens: 9000, contextWindow: 100000 },
    })
    notices.length = 0
    // A later clock shows whether the fork moved the source's own time.
    await Bun.sleep(2)

    const targetSessionId = await manager.forkChat(sourceSessionId)
    const target = await manager.read(targetSessionId)
    if (target?.kind !== "chat") throw new Error("expected target chat")

    expect(Object.keys(target).sort()).toEqual([
      "authProfileId",
      "command",
      "conversationId",
      "createdAt",
      "executionCwd",
      "kind",
      "label",
      "lastUpdated",
      "launchedFrom",
      "lifecycleState",
      "name",
      "roleAssignments",
      "shortLabel",
    ])
    expect(target.kind).toBe("chat")
    expect(target.command).toBe("chat")
    expect(target.label).toBe("Fork of Source session title")
    expect(target.shortLabel).toBe("Fork: Source")
    expect(target.name).toBe("Fork of Source session title")
    expect(target.lifecycleState).toBe("inactive")
    expect(target.executionCwd).toBe(source.executionCwd)
    expect(target.launchedFrom).toEqual({ parentSessionId: sourceSessionId })
    // A fork is a top-level chat: its source is ancestry, so no row that a
    // client reads names it as the parent (ARCH-SESSIONS-013).
    const [listed] = (await manager.listForIds([targetSessionId])).sessions.map((row) => projectSessionCatalogRow(row))
    expect(listed).toMatchObject({ id: targetSessionId, kind: "chat" })
    expect(listed).not.toHaveProperty("parentSessionId")
    const projectionReader = asAsyncEventReadSurface(store)
    const details = testSessionDetailProjection({ projectRoot: deps.projectRoot, sessionStore: { get: () => chatEntry() }, manager, reader: projectionReader, projectionReader })
    const { view } = await details.sessionDetail(targetSessionId)
    await details.dispose()
    expect(view).toMatchObject({ source: "live", row: { id: targetSessionId, kind: "chat" } })
    expect(view).not.toHaveProperty("row.parentSessionId")
    expect(target.authProfileId).toBe("profile-a")
    expect(target.roleAssignments).toEqual(source.roleAssignments)
    expect(target.conversationId).not.toBe(source.conversationId)
    expect(targetSessionId).not.toBe(sourceSessionId)
    expect(await manager.read(sourceSessionId)).toMatchObject({ childSessionIds: [targetSessionId], lastUpdated: source.lastUpdated })
    expect(notices).toEqual([[targetSessionId, sourceSessionId]])
    // The fork starts with its source's context, not its cost.
    expect(await readBudgetSummaryFromReader(asAsyncEventReadSurface(store), targetSessionId))
      .toMatchObject({ contextPromptTokens: 9000, contextPercent: 9, totalCost: 0, totalTokens: 0 })

    const forkRows = store.read({ aggregateId: `session:${targetSessionId}`, types: ["session.forked"] })
    expect(forkRows).toHaveLength(1)
    const row = forkRows[0]
    if (!row) throw new Error("expected fork fact")
    const fork = parseSessionForkFact({
      type: row.type,
      version: row.version,
      actor: row.actor,
      payload: row.payload,
    })
    expect(fork.payload).toMatchObject({
      sourceSessionId,
      targetSessionId,
      selection: { kind: "active_branch" },
      copiedEntryCount: 2,
      copiedRootEntryId: "root",
      copiedLeafEntryId: "answer",
    })

    const targetTree = await ConversationTreeStorage.open({
      conversationId: target.conversationId,
      sessionId: targetSessionId,
      store: asAsyncEventReadSurface(store),
      writer: asAsyncEventWriter(store),
    })
    await targetTree.appendEntry(message("target-only", "answer", "user", "independent"))
    targetTree.dispose()
    const sourceTree = await ConversationTreeStorage.open({
      conversationId: source.conversationId,
      sessionId: sourceSessionId,
      store: asAsyncEventReadSurface(store),
    })
    expect(await sourceTree.getEntry("target-only")).toBeUndefined()
    sourceTree.dispose()

    expect(await manager.updateLabel(targetSessionId, { label: "Renamed fork", shortLabel: "Renamed fork" }, "user")).toBe(true)
    expect((await manager.read(targetSessionId))?.label).toBe("Renamed fork")
  })

  it("records the source's directory even after that directory is removed", async () => {
    // A fork keeps its source's path meaning; its own start then refuses the
    // removed directory as the source's does (ARCH-DIRECTORIES-007).
    const baseDir = realpathSync(makeTmpDir())
    const worktree = join(baseDir, "worktree")
    mkdirSync(worktree)
    const { deps, store } = makeDepsWithStore(baseDir, { executionCwd: worktree })
    const manager = createSessionManager(deps)
    const { sourceSessionId } = await seedChat(manager, store)
    rmSync(worktree, { recursive: true })

    const target = await manager.read(await manager.forkChat(sourceSessionId))

    expect(target).toMatchObject({ executionCwd: worktree })
  })

  it("rejects missing sources, workflow aggregates, and ordinary workflow members", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    const manager = createSessionManager(deps)

    await expect(manager.forkChat("missing")).rejects.toThrow("Session not found: missing")
    const workflowId = await publishTestWorkflow(manager)
    await expect(manager.forkChat(workflowId)).rejects.toThrow(`Session not found: ${workflowId}`)
    const memberId = await startTestWorkflowMember(manager, store, workflowId)
    const refusal = await manager.forkChat(memberId).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(SessionForkRefusal)
    expect(refusal).toHaveProperty("message", "An agent cannot be forked. Fork the session that started it.")
  })

  it("publishes nothing until the first exchange commits, then forks without inventing a role snapshot", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    const manager = createSessionManager(deps)
    const sourceSessionId = await manager.createChat({ name: "Source without roles", initialState: "inactive" })
    const notices: unknown[] = []
    manager.subscribe((change) => notices.push(change))
    notices.length = 0
    await expect(manager.forkChat(sourceSessionId)).rejects.toThrow("This session has nothing saved to fork yet")
    expect(store.read({ types: ["session.forked"] })).toEqual([])
    expect((await manager.listMetadata()).sessions).toHaveLength(1)
    expect(notices).toEqual([])

    const source = await manager.read(sourceSessionId)
    if (source?.kind !== "chat") throw new Error("expected source chat")
    const sourceTree = await ConversationTreeStorage.open({
      conversationId: source.conversationId,
      sessionId: sourceSessionId,
      store: asAsyncEventReadSurface(store),
      writer: asAsyncEventWriter(store),
    })
    try {
      await sourceTree.appendEntries([
        message("root", null, "user", "question"),
        message("answer", "root", "assistant", "answer"),
      ])
    } finally {
      sourceTree.dispose()
    }

    const targetSessionId = await manager.forkChat(sourceSessionId)

    const target = await manager.read(targetSessionId)
    expect(target?.kind).toBe("chat")
    expect(target?.roleAssignments).toBeUndefined()
  })

  it("retries source conflicts with stable destination facts and notifies only after success", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    let sourceSessionId = ""
    const destinationBatches: Array<readonly GuardedEventStoreAppend[]> = []
    const race = publicationWriter(store, (attempt, events) => {
      destinationBatches.push(events)
      if (attempt === 1) appendSourceTelemetry(store, sourceSessionId, attempt)
    })
    const manager = createSessionManager({ ...deps, writer: race.writer })
    sourceSessionId = (await seedChat(manager, store)).sourceSessionId
    const notices: unknown[] = []
    manager.subscribe((change) => notices.push(change))

    const targetSessionId = await manager.forkChat(sourceSessionId)

    expect(race.attempts()).toBe(2)
    expect(destinationBatches[1]?.map(({ expectedSeq: _, ...event }) => event))
      .toEqual(destinationBatches[0]?.map(({ expectedSeq: _, ...event }) => event))
    expect(store.read({ aggregateId: `session:${targetSessionId}`, types: ["session.created"] })).toHaveLength(1)
    expect(notices).toHaveLength(1)
  })

  it("leaves the validated tree private when publication conflicts exhaust retries", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    let sourceSessionId = ""
    let targetSessionId = ""
    let targetConversationId = ""
    const race = publicationWriter(store, (attempt, events) => {
      const created = events.find(({ type }) => type === "session.created")
      targetSessionId = created?.sessionId ?? ""
      const payload = created?.payload
      targetConversationId = typeof payload?.conversationId === "string" ? payload.conversationId : ""
      appendSourceTelemetry(store, sourceSessionId, attempt)
    })
    const manager = createSessionManager({ ...deps, writer: race.writer })
    sourceSessionId = (await seedChat(manager, store)).sourceSessionId
    const notices: unknown[] = []
    manager.subscribe((change) => notices.push(change))

    await expect(manager.forkChat(sourceSessionId)).rejects.toThrow(/after 3 attempts/)

    expect(race.attempts()).toBe(3)
    expect(await manager.read(targetSessionId)).toBeNull()
    expect(store.read({ aggregateId: `session:${targetSessionId}` })).toEqual([])
    expect(store.read({ aggregateId: `conversation:${targetConversationId}` }).length).toBeGreaterThan(0)
    expect(notices).toEqual([])
  })
})
