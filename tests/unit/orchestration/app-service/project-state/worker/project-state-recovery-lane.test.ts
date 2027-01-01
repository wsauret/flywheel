import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { encodeHolderText, processHolders } from "../../../../../../src/infra/process/process-holder.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile, resolveOwnerPidPath } from "../../../../../../src/infra/platform/files/paths.js"
import { isStorageFailure } from "../../../../../../src/infra/platform/files/system-error.js"
import { openProjectState, owedAtRestart, recoverProject } from "../../../../../helpers/project-recovery.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { countStateRequests, type StateRequest } from "../../../../../helpers/state-requests.js"
import { readChatTurnEnd, readChatTurnEndEvidence } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { turnEndEntryId } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { isSessionOwnedBy, removeOwnerPid, writeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { holdQueuedUserInput, QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { writeCommandHandover } from "../../../../../../src/orchestration/session/command-handover.js"
import { createHistoryCorrection, registerHistoryCorrection } from "../../../../../../src/orchestration/session/conversation/tree/conversation-history-correction-pass.js"
import { createConversationMessageEntry } from "../../../../../../src/orchestration/session/conversation/tree/conversation-message-entry.js"
import { appendBelowWriteGate } from "../../../../../helpers/legacy-conversation-history.js"
import { checkpointFinalizedToolResult } from "../../../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { CHILD_SESSION_DELETION_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/control/children/child-session-deletion.js"
import { publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
import { closeFixtures } from "./_project-state-recovery-fixture.js"
import { cutChat, laneFixture, launchSubagent, serveRecovery } from "./_project-state-recovery-lane-fixture.js"
import { createSessionRecoveryGate } from "../../../../../../src/orchestration/app-service/project-state/worker/session-recovery-gate.js"
import type { ProjectStateOperation } from "../../../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { decodeProjectStateRequest, encodeProjectStateRequest } from "../../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { enqueue } from "../../_project-state-worker-fixture.js"
import { readOwedWork } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { CAPACITY_WAIT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"

afterEach(closeFixtures)

describe("project recovery behind the writer lane", () => {
  test("a process start claims without a write, and the session's next write follows its crash record", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const cut = await cutChat(state, "cut")
    const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })

    const before = store.currentPosition()
    gate.owe((await claim(false)).owed)
    store.writerLane.admitWritesThrough(gate.admission)

    expect(gate.owed()).toEqual([cut.sessionId])
    expect(store.currentPosition()).toBe(before)
    expect(await manager.read(cut.sessionId)).toMatchObject({ lifecycleState: "active" })
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ recorded: false })

    await manager.updateLabel(cut.sessionId, { label: "renamed" }, "user")

    expect(gate.owed()).toEqual([])
    expect(await manager.read(cut.sessionId)).toMatchObject({ lifecycleState: "inactive" })
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ end: { reason: "crash" }, recorded: true })
    const facts = await reader.readSlice({ sessionId: cut.sessionId })
    const positions = (type: string) => facts.facts.flatMap((fact) => !(fact instanceof Error) && fact.type === type ? [fact.position] : [])
    expect(Math.max(...positions("chat.entries.appended"))).toBeLessThan(Math.max(...positions("session.label.updated")))
    expect(await owedAtRestart({ directories, reader, writer: store })).toEqual([])
  })

  test("a start that ends before a claimed session recovers leaves it owed to the next start, once", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const cut = await cutChat(state, "cut before recovery")

    const first = await openProjectState({ directories, reader, writer: store }).claim(false)
    // The first process exits before repair, leaving the original active session.
    const next = openProjectState({ directories, reader, writer: store })
    const second = await next.claim(false)

    expect(first.owed).toEqual([{ sessionId: cut.sessionId }])
    expect(second.owed).toEqual([{ sessionId: cut.sessionId }])
    expect(await next.recover({ sessionId: cut.sessionId })).toBeNull()
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ end: { reason: "crash" }, recorded: true })
    expect((await next.claim(false)).owed).toEqual([])
  })

  test("a process start makes the same reads whatever the project's history", async () => {
    // A start that read each past session's history waited longer with every
    // session the project ever ran (ARCH-SUBSTRATE-032). Only the claim's one fold of the
    // workspace's active-session family returns more facts with more
    // sessions; every other request returns the same facts.
    const isActiveSessionFold = ({ method, query }: StateRequest): boolean =>
      method === "readPage" && query !== undefined && query.aggregateId === undefined && query.aggregatePrefix === undefined && query.sessionId === undefined && (query.types?.includes("session.created") ?? false)
    const claimReads = async (pastSessions: number) => {
      const state = laneFixture()
      const { store, reader, manager } = state
      for (let index = 0; index < pastSessions; index++) {
        const past = await cutChat(state, `past ${index}`)
        await manager.updateLifecycleState(past.sessionId, "inactive")
      }
      await cutChat(state, "cut")
      const counter = countStateRequests(reader)
      const { owed } = await openProjectState({ directories: state.directories, reader: counter.reader, writer: store }).claim(false)
      expect(owed).toHaveLength(1)
      const requests = counter.take()
      expect(requests.filter(isActiveSessionFold)).toHaveLength(1)
      return requests.map((request) => `${request.method} ${request.query?.types?.join(",") ?? ""}${isActiveSessionFold(request) ? "" : ` ${request.facts} facts`}`).sort()
    }
    expect(await claimReads(12)).toEqual(await claimReads(2))
  })

  test("a project start does not read completed workflows", async () => {
    const { directories, manager, reader, store } = laneFixture()
    const parentId = await manager.createChat({ name: "closed parent", initialState: "inactive" })
    const parent = await manager.read(parentId)
    if (parent?.kind !== "chat") throw new Error("expected chat")
    for (const id of ["retained-1", "retained-2"]) {
      await publishTestWorkflow(manager, { id, launchedFrom: { parentSessionId: parentId, conversationId: parent.conversationId, toolUseId: `${id}-call` } })
      await store.append({ aggregateId: `workflow:${id}`, sessionId: id, type: "workflow.completed", version: 1, actor: "flywheel", timestamp: 1, payload: {} })
    }
    const counted = countStateRequests(reader)
    const owners = openProjectState({ directories, reader: counted.reader, writer: store })

    expect((await owners.open(true)).owed).toEqual([])
    expect(counted.take().filter(({ query }) => query?.types?.includes("workflow.run.registered"))).toEqual([])
  })

  test.each([false, true])("startup continues a crash cut only if a service left the project open (%p)", async (continues) => {
    const state = laneFixture()
    const { store, reader, directories, manager } = state
    const chat = await cutChat(state, "unfinished turn")
    expect(await recoverProject({ directories, reader, writer: store }, continues)).toEqual({ sessionIds: [chat.sessionId], degraded: [] })

    expect((await readChatTurnEnd(reader, chat.conversationId))?.end).toEqual(continues ? { reason: "crash", recovery: true } : { reason: "crash" })
    expect(await readOwedWork(reader, chat.sessionId)).toEqual(continues ? { kind: "chat", ...chat } : undefined)
    expect(await manager.read(chat.sessionId)).toMatchObject({ lifecycleState: continues ? "active" : "inactive" })
    expect(isSessionOwnedBy(chat.sessionId, directories.stateDir, process.pid)).toBe(continues)
    expect(await crashRecords(reader, chat.conversationId)).toHaveLength(1)
  })

  const own = processHolders.own()
  const recoveryCases = [
    { boot: "same", assistantSaved: true },
    { boot: "missing", assistantSaved: true },
    ...(own?.boot ? [{ boot: "another", assistantSaved: true }, { boot: "another", assistantSaved: false }] : []),
  ]
  test.each(recoveryCases)("automatic recovery reports a reboot only with proof: $boot boot, assistant saved: $assistantSaved", async ({ boot, assistantSaved }) => {
    const state = laneFixture()
    const { directories, reader, store } = state
    const { sessionId, conversationId } = await cutChat(state, "shell calls")
    if (boot !== "missing") {
      const prior = boot === "another" ? { v: 1, start: "1", boot: "0".repeat(32) } as const : own
      writeFileSync(resolveOwnerPidPath(sessionId, directories.stateDir), encodeHolderText(2 ** 30, prior))
    }
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    const facts = createSessionFactWriter({ sessionId, writer: store })
    try {
      const command = { toolUseId: "bg", processId: "bash-bg-lost", description: "make docs", startedAtMs: 1, state: "running" } as const
      await facts.record({ type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, owner: "host" } })
      await facts.record({ type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, owner: "host", watch: true, toolUseId: "watch", processId: "bash-bg-watch", description: "make watch" } })
      await facts.record({ type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, toolUseId: "cloud", processId: "bash-bg-cloud", description: "make remote" } })
      await facts.record({ type: "model.requested", version: 6, actor: "flywheel", payload: {
        requestId: "request", identity: { providerSessionKey: conversationId, conversationId }, turn: 1,
        model: "test-model", accessProvider: "openai_api", modelFamily: "openai", interactionProfileId: "default",
      } })
      const input = { command: "make all", summary: "Build targets" }
      await facts.record({ type: "tool.input.completed", version: 2, actor: "agent", payload: {
        toolUseId: "build", providerCallId: "build", providerToolName: "bash", modelRequestId: "request", toolName: "bash", input,
        inputBytes: JSON.stringify(input).length, inputSha256: "input", inputPreview: JSON.stringify(input), executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      } })
      if (assistantSaved) await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", name: "bash", id: "build", input }] })
      expect(await recoverProject({ directories, reader, writer: store }, true)).toEqual({ sessionIds: [sessionId], degraded: [] })
      expect(await readOwedWork(reader, sessionId)).toEqual({ kind: "chat", sessionId, conversationId })
      const notices = (await tree.getBranch()).flatMap((entry) => entry.kind === "message" && entry.message.kind === "user" && entry.message.origin === "system" ? [String(entry.message.content)] : [])
      if (boot === "another") {
        expect(notices).toContainEqual(expect.stringMatching(/reboot.*unconfirmed.*make all/i))
        expect(notices).toContainEqual(expect.stringMatching(/make docs[\s\S]*interrupted[\s\S]*reboot/i))
        expect(notices).toContainEqual(expect.stringMatching(/make watch[\s\S]*interrupted[\s\S]*reboot/i))
        expect(notices.join(" ")).not.toMatch(/make remote|memory limit/i)
      } else {
        expect(notices.join(" ")).toContain("exited before the turn finished")
        expect(notices.join(" ")).not.toMatch(/reboot/i)
      }
    } finally { tree.dispose(); facts.dispose() }
  })

  test("a restarted claim preserves the wait deadline and does not revive an older crash record", async () => {
    const state = laneFixture()
    const { store, reader, directories, manager } = state
    const waiting = await cutChat(state, "waiting for process")
    const old = await cutChat(state, "already interrupted by an earlier build")
    const tree = await tryOpenConversationTree({ ...waiting, store: reader, writer: store })
    if (!tree) throw new Error("missing waiting tree")
    let deadlineMs: number
    try {
      const result = await tree.appendMessages([
        { kind: "assistant", content: [{ type: "tool_use", name: "process", id: "wait", input: { action: "wait", soft_timeout: 180 } }] },
        { kind: "toolResult", toolUseId: "wait", content: [{ type: "text", text: "Waiting." }] },
      ])
      if (result.kind !== "committed") throw result.cause
      const finished = (await tree.getBranch()).at(-1)
      if (!finished) throw new Error("missing result")
      deadlineMs = Date.parse(finished.timestamp) + 180_000
    } finally { tree.dispose() }
    const oldTree = await tryOpenConversationTree({ ...old, store: reader, writer: store })
    if (!oldTree) throw new Error("missing interrupted tree")
    try {
      await oldTree.appendMessage({ kind: "user", content: "Stopped", origin: "system" }, turnEndEntryId({ reason: "crash" }, "earlier"))
    } finally { oldTree.dispose() }

    const ports = { directories, reader, writer: store }
    expect((await openProjectState(ports).open(true)).owed.map(({ sessionId }) => sessionId).toSorted()).toEqual([waiting.sessionId, old.sessionId].toSorted())
    expect((await recoverProject(ports, true)).degraded).toEqual([])

    expect(await readOwedWork(reader, waiting.sessionId)).toEqual({ kind: "chat", ...waiting })
    expect((await readChatTurnEndEvidence(reader, waiting.conversationId, { restoreWait: true }))?.restoredWait).toEqual({
      expiry: { seconds: 180, deadlineMs }, replyWaitIds: [], recovery: true,
    })
    expect(await readOwedWork(reader, old.sessionId)).toBeUndefined()
    expect(await manager.read(old.sessionId)).toMatchObject({ lifecycleState: "inactive" })
    expect(await crashRecords(reader, old.conversationId)).toHaveLength(1)
  })

  test("a lost launch reply recovers its recorded outcome and the full child notice once, before follow-up", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const parent = await cutChat(state, "parent")
    const child = await launchSubagent(state, parent, "review-child", "reply lost")
    const { gate, claim, projectionReader } = openProjectState({ directories, reader, writer: store })
    gate.owe((await claim(false)).owed)
    store.writerLane.admitWritesThrough(gate.admission)
    const tree = await tryOpenConversationTree({ ...parent, store: projectionReader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      await Promise.all([gate.settle([parent.sessionId]), projectionReader.aggregateSeq(`session:${parent.sessionId}`)])
      await tree.appendMessage({ kind: "user", content: "Continue.", origin: "human" })
      const branch = await tree.getBranch()
      const replies = branch.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(replies).toHaveLength(1)
      expect(replies[0]?.toolUseId).toBe(child.toolUseId)
      expect(replies[0]?.interrupted).not.toBe(true)
      const text = replies[0]?.content[0]
      if (text?.type !== "text") throw new Error("missing recovered reply")
      expect(text.text).toContain("ok")
      expect(text.text).toContain("launch reply")
      expect(text.text).not.toContain("Reviewed.")
      expect(branch.filter((entry) => entry.kind === "message" && entry.message.kind === "user" && typeof entry.message.content === "string" && entry.message.content.includes("full-tail"))).toHaveLength(1)
      expect(await crashRecords(reader, parent.conversationId)).toHaveLength(1)
      expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
      expect(await reader.readInFlight(parent.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    } finally { tree.dispose() }
  })

  test("deferred repair takes a command handover, checks historical damage, then delivers held messages in acceptance order", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const { sessionId, conversationId } = await cutChat(state, "command")
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      const toolUseId = "command"
      const assistantId = await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", name: "read", id: "older", input: {} }] })
      const result = { kind: "toolResult" as const, toolUseId: "older", content: [{ type: "text" as const, text: "Found." }] }
      const gap = `<conversationHistoryGap reason="orphan tool results">${JSON.stringify([result])}</conversationHistoryGap>`
      await appendBelowWriteGate(store, { sessionId, conversationId }, [
        createConversationMessageEntry({ kind: "user", origin: "system", content: gap }, "gap", assistantId, new Date().toISOString()),
        createConversationMessageEntry({ kind: "assistant", content: [{ type: "tool_use", name: "bash", id: toolUseId, input: {} }] }, "new", "gap", new Date().toISOString()),
      ])
      await store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: 1,
        payload: { toolUseId, providerCallId: toolUseId, providerToolName: "bash", modelRequestId: "request-1", toolName: "bash", input: {}, inputBytes: 2, inputSha256: "input", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
      })
      await writeCommandHandover({ reader, writer: store, row: {
        sessionId, conversationId, toolUseId, processId: "bash-bg-00000001",
        description: "build", logPath: "/p/cmd.log", recordPath: "/p/cmd.outcome.json", channel: "/serve/h-1.sock",
        token: "owned:1", pid: process.pid, startedAtMs: 1, kept: true,
      } })
      for (const key of ["z", "a"]) await holdQueuedUserInput(store, sessionId, { target: "conversation", conversationId }, key, key)
      const { gate, projectionReader, sessions } = openProjectState({ directories, reader, writer: store })
      registerHistoryCorrection(projectionReader, createHistoryCorrection({ dbFile: resolveEventStoreDbFile(directories.stateDir), store: projectionReader, writer: store }))
      store.writerLane.admitWritesThrough(gate.admission)
      await sessions.request({ kind: "session.defer-recovery", id: sessionId, conversationId, owner: "gone" })
      expect(await reader.readInFlight(sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toHaveLength(2)
      await Promise.all([projectionReader.aggregateSeq(`session:${sessionId}`), gate.settle([sessionId])])
      const branch = await tree.getBranch()
      const replies = branch.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(replies[0]).toEqual(result)
      expect(replies[1]).toMatchObject({ toolUseId, content: [{ type: "text", text: expect.stringContaining("bash-bg-00000001") }] })
      expect(replies[1]?.interrupted).not.toBe(true)
      expect(branch.slice(-2).map((entry) => entry.id)).toEqual(["z", "a"])
      expect(await resultsOf(reader, sessionId, toolUseId)).toEqual([])
      expect(await reader.readInFlight(sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toEqual([])
      expect(await crashRecords(reader, conversationId)).toHaveLength(1)
    } finally { tree.dispose() }
  })

  test("repair rechecks the owner and leaves a session another process took after the claim untouched", async () => {
    const state = laneFixture()
    const { store, reader, directories, manager } = state
    const cut = await cutChat(state, "late owner")
    const { gate, open } = openProjectState({ directories, reader, writer: store })
    gate.owe((await open(true)).owed)
    expect(gate.owed()).toEqual([cut.sessionId])
    await manager.updateLifecycleState(cut.sessionId, "active")
    const path = resolveOwnerPidPath(cut.sessionId, directories.stateDir)
    writeFileSync(path, String(process.ppid))
    expect(isSessionOwnedBy(cut.sessionId, directories.stateDir, process.ppid)).toBe(true)
    store.writerLane.admitWritesThrough(gate.admission)

    await gate.settle([cut.sessionId])

    expect(gate.owed()).toEqual([])
    expect(await manager.read(cut.sessionId)).toMatchObject({ lifecycleState: "active" })
    expect(await crashRecords(reader, cut.conversationId)).toEqual([])
    expect(isSessionOwnedBy(cut.sessionId, directories.stateDir, process.ppid)).toBe(true)
  })

  test("repair restores a result that landed after the claim without reissuing the tool", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const cut = await cutChat(state, "late result")
    const tree = await tryOpenConversationTree({ ...cut, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    const facts = createSessionFactWriter({ sessionId: cut.sessionId, writer: store })
    try {
      const toolUseId = "late-call"
      await facts.record({
        type: "tool.input.completed", version: 2, actor: "agent",
        payload: { toolUseId, providerCallId: toolUseId, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "input", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
      })
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "read", input: {} }] })
      const counter = countStateRequests(reader)
      const { gate, open } = openProjectState({ directories, reader: counter.reader, writer: store })
      gate.owe((await open(true)).owed)
      await checkpointFinalizedToolResult(facts, {
        conversationId: cut.conversationId, toolUseId, toolName: "read", registrationOrdinal: 0, budgetExempt: true, turnBudgetChars: 16_000,
        content: [{ type: "text", text: "Late result" }], outcome: "ok",
      })
      store.writerLane.admitWritesThrough(gate.admission)
      await gate.settle([cut.sessionId])
      const replies = (await tree.getBranch()).flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(replies).toEqual([{ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Late result" }] }])
      expect(await resultsOf(reader, cut.sessionId, toolUseId)).toHaveLength(1)
      expect(await crashRecords(reader, cut.conversationId)).toHaveLength(1)
      expect(await readOwedWork(reader, cut.sessionId)).toEqual({ kind: "chat", ...cut })
      expect(counter.take().filter(({ method, query }) => method === "readSlice" && query?.types?.includes("tool.execution_output.recorded")).map(({ query }) => query?.toolUseIds)).toEqual([[toolUseId]])
    } finally { tree.dispose(); facts.dispose() }
  })

  /** A cut chat that launched a subagent, whose child completed after the
   *  chat's owner died: its recovery publishes the child's completion. */
  async function cutSubagentParent(fixtureState: ReturnType<typeof laneFixture>) {
    const cut = await cutChat(fixtureState, "subagent parent")
    const child = await launchSubagent(fixtureState, cut, "subagent-child", "completes")
    await fixtureState.manager.updateLifecycleState(child.sessionId, "inactive")
    return cut
  }

  /** How many times each fold read its history from the first position,
   *  keyed by the aggregate or session it names and the fact types it reads. */
  function foldsFromStart(requests: readonly StateRequest[]): Map<string, number> {
    const folds = new Map<string, number>()
    for (const request of requests) {
      if (request.method !== "readPage" || request.args[2] !== 0) continue
      const scope = request.query?.aggregateId ?? request.query?.aggregatePrefix ?? (request.query?.sessionId === undefined ? "workspace" : `session-scoped ${request.query.sessionId}`)
      const key = `${scope} ${request.query?.types?.join(",") ?? "all"}`
      folds.set(key, (folds.get(key) ?? 0) + 1)
    }
    return folds
  }

  test("one Worker lifetime folds each session family and each conversation from its start once, whatever the session count", async () => {
    const lifetime = async (pastSessions: number) => {
      const state = laneFixture()
      const { store, manager: seedManager, directories } = state
      for (let index = 0; index < pastSessions; index++) await seedManager.createChat({ name: `past ${index}`, initialState: "inactive" })
      const cut = await cutSubagentParent(state)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const { gate, projectionReader, manager, claim } = openProjectState({ directories, reader: counter.reader, writer: store })
      gate.owe((await claim(false)).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed()).toEqual([cut.sessionId])
      await gate.settle([cut.sessionId])
      // Recovery published the child's completion into the parent's conversation.
      expect(JSON.stringify(store.read({ aggregateId: `conversation:${cut.conversationId}` }).map((fact) => fact.payload))).toContain("subagent-completions:subagent-child-run")
      // A later owner in the same Worker opens the recovered conversation.
      const reopened = await tryOpenConversationTree({ ...cut, store: projectionReader, writer: store })
      reopened?.dispose()
      await manager.listActive()
      const started = foldsFromStart(counter.take())
      // A generation close claims again over the same reader.
      await claim(true)
      await claim(true)
      const refolded = [...foldsFromStart(counter.take()).keys()].filter((key) => started.has(key))
      return { started, refolded }
    }
    const foldCounts: number[] = []
    for (const pastSessions of [3, 30]) {
      const { started, refolded } = await lifetime(pastSessions)
      expect([...started].filter(([, folds]) => folds > 1)).toEqual([])
      expect(started.get("workspace session.created,session.ownership.adopted,session.deleted")).toBe(1)
      expect(refolded).toEqual([])
      foldCounts.push(started.size)
    }
    // No past session is folded at all.
    expect(foldCounts[1]).toBe(foldCounts[0])
  })

  /** The store positions of the crash records a recovery appended to a conversation. */
  async function crashRecords(reader: ReturnType<typeof laneFixture>["reader"], conversationId: string): Promise<number[]> {
    const facts = await reader.readSlice({ aggregateId: `conversation:${conversationId}`, types: ["chat.entries.appended"] })
    return facts.facts.flatMap((fact) => !(fact instanceof Error) && JSON.stringify(fact.payload).includes(`"id":"itb-crash-`) ? [fact.position] : [])
  }

  /** The results recorded for one call in a session. */
  async function resultsOf(reader: ReturnType<typeof laneFixture>["reader"], sessionId: string, toolUseId: string) {
    const facts = await reader.readSlice({ aggregateId: `session:${sessionId}` })
    return facts.facts.filter((fact) => !(fact instanceof Error) && fact.type === "tool.result.recorded" && JSON.stringify(fact.payload).includes(toolUseId))
  }

  /** A session that stays active after its owner died, as a child does that a
   *  client tab shows until the process crashes. */
  async function leftActive(fixtureState: ReturnType<typeof laneFixture>, sessionId: string) {
    await fixtureState.manager.updateLifecycleState(sessionId, "active")
    removeOwnerPid(sessionId, fixtureState.directories.stateDir)
  }

  for (const first of ["the child settles", "a write reaches the parent"] as const) {
    test(`a cut chat and its completed subagent both owe recovery, and each recovers once when ${first} first`, async () => {
      const state = laneFixture()
      const { store, reader, directories } = state
      const cut = await cutChat(state, "subagent parent")
      const child = await launchSubagent(state, cut, "subagent-child", "completes")
      await leftActive(state, child.sessionId)
      const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })
      gate.owe((await claim(false)).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed().toSorted()).toEqual([cut.sessionId, child.sessionId].toSorted())

      if (first === "the child settles") await gate.settle([child.sessionId])
      else await manager.updateLabel(cut.sessionId, { label: "renamed" }, "user")
      await gate.settle([cut.sessionId, child.sessionId])

      expect(gate.owed()).toEqual([])
      const crash = await crashRecords(reader, cut.conversationId)
      expect(crash).toHaveLength(1)
      expect(await resultsOf(reader, cut.sessionId, child.toolUseId)).toHaveLength(1)
      const labels = (await reader.readSlice({ aggregateId: `session:${cut.sessionId}`, types: ["session.label.updated"] })).facts.flatMap((fact) => fact instanceof Error ? [] : [fact.position])
      // The write that reached the parent first lands after its crash record.
      expect(labels).toHaveLength(first === "a write reaches the parent" ? 1 : 0)
      for (const position of labels) expect(position).toBeGreaterThan(crash[0] ?? Infinity)
      expect(await owedAtRestart({ directories, reader, writer: store })).toEqual([])
    })
  }

  test("a cut chat, its cut subagent, and that subagent's completed subagent all owe recovery, and each recovers once", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const grandparent = await cutChat(state, "grandparent")
    const parent = await launchSubagent(state, grandparent, "subagent-parent", "is cut")
    const tree = await tryOpenConversationTree({ sessionId: parent.sessionId, conversationId: parent.conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      const asked = await tree.appendMessages([{ kind: "user", content: "review", origin: "human" }])
      if (asked.kind !== "committed") throw asked.cause
    } finally { tree.dispose() }
    const child = await launchSubagent(state, parent, "subagent-child", "completes")
    await leftActive(state, parent.sessionId)
    await leftActive(state, child.sessionId)
    const { gate, claim } = openProjectState({ directories, reader, writer: store })
    gate.owe((await claim(false)).owed)
    store.writerLane.admitWritesThrough(gate.admission)
    expect(gate.owed()).toHaveLength(3)

    await gate.settle([child.sessionId])
    await gate.settle([grandparent.sessionId, parent.sessionId])

    expect(gate.owed()).toEqual([])
    expect(await crashRecords(reader, grandparent.conversationId)).toHaveLength(1)
    expect(await crashRecords(reader, parent.conversationId)).toHaveLength(1)
    expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
  })

  test("a fenced cut replaces a deferred idle repair and stays owed after a failed write", async () => {
    const state = laneFixture()
    const { directories, reader, store } = state
    const { gate, claim, sessions, manager } = openProjectState({ directories, reader, writer: store })
    const cut = await cutChat(state, "pending repair")
    writeOwnerPid(cut.sessionId, directories.stateDir)
    const tree = await tryOpenConversationTree({ ...cut, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "unfinished", name: "read", input: {} }] })
      await holdQueuedUserInput(store, cut.sessionId, { target: "conversation", conversationId: cut.conversationId }, "keep the notes", "next-input")
    } finally { tree.dispose() }
    store.writerLane.admitWritesThrough(gate.admission)
    const append = store.appendBatchGuarded
    let writable = false
    using _writeFailure = spyOn(store, "appendBatchGuarded").mockImplementation(async (facts) => {
      if (!writable && facts.some(({ aggregateId }) => aggregateId === `conversation:${cut.conversationId}`)) throw new Error("database is locked")
      return append(facts)
    })
    const request = decodeProjectStateRequest(encodeProjectStateRequest({ id: 1, lane: "control", operation: { kind: "session.control", command: { kind: "session.settle-recovery", ids: [cut.sessionId] } } }))
    if (!request) throw new Error("recovery readiness request did not decode")
    const service = serveRecovery(state, gate, async () => { gate.owe((await claim(true)).owed) })
    const cutGeneration = { projectId: "p", generation: 1 }
    try {
      await sessions.request({ kind: "session.defer-recovery", id: cut.sessionId, conversationId: cut.conversationId, owner: "idle" })
      expect(await enqueue(service, "execution", { kind: "generation.admit", ...cutGeneration })).toEqual({ kind: "ok" })
      expect(await enqueue(service, "execution", { kind: "generation.close", ...cutGeneration })).toEqual({ kind: "ok" })
      expect(await enqueue(service, "execution", { kind: "generation.recover", ...cutGeneration }))
        .toEqual({ kind: "ok" })
      const attempt = await enqueue(service, request.lane, request.operation)
      if (attempt.kind !== "failed") throw new Error(`expected failed repair, got ${attempt.kind}`)
      expect(isStorageFailure(attempt.error)).toBe(true)
      expect(gate.owed()).toEqual([cut.sessionId])
      expect(await manager.read(cut.sessionId)).toMatchObject({ lifecycleState: "active" })
      expect(await crashRecords(reader, cut.conversationId)).toEqual([])
      expect(await enqueue(service, "execution", { kind: "generation.admit", projectId: "p", generation: 2 })).toEqual({ kind: "ok" })
      writable = true
      expect(await enqueue(service, request.lane, request.operation)).toEqual({ kind: "session-result", result: { kind: "session.settle-recovery.result" } })
    } finally { await service.close() }
    expect(await crashRecords(reader, cut.conversationId)).toHaveLength(1)
    expect(await readOwedWork(reader, cut.sessionId)).toEqual({ kind: "chat", ...cut })
    expect(await reader.readInFlight(cut.sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toEqual([])
    const repaired = await tryOpenConversationTree({ ...cut, store: reader, writer: store })
    if (!repaired) throw new Error("missing repaired conversation")
    try {
      expect((await repaired.getBranch()).slice(-3)).toMatchObject([
        { message: { kind: "toolResult", toolUseId: "unfinished", interrupted: true } },
        { id: "next-input", message: { kind: "user", content: "keep the notes", origin: "human" } },
        { id: expect.stringMatching(/^itb-crash-recovery-/) },
      ])
    } finally { repaired.dispose() }
  })

  test("a passive capacity query does not join repairs ahead of foreground admission", async () => {
    const state = laneFixture()
    const releaseFirst = Promise.withResolvers<void>()
    const order: string[] = []
    const gate = createSessionRecoveryGate(async ({ sessionId }) => {
      if (sessionId === "first") await releaseFirst.promise
      order.push(sessionId)
    })
    gate.owe([{ sessionId: "first" }, { sessionId: "second" }])
    const service = serveRecovery(state, gate)
    try {
      const read = enqueue(service, "control", { kind: "in-flight.sessions", inFlightKind: CAPACITY_WAIT_IN_FLIGHT_KIND }).then((result) => {
        order.push("read")
        return result
      })
      const foreground = enqueue(service, "execution", { kind: "generation.admit", projectId: "p", generation: 1 }).then((result) => {
        order.push("admit")
        return result
      })
      releaseFirst.resolve()
      expect(await read).toEqual({ kind: "session-ids", sessionIds: [] })
      expect(await foreground).toEqual({ kind: "ok" })
    } finally {
      releaseFirst.resolve()
      await service.close()
    }
    expect(order).toEqual(["first", "read", "admit", "second"])
  })

  test("a failed repair stays owed and an unrelated repair can settle", async () => {
    let canWrite = false
    const repaired: string[] = []
    const gate = createSessionRecoveryGate(async ({ sessionId }) => {
      if (sessionId === "retry" && !canWrite) throw new Error("database is locked")
      repaired.push(sessionId)
    })
    gate.owe(["retry", "sibling"].map((sessionId) => ({ sessionId })))

    const failed = gate.settle(["retry"])
    const sibling = gate.settle(["sibling"])
    await expect(failed).rejects.toThrow("database is locked")
    await sibling
    expect(gate.owed()).toEqual(["retry"])
    expect(repaired).toEqual(["sibling"])

    canWrite = true
    await gate.settle(["retry"])
    expect(gate.owed()).toEqual([])
    expect(repaired).toEqual(["sibling", "retry"])
  })

  test("background repairs run one at a time behind client work, a write to an owed session repairs it first, and every owed session repairs once", async () => {
    // A start queued every owed repair ahead of new work, so an executor's
    // generation admit waited for all of them (ARCH-SUBSTRATE-032).
    const state = laneFixture()
    const order: string[] = []
    const gate = createSessionRecoveryGate(async ({ sessionId }) => {
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      order.push(`repaired ${sessionId}`)
    })
    state.store.writerLane.admitWritesThrough(gate.admission)
    const owed = Array.from({ length: 8 }, (_, index) => `owed-${index}`)
    gate.owe(owed.map((sessionId) => ({ sessionId })))
    const service = serveRecovery(state, gate)
    const served = async (label: string, operation: ProjectStateOperation) => { order.push(`${label} ${(await enqueue(service, "execution", operation)).kind}`) }
    const write = (sessionId: string): ProjectStateOperation => ({ kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId, events: [], inFlight: [{ op: "put", kind: "probe", key: "k", payload: {} }] } } })
    await Promise.all([
      served("admit", { kind: "generation.admit", projectId: "p", generation: 1 }),
      served("write other", write("other")),
      served("write owed-7", write("owed-7")),
    ])
    await service.close()

    // The repair that started with the service finishes first; client work then
    // waits for no other background repair.
    expect(order.slice(0, 5)).toEqual(["repaired owed-0", "admit ok", "write other stored", "repaired owed-7", "write owed-7 stored"])
    expect(order.filter((entry) => entry.startsWith("repaired ")).toSorted()).toEqual(owed.map((sessionId) => `repaired ${sessionId}`).toSorted())
    expect(gate.owed()).toEqual([])
  })

  for (const owing of ["the parent", "its subagent child"] as const) {
    test(`a generation close finishes a retained deletion of a workflow child while ${owing} owes recovery, which runs once`, async () => {
      const state = laneFixture()
      const { store, reader, directories } = state
      const parent = await cutChat(state, "workflow parent")
      const child = await launchSubagent(state, parent, "subagent-child", "completes")
      if (owing === "the parent") {
        await state.manager.updateLifecycleState(child.sessionId, "inactive")
      } else {
        await state.manager.updateLifecycleState(parent.sessionId, "inactive")
        await leftActive(state, child.sessionId)
      }
      await publishTestWorkflow(state.manager, { id: "workflow-child", launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId: "workflow-call" } })
      const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })
      gate.owe((await claim(false)).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed()).toEqual([owing === "the parent" ? parent.sessionId : child.sessionId])
      await manager.admitDeletion("workflow-child")

      expect((await claim(true)).degraded).toEqual([])

      expect(await reader.readInFlight("workflow-child", CHILD_SESSION_DELETION_IN_FLIGHT_KIND)).toEqual([])
      expect(gate.owed()).toEqual([])
      expect(await crashRecords(reader, parent.conversationId)).toHaveLength(owing === "the parent" ? 1 : 0)
      expect(await crashRecords(reader, child.conversationId)).toHaveLength(owing === "the parent" ? 0 : 1)
      expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
    })
  }
})
