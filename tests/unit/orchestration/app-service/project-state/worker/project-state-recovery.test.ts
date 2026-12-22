import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveOwnerPidPath } from "../../../../../../src/infra/platform/files/paths.js"
import { encodeHolderText, processHolders } from "../../../../../../src/infra/process/process-holder.js"
import { openProjectState, owedAtRestart, recoverProject } from "../../../../../helpers/project-recovery.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { USAGE_SETTLEMENT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/history/usage-settlement.js"
import { chatSessionActions, readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { authorizePlannedSessionContinuation, createContinuationLanes, plannedContinuationWork, plannedContinuationsFor, preparePlannedSessionContinuationConsumption, retirePlannedSessionContinuation } from "../../../../../../src/orchestration/session/control/planned-session-continuation.js"
import { readPlannedSessionContinuationAsync } from "../../../../../../src/orchestration/session/conversation/tree/planned-continuation-cell.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { CONTINUATION_MESSAGES, interruptedTurnEnd, interruptedTurnMessage, questionExchangeOf, turnEndEntryId } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { continueAfterReplacement } from "../../../../../../src/orchestration/app-service/executor/execution/replacement-continuation.js"
import { resumeDispatch } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { removeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { readSessionDurationFromReader } from "../../../../../../src/orchestration/session/runtime-facts/session-duration-projection.js"
import { POSIX_FAILURE_STAGING } from "../../../../../helpers/posix-failure-staging.js"
import { advanceTestWorkflow, publishTestSubagent, publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
import { readSubagentRuns } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import { prepareFileMutationOperation } from "../../../../../../src/orchestration/session/file-mutations/file-mutation-fact-writers.js"
import { cleanup, closeFixtures, fixture } from "./_project-state-recovery-fixture.js"

afterEach(closeFixtures)

describe("project execution recovery after a generation closes", () => {
  test("recovers the sessions the generation left live and leaves every other session to its own load", async () => {
    const { reader, writer, manager, directories } = fixture()
    const live = await manager.createChat({ name: "live", initialState: "active" })
    const dormant = await manager.createChat({ name: "dormant", initialState: "inactive" })
    const state = openProjectState({ directories, reader, writer })
    const targetedReads = spyOn(state.manager, "listForIds")

    const { owed, degraded } = await state.claim("closed-generation")
    for (const entry of owed) expect(await state.recover(entry)).toBeNull()

    expect(owed.map(({ sessionId }) => sessionId)).toEqual([live])
    // Each recovery reads its own session's row once, and no other row.
    expect(targetedReads.mock.calls.flatMap(([ids]) => ids)).toEqual([live])
    expect(degraded).toEqual([])
    expect(await manager.read(live)).toMatchObject({ lifecycleState: "inactive" })
    expect(await manager.read(dormant)).toMatchObject({ lifecycleState: "inactive" })
  })

  test("discovers an inactive session from its in-flight cells", async () => {
    const { reader, writer, manager, directories } = fixture()
    const sessionId = await manager.createChat({ name: "unsettled", initialState: "inactive" })
    await writer.putInFlight(sessionId, USAGE_SETTLEMENT_IN_FLIGHT_KIND, "attempt-1", {
      state: "pending",
      attemptId: "attempt-1",
      requestId: "request-1",
      profileId: "profile-1",
      budgetStreamId: sessionId,
      identity: { providerSessionKey: "provider", conversationId: "conversation" },
      turn: 1,
    })

    const recovery = await recoverProject({ directories, reader, writer }, "closed-generation")

    expect(recovery.sessionIds).toEqual([sessionId])
    expect(await reader.readInFlight(sessionId, USAGE_SETTLEMENT_IN_FLIGHT_KIND)).toEqual([])
  })

  test.each(["session", "workflow"] as const)("settles an indeterminate %s file cell once and leaves no later recovery owed", async (kind) => {
    const { projectRoot, store, reader, writer, manager, directories } = fixture()
    const sessionId = kind === "workflow"
      ? await publishTestWorkflow(manager)
      : await manager.createChat({ name: "retained file cells", initialState: "inactive" })
    const owner = kind === "workflow" ? { kind, workflowId: sessionId } : { kind, sessionId }
    const facts = createSessionFactWriter({ owner, writer })
    const log = Log.create({ service: "file-mutation-recovery" })
    const warn = spyOn(log, "warn").mockImplementation(() => {})
    cleanup.push(() => { facts.dispose(); warn.mockRestore() })
    const firstPath = join(realpathSync(projectRoot), "first.txt")
    const secondPath = join(realpathSync(projectRoot), "second.txt")
    const [first, second] = await prepareFileMutationOperation({
      sessionEventWriter: facts,
      origin: { kind: "tool_call", toolUseId: "batch", modelRequestId: "request" },
    }, [firstPath, secondPath].map((path) => ({
      change: { path, displayPath: path, changeKind: "created", beforeContent: null, afterContent: "after" },
      evidence: { beforeSnapshot: null },
    })))
    if (!first || !second) throw new Error("expected a two-file operation")
    writeFileSync(firstPath, "after")
    const initial = await recoverProject({ directories, reader, writer }, "ownerless")
    expect(initial.sessionIds).toEqual([sessionId])
    expect(initial.degraded).toEqual([])
    expect(store.readInFlight(sessionId, "file.mutation")).toEqual([])
    expect(await owedAtRestart({ directories, reader, writer })).toEqual([])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["file.mutation.settled"] }).map((fact) => fact.payload)).toEqual([
      { mutationId: first.mutationId, outcome: "indeterminate" },
    ])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["file.changed", "file.artifact.recorded"] })).toEqual([])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["file.mutation.recovery_warned"] })).toEqual([])
    expect(readFileSync(firstPath, "utf8")).toBe("after")
    expect(existsSync(secondPath)).toBe(false)
    expect(warn.mock.calls).toEqual([[
      "file mutation recovery settled an indeterminate outcome; no change was attributed",
      { sessionId, mutationId: first.mutationId },
    ]])
    warn.mockClear()

    const repeated = await recoverProject({ directories, reader: asAsyncEventReadSurface(store), writer }, "ownerless")
    expect(repeated.sessionIds).toEqual([])
    expect(repeated.degraded).toEqual([])
    expect(warn.mock.calls).toEqual([])
  })

  test("startup sweeps historical finalized cells once per session and does not claim them again", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const id = await manager.createChat({ name: "recorded historical result", initialState: "inactive" })
    const session = await manager.read(id)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const tree = await tryOpenConversationTree({ sessionId: id, conversationId: session.conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    try {
      const saved = await tree.appendMessages([
        { kind: "assistant", content: [{ type: "tool_use", id: "done", name: "read", input: {} }] },
        { kind: "toolResult", toolUseId: "done", content: [{ type: "text", text: "output" }] },
      ])
      if (saved.kind !== "committed") throw saved.cause
      store.append({ aggregateId: `session:${id}`, sessionId: id, type: "tool.result.recorded",
        version: 1, actor: "flywheel", timestamp: Date.now(), payload: { toolUseId: "done", outcome: "ok" } })
      store.putInFlight(id, "finalized-tool-result", "done", {
        toolUseId: "done", content: [{ type: "text", text: "output" }], outcome: "ok",
      })
      const prefixes: (string | undefined)[] = []
      const counted = { ...reader, async readInFlight(sessionId: string, kind: string | readonly string[], keyPrefix?: string) {
        if (kind === "finalized-tool-result") prefixes.push(keyPrefix)
        return reader.readInFlight(sessionId, kind, keyPrefix)
      } }
      const recovered = await recoverProject({ directories, reader: counted, writer }, "ownerless")
      expect(recovered.sessionIds).toEqual([id])
      expect(recovered.degraded).toEqual([])
      expect(prefixes).toEqual([undefined, `${session.conversationId}:`])
      expect(store.readInFlight(id, "finalized-tool-result")).toEqual([])
      expect((await recoverProject({ directories, reader, writer }, "ownerless")).sessionIds).toEqual([])
    } finally { tree.dispose() }
  })

  test("a session whose history this release cannot read is reported and never holds the project", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const healthy = await manager.createChat({ name: "healthy", initialState: "active" })
    const broken = await manager.createChat({ name: "broken", initialState: "active" })
    // A tree-creation fact in a shape no registered schema states.
    store.append({
      aggregateId: `session:${broken}`,
      sessionId: broken,
      type: "chat.tree.created",
      version: 1,
      timestamp: Date.now(),
      actor: "flywheel",
      payload: { unexpected: true },
    })

    const recovery = await recoverProject({ directories, reader, writer }, "closed-generation")

    expect([...recovery.sessionIds].sort()).toEqual([broken, healthy].sort())
    expect(recovery.degraded.map((entry) => entry.sessionId)).toEqual([broken])
    expect(recovery.degraded[0]?.error).toContain("chat.tree.created")
    // The unreadable bytes are exactly where they were.
    expect(store.read({ aggregateId: `session:${broken}`, types: ["chat.tree.created"] }).map((fact) => fact.payload)).toEqual([{ unexpected: true }])
    for (const id of [healthy, broken]) {
      expect(await manager.read(id)).toMatchObject({ lifecycleState: "inactive" })
    }
  })

  test("folds the active time of the episode the exit cut into each live session's recorded duration", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const cut = await manager.createChat({ name: "cut while it ran", initialState: "active" })
    const idle = await manager.createChat({ name: "idle at the exit", initialState: "active" })
    const fact = (sessionId: string, type: string, timestamp: number, payload: { readonly [key: string]: unknown } = {}) => {
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type, version: 1, timestamp, actor: "flywheel", payload })
    }
    for (const sessionId of [cut, idle]) {
      // An earlier episode, folded and recorded when it ended.
      fact(sessionId, "model.requested", 1_000)
      fact(sessionId, "session.duration.recorded", 9_000, { accumulatedActiveMs: 8_000 })
    }
    // The cut episode: its first request, a response, and its last request.
    fact(cut, "model.requested", 20_000)
    fact(cut, "model.response_received", 23_000)
    fact(cut, "model.requested", 27_000)
    // A fact of the idle session that no running loop wrote.
    fact(idle, "session.label.updated", 30_000)

    const recovery = await recoverProject({ directories, reader, writer }, "closed-generation")

    expect(recovery.degraded).toEqual([])
    const recorded = async (sessionId: string) => (await readSessionDurationFromReader(reader, sessionId)).accumulatedActiveMs
    expect(await recorded(cut)).toBe(15_000)
    expect(await recorded(idle)).toBe(8_000)

    // A second pass finds no episode after the fold and records nothing more.
    await manager.updateLifecycleState(cut, "active")
    await recoverProject({ directories, reader, writer }, "closed-generation")
    expect(await recorded(cut)).toBe(15_000)
  })

  test("startup claims an abandoned chat but defers a live owner's turn until a successor takes over", async () => {
    const { reader, writer, manager, directories } = fixture()
    const abandoned = await manager.createChat({ name: "abandoned", initialState: "active" })
    removeOwnerPid(abandoned, directories.projectRoot)
    const id = await manager.createChat({ name: "predecessor", initialState: "active" })
    const session = await manager.read(id)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const tree = await tryOpenConversationTree({ sessionId: id, conversationId: session.conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    try {
      const asked = await tree.appendMessages([{ kind: "user", content: "unfinished", origin: "human" }])
      if (asked.kind !== "committed") throw asked.cause
      const deferred = await recoverProject({ directories, reader, writer }, "ownerless")
      expect(deferred.sessionIds).toEqual([abandoned])
      expect(deferred.degraded).toEqual([])
      expect(await manager.read(abandoned)).toMatchObject({ lifecycleState: "inactive" })
      expect(await manager.read(id)).toMatchObject({ lifecycleState: "active" })
      expect(await readChatTurnEnd(reader, session.conversationId)).toMatchObject({ recorded: false })
      const result = await recoverProject({ directories, reader, writer, predecessorPids: [process.pid] }, "ownerless")
      expect(result.sessionIds).toEqual([id])
      expect(await manager.read(id)).toMatchObject({ lifecycleState: "inactive" })
      expect(await readChatTurnEnd(reader, session.conversationId)).toMatchObject({ end: { reason: "crash" }, recorded: true })
    } finally { tree.dispose() }
  })

  test.skipIf(!POSIX_FAILURE_STAGING)("a process start leaves an active session whose owner record it cannot read active and untouched", async () => {
    const { reader, writer, manager, directories } = fixture()
    const unreadable = await manager.createChat({ name: "unreadable owner", initialState: "active" })
    const ownerRecord = resolveOwnerPidPath(unreadable, directories.projectRoot)
    const recorded = readFileSync(ownerRecord)
    chmodSync(ownerRecord, 0o000)

    const recovery = await recoverProject({ directories, reader, writer }, "ownerless")

    expect(recovery.sessionIds).toEqual([])
    expect(await manager.read(unreadable)).toMatchObject({ lifecycleState: "active" })
    chmodSync(ownerRecord, 0o600)
    expect(readFileSync(ownerRecord)).toEqual(recorded)
  })

  test("a turn a person was interrupting when the account ended the generation records the person's interrupt, and the rest record the exit, whether it waited for its first answer or for a tool call", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const unfinished = async (name: string, cutDuringToolCall: boolean): Promise<{ readonly sessionId: string; readonly conversationId: string }> => {
      const sessionId = await manager.createChat({ name, initialState: "active" })
      const session = await manager.read(sessionId)
      if (session?.kind !== "chat") throw new Error("expected chat session")
      const tree = await tryOpenConversationTree({
        conversationId: session.conversationId,
        sessionId,
        store: asAsyncEventReadSurface(store),
        writer,
      })
      if (!tree) throw new Error("expected conversation tree")
      try {
        store.append({
          aggregateId: `session:${sessionId}`, sessionId, type: "chat.turn.started", version: 1, actor: "flywheel", timestamp: Date.now(),
          payload: { conversationId: session.conversationId },
        })
        const asked = await tree.appendMessages([{ kind: "user", content: "Work on it", origin: "human" }])
        if (asked.kind !== "committed") throw asked.cause
        if (!cutDuringToolCall) return { sessionId, conversationId: session.conversationId }
        // The order a live turn writes: the call's input completes as its
        // arguments finish streaming, then the step commits the assistant
        // message, and the process ends while the command runs.
        store.append({
          aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 1, actor: "agent", timestamp: Date.now(),
          payload: {
            toolUseId: `${name}-call`, toolName: "bash", input: { command: "sleep 600" }, inputBytes: 24, inputSha256: "bash-input", inputPreview: "sleep 600",
            executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
          },
        })
        const called = await tree.appendMessages([{ kind: "assistant", content: [{ type: "tool_use", id: `${name}-call`, name: "bash", input: { command: "sleep 600" } }] }])
        if (called.kind !== "committed") throw called.cause
        return { sessionId, conversationId: session.conversationId }
      } finally { tree.dispose() }
    }
    const interrupted = await unfinished("interrupted", false)
    const crashed = await unfinished("crashed", false)
    const interruptedInCall = await unfinished("interrupted-in-call", true)
    const crashedInCall = await unfinished("crashed-in-call", true)

    const state = openProjectState({ directories, reader, writer })
    const { owed } = await state.claim("closed-generation", [interrupted.sessionId, interruptedInCall.sessionId], {
      handoffId: "lost-executor", ownerStamps: [encodeHolderText(process.pid, processHolders.own())],
    })
    for (const entry of owed) expect(await state.recover(entry)).toBeNull()
    const authorized = await plannedContinuationsFor(reader, "lost-executor")
    expect(authorized.map(({ target }) => target)).toEqual(expect.arrayContaining([
      { kind: "chat", sessionId: crashed.sessionId }, { kind: "chat", sessionId: crashedInCall.sessionId },
    ]))
    expect(authorized).toHaveLength(2)

    const turnEnds = async (target: { readonly sessionId: string; readonly conversationId: string }): Promise<string[]> => {
      const tree = await tryOpenConversationTree({ ...target, store: asAsyncEventReadSurface(store), writer })
      if (!tree) throw new Error("expected conversation tree")
      try { return (await tree.getBranch()).flatMap((entry) => entry.id.startsWith("itb-") ? [entry.id] : []) } finally { tree.dispose() }
    }
    const lastEntryId = async (target: { readonly sessionId: string; readonly conversationId: string }): Promise<string | undefined> => {
      const tree = await tryOpenConversationTree({ ...target, store: asAsyncEventReadSurface(store), writer })
      if (!tree) throw new Error("expected conversation tree")
      try { return (await tree.getBranch()).at(-1)?.id } finally { tree.dispose() }
    }
    for (const [target, recorded] of [[interrupted, /^itb-paused-person-/], [crashed, /^itb-crash-/], [interruptedInCall, /^itb-paused-person-/], [crashedInCall, /^itb-crash-/]] as const) {
      expect(await lastEntryId(target)).toMatch(recorded)
      // The open tab reattaches the session, and Resume is offered all the same.
      expect(chatSessionActions("chat", "active", await readChatTurnEnd(asAsyncEventReadSurface(store), target.conversationId))).toContain("chat.resume")
    }

    // The next message finds the turn already ended, so it records no crash over the person's interrupt.
    const next = await tryOpenConversationTree({ ...interruptedInCall, store: asAsyncEventReadSurface(store), writer })
    if (!next) throw new Error("expected conversation tree")
    try {
      await createConversationTreeWriter({ tree: next }).commitUserTurn({ kind: "user", content: "Carry on", origin: "human" })
    } finally { next.dispose() }
    const [personTurnEnd, ...later] = await turnEnds(interruptedInCall)
    expect(personTurnEnd).toMatch(/^itb-paused-person-/)
    expect(later).toEqual([])
  })

  test("does not synthesize a tool result for an Ask User exchange closed by interruption", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const sessionId = await manager.createChat({ name: "interrupted question", initialState: "active" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat session")
    const conversationId = session.conversationId
    const tree = await tryOpenConversationTree({
      conversationId,
      sessionId,
      store: asAsyncEventReadSurface(store),
      writer,
    })
    if (!tree) throw new Error("expected conversation tree")
    const appended = await tree.appendMessages([
      { kind: "user", content: "Ask me" },
      { kind: "assistant", content: [{ type: "tool_use", id: "ask-1", name: "ask_user", input: {} }] },
      { kind: "system", content: "Interrupted by user.", displayOnly: true },
    ])
    tree.dispose()
    if (appended.kind !== "committed") throw appended.cause
    await store.appendBatch([{
      aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 1, actor: "agent", timestamp: 1,
      payload: {
        toolUseId: "ask-1", toolName: "ask_user", input: {}, inputBytes: 2, inputSha256: "ask-input", inputPreview: "{}",
        executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      },
    }, {
      aggregateId: `session:${sessionId}`, sessionId, type: "agent_input.requested", version: 3, actor: "agent", timestamp: 2,
      payload: {
        interactionId: "ask-1", conversationId, toolUseId: "ask-1",
        request: [{ question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }],
      },
    }, {
      aggregateId: `session:${sessionId}`, sessionId, type: "agent_input.answered", version: 3, actor: "user", timestamp: 3,
      payload: {
        interactionId: "ask-1",
        answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "yes" }], text: "Yes" } },
      },
    }])

    const recovery = await recoverProject({ directories, reader, writer }, "closed-generation")

    expect(recovery.degraded).toEqual([])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["tool.result.recorded"] })).toEqual([])
  })

  test.each(["answered", "skipped", "pending", "interrupted"] as const)("recovers only the already-settled question wake (%s)", async (settlement) => {
    const { store, reader, writer, manager, directories } = fixture()
    const sessionId = await manager.createChat({ name: "question", initialState: "active" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing chat")
    const { conversationId } = session
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    try {
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "chat.turn.started", version: 1, actor: "flywheel", timestamp: Date.now(), payload: { conversationId } })
      await tree.appendMessage({ kind: "user", content: "Ask a question", origin: "human" })
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "ask-1", name: "ask_user", input: {} }] })
      const owner = { aggregateId: `session:${sessionId}`, sessionId }
      store.append({ ...owner, type: "agent_input.requested", version: 3, actor: "agent", timestamp: 1, payload: {
        interactionId: "ask-1", conversationId, toolUseId: "ask-1",
        request: [{ question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }],
      } })
      if (settlement === "answered" || settlement === "interrupted") {
        store.append({ ...owner, type: "agent_input.answered", version: 3, actor: "user", timestamp: 2, payload: {
          interactionId: "ask-1", answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "yes" }], text: "Yes" } },
        } })
        await tree.appendMessage({ kind: "toolResult", toolUseId: "ask-1", content: [{ type: "text", text: "Yes" }], isError: false })
      } else if (settlement === "skipped") {
        store.append({ ...owner, type: "agent_input.cancelled", version: 1, actor: "user", timestamp: 2, payload: { interactionId: "ask-1", reason: "user_cancelled" } })
      }

      const state = openProjectState({ directories, reader, writer })
      const { owed } = await state.claim("closed-generation", settlement === "interrupted" ? [sessionId] : [], {
        handoffId: "question-crash", ownerStamps: [encodeHolderText(process.pid, processHolders.own())],
      })
      for (const entry of owed) expect(await state.recover(entry)).toBeNull()
      const authorized = await plannedContinuationsFor(reader, "question-crash")
      const wakes = settlement === "answered" || settlement === "skipped"
      expect(authorized.map(({ target }) => target)).toEqual(wakes ? [{ kind: "chat", sessionId }] : [])
      expect(await plannedContinuationWork({ reader, projectionReader: reader, manager }, sessionId))
        .toEqual(wakes ? { conversationId, operations: [] } : undefined)
      // The existing settled-question continuation still sees its exchange.
      const tail = await tree.getBranchTail()
      if (settlement === "interrupted") {
        expect(await tree.getBranch()).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ kind: "toolResult", toolUseId: "ask-1" }) }))
        expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      } else expect(questionExchangeOf(tail)).toBe(wakes ? "settled" : "waiting")
    } finally { tree.dispose() }
  })

  test.each([false, true])("a second exit binds its authority to the correct cut (new input: %p)", async (newTurn) => {
    const { store, reader, writer, manager, directories } = fixture()
    const sessionId = await manager.createChat({ name: "two exits", initialState: "active" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("missing chat")
    const { conversationId } = session
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    const recover = async (handoffId: string): Promise<void> => {
      const state = openProjectState({ directories, reader, writer })
      const { owed } = await state.claim("closed-generation", [], { handoffId, ownerStamps: [encodeHolderText(process.pid, processHolders.own())] })
      for (const entry of owed) expect(await state.recover(entry)).toBeNull()
    }
    const send = async (content: string): Promise<void> => {
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "chat.turn.started", version: 1, actor: "flywheel", timestamp: Date.now(), payload: { conversationId } })
      await tree.appendMessage({ kind: "user", content, origin: "human" })
    }
    try {
      await send("First turn")
      await recover("first")
      const original = await readPlannedSessionContinuationAsync(reader, sessionId)
      expect(original).toMatchObject({ handoffId: "first", boundary: { kind: "cut", conversationId, entryId: await tree.getLeafId() } })

      if (!newTurn) {
        const resumed = await continueAfterReplacement({
          reader, projectionReader: reader, writer, manager, lanes: createContinuationLanes(),
          supervisor: {
            activateSession: async () => { throw new Error("unexpected attach") },
            ensureChatRunner: async () => { throw new Error("unexpected runner") },
          },
          keep: async () => {}, handoffId: "first", settled: () => {},
          dispatch: resumeDispatch(async () => ({ ok: true })),
          resumePlannedWorkflow: async () => { throw new Error("unexpected workflow continuation") },
        })
        expect(resumed).toEqual([sessionId])
        expect(await readPlannedSessionContinuationAsync(reader, sessionId)).toEqual(original)
      }
      await manager.updateLifecycleState(sessionId, "active")
      if (newTurn) await send("Start a different turn")
      await recover("second")
      const successor = await readPlannedSessionContinuationAsync(reader, sessionId)
      expect(successor).toMatchObject({ handoffId: "second", boundary: { kind: "cut", conversationId, entryId: await tree.getLeafId() } })
      if (newTurn) expect(successor?.boundary).not.toEqual(original?.boundary)
      else expect(successor?.boundary).toEqual(original?.boundary)
      expect(await plannedContinuationsFor(reader, "first")).toEqual([])
      await tree.appendMessage({ kind: "user", origin: "system", content: CONTINUATION_MESSAGES.unexpected_exit })
      expect(await readPlannedSessionContinuationAsync(reader, sessionId)).toBeNull()
    } finally { tree.dispose() }
  })

  test("activating the same child run leaves its cut owed until the child commits", async () => {
    const { reader, writer, manager, projectRoot } = fixture()
    const parent = await manager.createChat({ conversationId: "child-parent" })
    const sessionId = await publishTestSubagent(manager, projectRoot, "starting-child", parent, "child-parent")
    const conversationId = `${sessionId}-conversation`
    const runId = `${sessionId}-run`
    const tree = await tryOpenConversationTree({ conversationId, sessionId, store: reader, writer })
    if (!tree) throw new Error("missing child tree")
    try {
      const end = interruptedTurnEnd("replacement")
      await authorizePlannedSessionContinuation({ reader, writer, continuation: { target: { kind: "subagent", sessionId }, handoffId: "activation", runId } })
      await tree.appendMessage({ kind: "user", origin: "system", content: interruptedTurnMessage(end.pausedBy, false) }, turnEndEntryId(end, sessionId))
      await manager.updateLifecycleState(sessionId, "inactive")
      const activation = await preparePlannedSessionContinuationConsumption({ reader, sessionId, runId })
      if (!activation) throw new Error("the child should admit activation")
      await manager.publishActivation(sessionId, [activation])
      expect(await readPlannedSessionContinuationAsync(reader, sessionId)).toMatchObject({ runId })
      expect(await plannedContinuationWork({ reader, projectionReader: reader, manager }, sessionId)).toEqual({ conversationId, operations: [] })
      await manager.updateLifecycleState(sessionId, "inactive")
      const reopening = await preparePlannedSessionContinuationConsumption({ reader, sessionId, runId })
      if (!reopening) throw new Error("the same child run should admit reopening")
      const expectedSeq = await reader.aggregateSeq(`session:${sessionId}`) + 1
      await retirePlannedSessionContinuation({ reader, writer, sessionId, handoffId: "activation" })
      await expect(manager.publishActivation(sessionId, [], { expectedSeq, authority: reopening.inFlight[0] })).rejects.toThrow(/in-flight cell changed/i)
      expect(await manager.read(sessionId)).toMatchObject({ lifecycleState: "inactive" })
      await authorizePlannedSessionContinuation({ reader, writer, continuation: { target: { kind: "subagent", sessionId }, handoffId: "activation", runId } })
      await tree.appendMessage({ kind: "user", origin: "system", content: CONTINUATION_MESSAGES.subagent_resumed })
      expect(await readPlannedSessionContinuationAsync(reader, sessionId)).toBeNull()
    } finally { tree.dispose() }
  })

  test("a workflow row does not authorize newer committed control", async () => {
    const { store, reader, writer, manager } = fixture()
    const workflowId = await publishTestWorkflow(manager)
    const [initial] = store.read({ aggregateId: `workflow:${workflowId}`, types: ["workflow.control.initialized"] })
    if (!initial) throw new Error("missing workflow control")
    await authorizePlannedSessionContinuation({ reader, writer, continuation: {
      target: { kind: "workflow", workflowId }, handoffId: "workflow-cut", boundary: { kind: "workflow", sequence: initial.seq },
    } })
    const work = () => plannedContinuationWork({ reader, projectionReader: reader, manager }, workflowId)
    expect(await work()).toEqual({ workflowId, operations: [] })
    await advanceTestWorkflow(manager, store, workflowId, { type: "START" })
    expect(await work()).toBeUndefined()
  })

  test("settles a child's accepted handoff even while background teardown is unfinished", async () => {
    const { store, reader, writer, manager, directories, projectRoot } = fixture()
    const parentId = await manager.createChat({ name: "parent" })
    const parent = await manager.read(parentId)
    if (parent?.kind !== "chat") throw new Error("missing parent")
    const sessionId = await publishTestSubagent(manager, projectRoot, "handed-off-child", parentId, parent.conversationId)
    const session = await manager.read(sessionId)
    if (session?.kind !== "subagent") throw new Error("missing child")
    const { conversationId } = session
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    try {
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 1, actor: "agent", timestamp: Date.now(), payload: {
        toolUseId: "teardown", toolName: "bash", input: { command: "make" }, inputBytes: 4, inputSha256: "teardown-input", inputPreview: "make",
        executionMode: "background", traceKind: "tool", childHasOwnViewport: false,
      } })
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "handoff", name: "handoff", input: { summary: "Done." } }] })
      const canonical = await tree.appendMessage({ kind: "toolResult", toolUseId: "handoff", content: [{ type: "text", text: "Accepted." }], isError: false })
      const state = openProjectState({ directories, reader, writer })
      const { owed } = await state.claim("closed-generation", [], { handoffId: "during-teardown", ownerStamps: [encodeHolderText(process.pid, processHolders.own())] })
      for (const entry of owed) expect(await state.recover(entry)).toBeNull()

      expect(await tree.getLeafId()).toBe(canonical)
      expect((await readSubagentRuns(reader, sessionId)).at(-1)?.status).toBe("completed")
      expect(await plannedContinuationsFor(reader, "during-teardown")).toEqual([])
    } finally { tree.dispose() }
  })
})
