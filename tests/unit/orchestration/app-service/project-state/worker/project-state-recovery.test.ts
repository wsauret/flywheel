import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveOwnerPidPath } from "../../../../../../src/infra/platform/files/paths.js"
import { openProjectState, owedAtRestart, recoverProject } from "../../../../../helpers/project-recovery.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { USAGE_SETTLEMENT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/history/usage-settlement.js"
import { chatSessionActions, readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { CONTINUATION_MESSAGES, questionExchangeOf } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { isSessionOwnedBy, removeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { readSessionDurationFromReader } from "../../../../../../src/orchestration/session/runtime-facts/session-duration-projection.js"
import { POSIX_FAILURE_STAGING } from "../../../../../helpers/posix-failure-staging.js"
import { publishTestSubagent, publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
import { readSubagentRuns } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import { prepareFileMutationOperation } from "../../../../../../src/orchestration/session/file-mutations/file-mutation-fact-writers.js"
import { cleanup, closeFixtures, fixture } from "./_project-state-recovery-fixture.js"
import { cutChat, laneFixture } from "./_project-state-recovery-lane-fixture.js"
import { readOwedWork } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { readCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"

afterEach(closeFixtures)

describe("project execution recovery after a generation closes", () => {
  test("recovers the sessions the generation left live and leaves every other session to its own load", async () => {
    const { reader, writer, manager, directories } = fixture()
    const live = await manager.createChat({ name: "live", initialState: "active" })
    const dormant = await manager.createChat({ name: "dormant", initialState: "inactive" })
    const state = openProjectState({ directories, reader, writer })
    using targetedReads = spyOn(state.manager, "listForIds")

    const { owed, degraded } = await state.claim(true)
    for (const entry of owed) expect(await state.recover(entry)).toBeNull()

    expect(owed.map(({ sessionId }) => sessionId)).toEqual([live])
    // Each recovery reads its own session's row once, and no other row.
    expect(targetedReads.mock.calls.flatMap(([ids]) => ids)).toEqual([live])
    expect(degraded).toEqual([])
    expect(await manager.read(live)).toMatchObject({ lifecycleState: "inactive" })
    expect(await manager.read(dormant)).toMatchObject({ lifecycleState: "inactive" })
  })

  test("a usage cell of v0.1.1 stays in place without holding the recovery of its session", async () => {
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

    const recovery = await recoverProject({ directories, reader, writer })

    expect(recovery.sessionIds).toEqual([sessionId])
    expect(recovery.degraded).toEqual([])
    expect((await reader.readInFlight(sessionId, USAGE_SETTLEMENT_IN_FLIGHT_KIND)).map(({ key }) => key)).toEqual(["attempt-1"])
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
    const initial = await recoverProject({ directories, reader, writer })
    expect(initial.sessionIds).toEqual([sessionId])
    expect(initial.degraded).toEqual([])
    expect(store.readInFlight(sessionId, "file.mutation")).toEqual([])
    expect(await owedAtRestart({ directories, reader, writer })).toEqual([])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["file.mutation.settled"] }).map((fact) => fact.payload)).toEqual([
      { mutationId: first.mutationId, outcome: "indeterminate" },
    ])
    expect(store.read({ aggregateId: `session:${sessionId}`, types: ["file.changed", "file.artifact.recorded"] })).toEqual([])
    expect(readFileSync(firstPath, "utf8")).toBe("after")
    expect(existsSync(secondPath)).toBe(false)
    expect(warn.mock.calls).toEqual([[
      "file mutation recovery settled an indeterminate outcome; no change was attributed",
      { sessionId, mutationId: first.mutationId },
    ]])
    warn.mockClear()

    const repeated = await recoverProject({ directories, reader: asAsyncEventReadSurface(store), writer })
    expect(repeated.sessionIds).toEqual([])
    expect(repeated.degraded).toEqual([])
    expect(warn.mock.calls).toEqual([])
  })

  test("startup retires a finalized cell whose result its conversation holds, and does not claim the session again", async () => {
    const { store, reader, writer, manager, directories } = fixture()
    const id = await manager.createChat({ name: "recorded result", initialState: "inactive" })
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
        version: 3, actor: "flywheel", timestamp: Date.now(), payload: { toolUseId: "done", outcome: "ok" } })
      store.putInFlight(id, "finalized-tool-result", `${session.conversationId}:done`, {
        version: 2, conversationId: session.conversationId, toolUseId: "done", toolName: "read", budgetExempt: true, turnBudgetChars: 200_000,
        registrationOrdinal: 0, content: [{ type: "text", text: "output" }], outcome: "ok",
      })
      const recovered = await recoverProject({ directories, reader, writer })
      expect(recovered.sessionIds).toEqual([id])
      expect(recovered.degraded).toEqual([])
      expect(store.readInFlight(id, "finalized-tool-result")).toEqual([])
      expect((await recoverProject({ directories, reader, writer })).sessionIds).toEqual([])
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

    const recovery = await recoverProject({ directories, reader, writer })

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

    const recovery = await recoverProject({ directories, reader, writer })

    expect(recovery.degraded).toEqual([])
    const recorded = async (sessionId: string) => (await readSessionDurationFromReader(reader, sessionId)).accumulatedActiveMs
    expect(await recorded(cut)).toBe(15_000)
    expect(await recorded(idle)).toBe(8_000)

    // A second pass finds no episode after the fold and records nothing more.
    await manager.updateLifecycleState(cut, "active")
    await recoverProject({ directories, reader, writer })
    expect(await recorded(cut)).toBe(15_000)
  })

  test("startup leaves a session of another live process untouched until that owner is gone", async () => {
    const state = laneFixture()
    const { reader, store, manager, directories } = state
    const dead = await cutChat(state, "abandoned")
    const live = await cutChat(state, "other process")
    const record = resolveOwnerPidPath(live.sessionId, directories.projectRoot)
    // A bare PID is the supported owner record from older releases.
    await manager.updateLifecycleState(live.sessionId, "active")
    writeFileSync(record, String(process.ppid))
    expect(isSessionOwnedBy(live.sessionId, directories.projectRoot, process.ppid)).toBe(true)
    const ports = { directories, reader, writer: store }

    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [dead.sessionId], degraded: [] })

    expect(readFileSync(record, "utf8")).toBe(String(process.ppid))
    expect(await manager.read(live.sessionId)).toMatchObject({ lifecycleState: "active" })
    expect(await readChatTurnEnd(reader, live.conversationId)).toMatchObject({ recorded: false })
    removeOwnerPid(live.sessionId, directories.projectRoot)
    expect(await recoverProject(ports, true)).toMatchObject({ sessionIds: expect.arrayContaining([live.sessionId]), degraded: [] })
    expect(isSessionOwnedBy(live.sessionId, directories.projectRoot, process.pid)).toBe(true)
    expect(await readOwedWork(reader, live.sessionId)).toEqual({ kind: "chat", ...live })
  })

  test("startup converts v0.1.7 replacement and capacity rows without changing the wait", async () => {
    const state = laneFixture()
    const { reader, store, manager, directories } = state
    const chat = await cutChat(state, "planned replacement")
    const waiting = await manager.createChat({ name: "capacity wait", initialState: "inactive" })
    const kind = "session.planned_continuation"
    const tree = await tryOpenConversationTree({ ...chat, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      // v0.1.7 used this id prefix for a cut made by planned replacement.
      await tree.appendMessage({ kind: "user", origin: "system", content: "Interrupted by the runtime." }, "itb-paused-runtime-planned-before-update")
    } finally { tree.dispose() }
    await manager.updateLifecycleState(chat.sessionId, "inactive")
    await store.putInFlight(chat.sessionId, kind, chat.sessionId, {
      version: 3, target: { kind: "chat", sessionId: chat.sessionId }, handoffId: "update",
    })
    const wait = { continuesAt: 12_345, unserved: { model: "test/model", reason: "rate_limited" } } as const
    await store.putInFlight(waiting, kind, waiting, { version: 3, target: { kind: "chat", sessionId: waiting }, ...wait })

    const ports = { directories, reader, writer: store }
    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [chat.sessionId], degraded: [] })

    expect(await reader.sessionsWithInFlight(kind)).toEqual([])
    expect(await readOwedWork(reader, chat.sessionId)).toEqual({ kind: "chat", ...chat })
    expect(isSessionOwnedBy(chat.sessionId, directories.projectRoot, process.pid)).toBe(true)
    expect(await readCapacityWait(reader, waiting)).toEqual({ sessionId: waiting, ...wait })
    expect(await readOwedWork(reader, waiting)).toBeUndefined()
    expect((await recoverProject(ports, true)).degraded).toEqual([])
    expect(await readCapacityWait(reader, waiting)).toEqual({ sessionId: waiting, ...wait })
  })

  test("startup finishes an admitted deletion instead of reactivating its legacy handoff", async () => {
    const { reader, store, manager, directories } = laneFixture()
    const id = await manager.createChat({ name: "deleting", initialState: "inactive" })
    const kind = "session.planned_continuation"
    await store.putInFlight(id, kind, id, {
      version: 3, target: { kind: "chat", sessionId: id }, handoffId: "update",
    })
    expect((await manager.admitDeletion(id)).targets).not.toHaveLength(0)

    expect(await recoverProject({ directories, reader, writer: store }, true)).toEqual({ sessionIds: [], degraded: [] })
    expect(await manager.read(id)).toBeNull()
    expect(await reader.readInFlight(id, kind)).toEqual([])
  })

  test.each(["active", "inactive"] as const)("startup repairs a v0.1.7 claim without continuing it (%s)", async (lifecycleState) => {
    const state = laneFixture()
    const { reader, store, manager, directories } = state
    const chat = await cutChat(state, "released recovery claim")
    const kind = "session.recovery_owed"
    // The old worker wrote the claim before deactivating the session.
    await store.putInFlight(chat.sessionId, kind, "recovery", { cause: "crash" })
    if (lifecycleState === "inactive") await manager.updateLifecycleState(chat.sessionId, lifecycleState)

    const ports = { directories, reader, writer: store }
    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [chat.sessionId], degraded: [] })

    expect(await reader.readInFlight(chat.sessionId, kind)).toEqual([])
    expect(await manager.read(chat.sessionId)).toMatchObject({ lifecycleState: "inactive" })
    const turnEnd = await readChatTurnEnd(reader, chat.conversationId)
    expect(turnEnd?.recorded).toBe(true)
    expect(turnEnd?.end).toEqual({ reason: "crash" })
    expect(await readOwedWork(reader, chat.sessionId)).toBeUndefined()
    expect(chatSessionActions("chat", "inactive", turnEnd)).toContain("chat.resume")
    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [], degraded: [] })
  })

  test.skipIf(!POSIX_FAILURE_STAGING)("a process start leaves an active session whose owner record it cannot read active and untouched", async () => {
    const { reader, writer, manager, directories } = fixture()
    const unreadable = await manager.createChat({ name: "unreadable owner", initialState: "active" })
    const ownerRecord = resolveOwnerPidPath(unreadable, directories.projectRoot)
    const recorded = readFileSync(ownerRecord)
    chmodSync(ownerRecord, 0o000)

    const recovery = await recoverProject({ directories, reader, writer })

    expect(recovery.sessionIds).toEqual([])
    expect(await manager.read(unreadable)).toMatchObject({ lifecycleState: "active" })
    chmodSync(ownerRecord, 0o600)
    expect(readFileSync(ownerRecord)).toEqual(recorded)
  })

  test("interrupting an owed turn records the person's interrupt after the crash, even during a tool call", async () => {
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
          aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: Date.now(),
          payload: {
            toolUseId: `${name}-call`, providerCallId: `${name}-call`, providerToolName: "bash", modelRequestId: "request-1", toolName: "bash", input: { command: "sleep 600" }, inputBytes: 24, inputSha256: "bash-input", inputPreview: "sleep 600",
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
    state.gate.owe((await state.open(true)).owed)
    for (const { sessionId } of [interrupted, interruptedInCall]) {
      expect(await state.sessions.request({ kind: "session.interrupt-owed", id: sessionId })).toMatchObject({ value: true })
      expect(await readOwedWork(reader, sessionId)).toBeUndefined()
    }
    await state.gate.settle(state.gate.owed())
    for (const chat of [crashed, crashedInCall]) expect(await readOwedWork(reader, chat.sessionId)).toEqual({ kind: "chat", ...chat })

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
      const metadata = await manager.read(target.sessionId)
      if (!metadata) throw new Error("missing chat")
      const owed = await readOwedWork(reader, target.sessionId)
      const actions = chatSessionActions("chat", metadata.lifecycleState, await readChatTurnEnd(reader, target.conversationId), owed !== undefined)
      expect(actions.includes("chat.resume")).toBe(owed === undefined)
    }

    // The next message finds the turn already ended, so it records no crash over the person's interrupt.
    const next = await tryOpenConversationTree({ ...interruptedInCall, store: asAsyncEventReadSurface(store), writer })
    if (!next) throw new Error("expected conversation tree")
    try {
      await createConversationTreeWriter({ tree: next }).commitUserTurn({ kind: "user", content: "Carry on", origin: "human" })
    } finally { next.dispose() }
    expect(await turnEnds(interruptedInCall)).toEqual([
      expect.stringMatching(/^itb-crash-recovery-/),
      expect.stringMatching(/^itb-paused-person-/),
    ])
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
      aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: 1,
      payload: {
        toolUseId: "ask-1", providerCallId: "ask-1", providerToolName: "ask_user", modelRequestId: "request-1", toolName: "ask_user", input: {}, inputBytes: 2, inputSha256: "ask-input", inputPreview: "{}",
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

    const recovery = await recoverProject({ directories, reader, writer })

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

      if (settlement === "interrupted") await createConversationTreeWriter({ tree }).commitTurnEnd("person")
      expect(await recoverProject({ directories, reader, writer }, true)).toEqual({ sessionIds: [sessionId], degraded: [] })
      const wakes = settlement === "answered" || settlement === "skipped"
      expect(await readOwedWork(reader, sessionId)).toEqual(wakes ? { kind: "chat", sessionId, conversationId } : undefined)
      const branch = await tree.getBranch()
      if (settlement === "interrupted") {
        expect(branch).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ kind: "toolResult", toolUseId: "ask-1" }) }))
        expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      } else if (wakes) {
        // The crash sits after the result; it does not replace the exchange.
        expect(branch.at(-1)?.id).toMatch(/^itb-crash-recovery-/)
        expect(questionExchangeOf(branch.slice(0, -1))).toBe("settled")
      } else expect(questionExchangeOf(branch)).toBe("waiting")
    } finally { tree.dispose() }
  })

  test.each([false, true])("a second crash continues only if the first continuation made progress (%p)", async (madeProgress) => {
    const state = laneFixture()
    const { store, reader, manager, directories } = state
    const chat = await cutChat(state, "two crashes")
    const ports = { directories, reader, writer: store }
    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [chat.sessionId], degraded: [] })
    expect(await readOwedWork(reader, chat.sessionId)).toEqual({ kind: "chat", ...chat })

    const tree = await tryOpenConversationTree({ ...chat, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      await tree.appendMessage({ kind: "user", content: CONTINUATION_MESSAGES.unexpected_exit, origin: "system" })
      if (madeProgress) {
        const result = await tree.appendMessages([
          { kind: "assistant", content: [{ type: "tool_use", name: "read", id: "read-1", input: {} }] },
          { kind: "toolResult", toolUseId: "read-1", content: [{ type: "text", text: "Found it." }] },
        ])
        if (result.kind !== "committed") throw result.cause
      }
    } finally { tree.dispose() }
    expect(await readOwedWork(reader, chat.sessionId)).toBeUndefined()
    removeOwnerPid(chat.sessionId, directories.projectRoot)

    expect(await recoverProject(ports, true)).toEqual({ sessionIds: [chat.sessionId], degraded: [] })

    const session = await manager.read(chat.sessionId)
    expect(session?.lifecycleState).toBe(madeProgress ? "active" : "inactive")
    const turnEnd = await readChatTurnEnd(reader, chat.conversationId)
    expect(turnEnd?.recorded).toBe(true)
    expect(turnEnd?.end).toEqual(madeProgress ? { reason: "crash", recovery: true } : { reason: "crash" })
    const owed = await readOwedWork(reader, chat.sessionId)
    expect(owed).toEqual(madeProgress ? { kind: "chat", ...chat } : undefined)
    if (!madeProgress) expect(chatSessionActions("chat", "inactive", turnEnd)).toContain("chat.resume")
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
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: Date.now(), payload: {
        toolUseId: "teardown", providerCallId: "teardown", providerToolName: "bash", modelRequestId: "request-1", toolName: "bash", input: { command: "make" }, inputBytes: 4, inputSha256: "teardown-input", inputPreview: "make",
        executionMode: "background", traceKind: "tool", childHasOwnViewport: false,
      } })
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "handoff", name: "handoff", input: { summary: "Done." } }] })
      const canonical = await tree.appendMessage({ kind: "toolResult", toolUseId: "handoff", content: [{ type: "text", text: "Accepted." }], isError: false })
      const state = openProjectState({ directories, reader, writer })
      const { owed } = await state.claim(true)
      for (const entry of owed) expect(await state.recover(entry)).toBeNull()

      expect(await tree.getLeafId()).toBe(canonical)
      expect((await readSubagentRuns(reader, sessionId)).at(-1)?.status).toBe("completed")
      expect(await readOwedWork(reader, sessionId)).toBeUndefined()
    } finally { tree.dispose() }
  })
})
