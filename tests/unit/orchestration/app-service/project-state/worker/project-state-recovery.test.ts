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
import { removeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { readSessionDurationFromReader } from "../../../../../../src/orchestration/session/runtime-facts/session-duration-projection.js"
import { POSIX_FAILURE_STAGING } from "../../../../../helpers/posix-failure-staging.js"
import { publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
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

  test("a process start claims only the active sessions whose owner process is gone", async () => {
    const { reader, writer, manager, directories } = fixture()
    // Both were left active; this process still owns the held one, and the
    // abandoned one's owner record is gone the way a killed service leaves it.
    const held = await manager.createChat({ name: "held", initialState: "active" })
    const abandoned = await manager.createChat({ name: "abandoned", initialState: "active" })
    removeOwnerPid(abandoned, directories.projectRoot)

    const recovery = await recoverProject({ directories, reader, writer }, "ownerless")

    expect(recovery.sessionIds).toEqual([abandoned])
    expect(recovery.degraded).toEqual([])
    expect(await manager.read(held)).toMatchObject({ lifecycleState: "active" })
    expect(await manager.read(abandoned)).toMatchObject({ lifecycleState: "inactive" })
  })

  test("a successor recovers an active turn owned by its still-live predecessor", async () => {
    const { reader, writer, manager, directories } = fixture()
    const id = await manager.createChat({ name: "predecessor", initialState: "active" })
    const session = await manager.read(id)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const tree = await tryOpenConversationTree({ sessionId: id, conversationId: session.conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    try {
      const asked = await tree.appendMessages([{ kind: "user", content: "unfinished", origin: "human" }])
      if (asked.kind !== "committed") throw asked.cause
      const deferred = await recoverProject({ directories, reader, writer }, "ownerless")
      expect(deferred.sessionIds).toEqual([])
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

    await recoverProject({ directories, reader, writer }, "closed-generation", [interrupted.sessionId, interruptedInCall.sessionId])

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
})
