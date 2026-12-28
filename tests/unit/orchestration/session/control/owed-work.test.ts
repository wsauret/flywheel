import { afterEach, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type EventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { workflowRunOwner, workflowRunReader } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { buildSubagentCompleted, buildSubagentPaused } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { putCapacityWait, readCapacityWait } from "../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { readChatTurnEnd } from "../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { putHostedWorkflow } from "../../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { awaitOwedChildren, awaitsContinuation, interruptOwedWork, listOwedWork, readOwedWork } from "../../../../../src/orchestration/session/control/owed-work.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { CONTINUATION_MESSAGES } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { buildSessionChildLinkedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { workflowMembershipReader } from "../../../../../src/orchestration/session/metadata/workflow-membership.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { registerTestChildRun } from "../../../../helpers/live-child-run.js"
import { recoverProject } from "../../../../helpers/project-recovery.js"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../_session-manager-fixtures.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

afterEach(cleanupTmpRoot)

function fixture() {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const manager = createSessionManager({ ...deps, writer })
  return { root, store, reader, writer, manager }
}

/** The project's writer, with every event of its single and guarded batch appends listed in `events`. */
function recorded(writer: AsyncEventWriter) {
  const events: EventStoreAppend[] = []
  return {
    events,
    writer: {
      ...writer,
      append: (event) => { events.push(event); return writer.append(event) },
      appendBatchGuarded: (batch) => { events.push(...batch); return writer.appendBatchGuarded(batch) },
    } satisfies AsyncEventWriter,
  }
}

type Project = ReturnType<typeof fixture>
type Tree = NonNullable<Awaited<ReturnType<typeof tryOpenConversationTree>>>

async function withConversation(project: Project, sessionId: string, write: (tree: Tree) => Promise<void>) {
  const session = await project.manager.read(sessionId)
  if (!session) throw new Error(`No conversation for ${sessionId}`)
  const tree = await tryOpenConversationTree({ store: project.reader, writer: project.writer, sessionId, conversationId: session.conversationId })
  if (!tree) throw new Error(`No conversation tree for ${sessionId}`)
  try { await write(tree) } finally { tree.dispose() }
}

const prompt = (tree: Tree) => tree.appendMessage({ kind: "user", origin: "human", content: "Investigate." })
const cut = (tree: Tree, by: "exit" | "person") => createConversationTreeWriter({ tree }).commitTurnEnd(by)

test("a chat is owed continuation only while active and still at an automatic cut", async () => {
  const project = fixture()
  const { manager, reader, writer } = project
  const cases = [
    ["idle", async () => {}, false],
    ["finished", async (tree: Tree) => {
      await prompt(tree)
      await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: "Done." }] })
    }, false],
    ["exit", async (tree: Tree) => { await prompt(tree); await cut(tree, "exit") }, true],
    ["repaired-crash", async (tree: Tree) => {
      await prompt(tree)
      await tree.recordInterruptedTurn({ ownerDead: true, recovery: "session" })
    }, true],
    ["older-crash", async (tree: Tree) => {
      await prompt(tree)
      await tree.recordInterruptedTurn({ ownerDead: true })
    }, false],
    ["interrupted", async (tree: Tree) => { await prompt(tree); await cut(tree, "exit"); await cut(tree, "person") }, false],
    ["continued", async (tree: Tree) => {
      await prompt(tree)
      await cut(tree, "exit")
      await tree.appendMessage({ kind: "user", origin: "system", content: CONTINUATION_MESSAGES.resumed })
    }, false],
    ["question", async (tree: Tree) => {
      await prompt(tree)
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "ask", name: "ask_user", input: {} }] })
      await tree.recordInterruptedTurn({ ownerDead: true, recovery: "session" })
    }, false],
    ["capacity", async (tree: Tree) => {
      await prompt(tree)
      await cut(tree, "exit")
      await putCapacityWait(writer, { sessionId: "capacity", continuesAt: 500 })
    }, false],
  ] as const
  for (const [id, write, owed] of cases) {
    const conversationId = `${id}-conversation`
    await manager.createChat({ id, name: id, conversationId, initialState: "active" })
    await withConversation(project, id, write)
    expect(await readOwedWork(reader, id)).toEqual(owed ? { kind: "chat", sessionId: id, conversationId } : undefined)
  }
  expect(await awaitsContinuation(reader, "capacity")).toBe(true)
  expect(await listOwedWork(reader, async () => {})).toEqual({
    owed: [
      { kind: "chat", sessionId: "exit", conversationId: "exit-conversation" },
      { kind: "chat", sessionId: "repaired-crash", conversationId: "repaired-crash-conversation" },
    ],
    unread: [],
  })
  await manager.updateLifecycleState("exit", "inactive")
  expect(await readOwedWork(reader, "exit")).toBeUndefined()
})

test("an active subagent at an exit cut is owed continuation only for a created or paused latest run", async () => {
  const project = fixture()
  const { reader, writer, manager, root } = project
  await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
  await publishTestSubagent(manager, root, "child", "parent")
  await withConversation(project, "child", async (tree) => { await cut(tree, "exit") })
  const owed = { kind: "subagent", sessionId: "child", conversationId: "child-conversation" } as const
  expect(await readOwedWork(reader, "child")).toEqual(owed)
  await writer.append(prepareSessionFactAppend("child", buildSubagentPaused({ childRunId: "child-run", pausedBy: "runtime" })))
  expect(await readOwedWork(reader, "child")).toEqual(owed)
  await writer.append(prepareSessionFactAppend("child", buildSubagentCompleted({
    childRunId: "child-run", status: "stopped", isError: false, content: "Stopped.", durationMs: 10,
  })))
  expect(await readOwedWork(reader, "child")).toBeUndefined()
})

test("a workflow between attempts needs its host only when the exit left a hosted record and no whole-run cut", async () => {
  const { reader, writer, manager } = fixture()
  const launchedFrom = { parentSessionId: "parent", conversationId: "parent-conversation", workflowDefinitionId: "fixture-workflow", toolUseId: "launch" }
  await manager.createChat({ id: launchedFrom.parentSessionId, conversationId: launchedFrom.conversationId, name: "Parent", initialState: "inactive" })
  const workflowId = await publishTestWorkflow(manager, { id: "flow", launchedFrom })
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
  await putHostedWorkflow(writer, workflowId)
  expect(await readOwedWork(reader, workflowId)).toEqual({ kind: "workflow", workflowId })
  const settled: string[][] = []
  expect(await listOwedWork(reader, async (ids) => { settled.push([...ids]) })).toEqual({
    owed: [{ kind: "workflow", workflowId }], unread: [],
  })
  expect(settled).toEqual([[workflowId]])
  // A crash can land after the cut commits but before the host drops its record.
  await writer.append(workflowRunOwner().cut(workflowId, { by: "person", timestamp: Date.now() }))
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
  // A cut that holds only the agents that have not started leaves nothing to host here.
  await writer.append(workflowRunOwner().cut(workflowId, { by: "person", timestamp: Date.now(), scope: "unstarted" }))
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
  await writer.append(workflowRunOwner().cut(workflowId, null))
  expect(await readOwedWork(reader, workflowId)).toEqual({ kind: "workflow", workflowId })
})

test("a run whose interrupt holds only the agents that have not started is owed the agent that an exit cut", async () => {
  const project = fixture()
  const { manager, reader, writer, store } = project
  const workflowId = await publishTestWorkflow(manager, { id: "flow" })
  const sessionId = await startTestWorkflowMember(manager, store, workflowId)
  await withConversation(project, sessionId, async (tree) => { await prompt(tree); await cut(tree, "exit") })
  await putHostedWorkflow(writer, workflowId)
  await writer.append(workflowRunOwner().cut(workflowId, { by: "person", timestamp: 1 }))
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
  await writer.append(workflowRunOwner().cut(workflowId, { by: "person", timestamp: 1, scope: "unstarted" }))
  expect(await readOwedWork(reader, workflowId)).toEqual({ kind: "workflow", workflowId })
  // An Interrupt of the whole run takes that continuation back.
  expect(await interruptOwedWork({ reader, writer, manager, id: workflowId, by: "person" })).toBe(true)
  expect(await workflowRunReader(reader).readCut(workflowId)).toEqual({ by: "person", timestamp: expect.any(Number) })
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
})

test.each(["attempt", "whole run"] as const)("a workflow interrupt of %s settles its waiting member", async (scope) => {
  const project = fixture()
  const { manager, reader, writer, store } = project
  const workflowId = await publishTestWorkflow(manager, { id: "flow" })
  const sessionId = await startTestWorkflowMember(manager, store, workflowId)
  const [member] = await workflowMembershipReader(reader).list(workflowId)
  if (member?.membership.kind !== "attempt") throw new Error("No running workflow attempt")
  await manager.updateLifecycleState(sessionId, "active")
  await withConversation(project, sessionId, async (tree) => { await prompt(tree); await cut(tree, "exit") })
  await putHostedWorkflow(writer, workflowId)
  expect(await readOwedWork(reader, workflowId)).toEqual({ kind: "workflow", workflowId })
  await putCapacityWait(writer, { sessionId, continuesAt: 500 })
  const saves = recorded(writer)
  expect(await interruptOwedWork({
    reader, writer: saves.writer, manager, id: workflowId, by: "person",
    ...(scope === "attempt" ? { attemptIds: [member.membership.attemptId] } : {}),
  })).toBe(true)
  // The run's hosted cell retires in the write that records the run cut.
  expect(saves.events.map(({ type, urgent, inFlight }) => ({ type, urgent, retires: inFlight?.map((write) => "kind" in write ? write.kind : write.op) }))).toEqual([
    { type: "chat.entries.appended", urgent: true, retires: ["session.capacity_wait"] },
    ...(scope === "attempt" ? [] : [{ type: "workflow.run.cut.updated", urgent: true, retires: ["workflow.hosted"] }]),
  ])
  expect((await reader.readInFlight(workflowId, "workflow.hosted")).length).toBe(scope === "attempt" ? 1 : 0)
  expect((await readChatTurnEnd(reader, member.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
  expect(await readCapacityWait(reader, sessionId)).toBeUndefined()
  expect((await manager.read(sessionId))?.lifecycleState).toBe("inactive")
  expect((await workflowRunReader(reader).readCut(workflowId))?.by).toBe(scope === "attempt" ? undefined : "person")
  expect(await readOwedWork(reader, workflowId)).toBeUndefined()
})

test("an interrupt of a waiting agent pauses its commands and its waiting subagents with it, at every depth, and a chat's touches neither", async () => {
  const project = fixture()
  const { root, manager, reader } = project
  const { writer, events } = recorded(project.writer)
  await manager.createChat({ id: "chat", conversationId: "chat-conversation", name: "Chat", initialState: "active" })
  for (const [id, parent] of [["agent", "chat"], ["child", "agent"], ["grandchild", "child"], ["held-child", "agent"]] as const) await publishTestSubagent(manager, root, id, parent)
  for (const id of ["chat", "agent", "child", "grandchild", "held-child"]) {
    await withConversation(project, id, async (tree) => { await prompt(tree); await cut(tree, "exit") })
  }
  const paused: string[] = []
  const interrupt = (id: string, by: "person" | "agent") => interruptOwedWork({ id, reader, writer, manager, by, pauseCommands: (sessionId) => { paused.push(sessionId) } })
  const end = async (id: string) => (await readChatTurnEnd(reader, `${id}-conversation`))?.end

  expect(await interrupt("held-child", "person")).toBe(true)
  paused.length = 0
  expect(await interrupt("chat", "person")).toBe(true)
  expect(paused).toEqual([])
  expect(await readOwedWork(reader, "agent")).toBeDefined()

  expect(await interrupt("agent", "agent")).toBe(true)
  expect(paused.toSorted()).toEqual(["agent", "child", "grandchild"])
  expect(await end("agent")).toEqual({ reason: "paused", pausedBy: "agent" })
  for (const id of ["child", "grandchild"]) {
    expect(await end(id)).toEqual({ reason: "paused", pausedBy: "runtime", withParent: true })
    expect(await awaitsContinuation(reader, id)).toBe(false)
  }
  expect(await end("held-child")).toEqual({ reason: "paused", pausedBy: "person" })
  const pauses = events.filter(({ type }) => type === "subagent.paused")
  expect(pauses.map(({ sessionId, urgent }) => [sessionId, urgent]).toSorted()).toEqual([["agent", true], ["child", true], ["grandchild", true], ["held-child", true]])
})

test("a failed capacity wait retirement does not commit the person's interrupt", async () => {
  const project = fixture()
  const { root, manager, reader, writer } = project
  const id = await manager.createChat({ name: "Waiting", conversationId: "waiting-conversation", initialState: "active" })
  await withConversation(project, id, async (tree) => { await prompt(tree); await cut(tree, "exit") })
  await putCapacityWait(writer, { sessionId: id, continuesAt: 500 })
  const db = new Database(resolveEventStoreDbFile(projectStateDir(root)))
  try {
    db.run(`CREATE TRIGGER fail_wait_retirement BEFORE DELETE ON in_flight
      WHEN OLD.kind = 'session.capacity_wait'
      BEGIN SELECT RAISE(ABORT, 'test rejected capacity wait retirement'); END`)
    const interrupt = () => interruptOwedWork({ id, reader, writer, manager, by: "person" })
    await expect(interrupt()).rejects.toThrow("test rejected capacity wait retirement")
    expect((await readChatTurnEnd(reader, "waiting-conversation"))?.end).toEqual({ reason: "paused", pausedBy: "runtime", planned: true })
    expect(await awaitsContinuation(reader, id)).toBe(true)

    db.run("DROP TRIGGER fail_wait_retirement")
    expect(await interrupt()).toBe(true)
    expect((await readChatTurnEnd(reader, "waiting-conversation"))?.end).toEqual({ reason: "paused", pausedBy: "person" })
    expect(await awaitsContinuation(reader, id)).toBe(false)
  } finally { db.close() }
})

test("a continued step waits only for owed children of its own conversation, even with a corrupt sibling link", async () => {
  const project = fixture()
  const { root, manager, reader, writer } = project
  await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
  await publishTestSubagent(manager, root, "child", "parent")
  await publishTestSubagent(manager, root, "other-child", "parent", "earlier-conversation")
  await publishTestSubagent(manager, root, "interrupted-child", "parent")
  await publishTestSubagent(manager, root, "unlinked-child", "parent")
  for (const child of ["child", "other-child", "interrupted-child", "unlinked-child"]) {
    await withConversation(project, child, async (tree) => {
      await cut(tree, "exit")
      if (child === "interrupted-child") await cut(tree, "person")
    })
  }
  await manager.unlinkChild("parent", "unlinked-child")
  await writer.append(prepareSessionFactAppend("parent", buildSessionChildLinkedFact("stray", new Date().toISOString())))
  const db = new Database(resolveEventStoreDbFile(projectStateDir(root)))
  try {
    db.run("update event set payload = '{{{not-json' where session_id = 'parent' and type = 'session.child.linked' and payload like '%stray%'")
  } finally { db.close() }

  let continued = false
  const waiting = awaitOwedChildren({ reader, liveStore: reader, parentSessionId: "parent", parentConversationId: "parent-conversation" }).then(() => { continued = true })
  await Bun.sleep(20)
  const release = registerTestChildRun(reader, {
    sessionId: "child", runId: "child-run", parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "child-tool",
    stop: () => {}, interrupt: async () => {},
  })
  try {
    expect(continued).toBe(false)
    await waiting
    expect(continued).toBe(true)
  } finally { release() }
})

test.each([
  ["version", { version: 99, target: { kind: "chat", sessionId: "unknown" }, continuesAt: 7 }],
  ["operation", { version: 3, target: { kind: "chat", sessionId: "unknown" }, handoffId: "update", operations: [{ key: "unknown" }] }],
] as const)("project open keeps a continuation with an unknown %s while converting an old capacity wait", async (_kind, unknown) => {
  const { root, manager, reader, writer, store } = fixture()
  await manager.createChat({ id: "chat", name: "Chat" })
  await manager.createChat({ id: "unknown", name: "Unrecognized" })
  const kind = "session.planned_continuation"
  const wait = { version: 3, target: { kind: "chat", sessionId: "chat" }, continuesAt: 5, unserved: { model: "gemini-3-pro", reason: "turned_off" } }
  store.putInFlight("chat", kind, "chat", wait)
  store.putInFlight("unknown", kind, "unknown", unknown)
  using warning = spyOn(Log.create({ service: "continuation-row-conversion" }), "warn")
  expect((await recoverProject({ directories: testDirectories(root), reader, writer })).degraded).toEqual([])
  expect(warning.mock.calls).toMatchObject([[expect.any(String), { sessionId: "unknown", version: String(unknown.version) }]])
  expect(await readCapacityWait(reader, "chat")).toEqual({ sessionId: "chat", continuesAt: 5, unserved: { model: "gemini-3-pro", reason: "not_offered" } })
  expect(store.readInFlight("unknown", kind).map(({ key, payload }) => ({ key, payload }))).toEqual([{ key: "unknown", payload: unknown }])
})
