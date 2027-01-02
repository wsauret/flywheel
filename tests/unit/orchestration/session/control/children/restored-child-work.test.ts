import { expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { buildSubagentPaused } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import type { AwaitedWorkItem } from "../../../../../../src/orchestration/session/control/background-work/background-work-progress.js"
import { readChildSessionRunEvidence, subagentSessionActions } from "../../../../../../src/orchestration/session/control/messaging/child-session-run-evidence.js"
import { continuePausedChildren, restoreChildWork } from "../../../../../../src/orchestration/session/control/children/restored-child-work.js"
import { interruptOwedWork } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { workflowRunOwner } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId, type TurnInterruption } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { publishTestSubagent, publishTestWorkflow } from "../../_session-manager-fixtures.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()

test("a restored parent waits on each child that a person interrupted until it runs again, and on no other interrupted child", async () => {
  const root = temporaryDirectory("restored-child-work-")
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  try {
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const manager = createSessionManager({ ...projectFolders(root), executionCwd: root, store, writer })
    await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent", initialState: "active" })
    const interrupt = async (id: string, by: "person" | "agent" | "runtime") => {
      const tree = await tryOpenConversationTree({ conversationId: `${id}-conversation`, sessionId: id, store: reader, writer })
      if (!tree) throw new Error(`${id} has no conversation`)
      try {
        await tree.appendMessage({ kind: "user", content: "Investigate.", origin: "human" })
        const end = interruptedTurnEnd(by === "person" ? "exit" : by)
        await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(end.pausedBy, false), origin: "system" }, turnEndEntryId(end, "cut"))
      } finally { tree.dispose() }
      if (by === "person") {
        expect(await interruptOwedWork({ id, reader, writer, manager, by })).toBe(true)
        const lifecycle = (await manager.read(id))?.lifecycleState
        expect(lifecycle).toBe("inactive")
        expect(subagentSessionActions("inactive", await readChildSessionRunEvidence(reader, id))).toEqual(["session.send", "subagent.resume", "background.terminate", "session.delete"])
        return
      }
      // The run saves the parent agent's interrupt as a person's.
      await writer.append(prepareSessionFactAppend(id, buildSubagentPaused({ childRunId: `${id}-run`, pausedBy: by === "agent" ? "person" : by })))
    }
    for (const by of ["person", "agent", "runtime"] as const) {
      await publishTestSubagent(manager, root, `${by}-child`, "parent")
      await interrupt(`${by}-child`, by)
    }
    await publishTestSubagent(manager, root, "earlier-child", "parent", "earlier-conversation")
    await interrupt("earlier-child", "person")
    for (const [id, by] of [["person-flow", "person"], ["agent-flow", "agent"]] as const) {
      await publishTestWorkflow(manager, { id, launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: `${id}-tool` } })
      await writer.append(workflowRunOwner().cut(id, { by, timestamp: Date.now() }))
    }
    // A person resumed one agent of this run, so its narrowed cut interrupts nothing.
    await publishTestWorkflow(manager, { id: "held-flow", launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "held-flow-tool" } })
    for (const scope of [{}, { scope: "unstarted" }] as const) await writer.append(workflowRunOwner().cut("held-flow", { by: "person", timestamp: 1, ...scope }))

    const notices: string[] = []
    let named: readonly AwaitedWorkItem[] = []
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text) }, onAwaitedWorkChanged: (work) => { named = work } })
    await restoreChildWork({ reader, projectionReader: reader, parentSessionId: "parent", parentConversationId: "parent-conversation", tasks })
    // A restored interrupt settles as a live child's does, after its promise.
    await Bun.sleep(0)
    expect(tasks.liveWorkReferences()).toEqual([{ kind: "session", sessionId: "person-child" }, { kind: "workflow", workflowId: "person-flow" }])
    expect(named).toEqual([{ kind: "agent", name: "person-child", sessionId: "person-child", interrupted: true }, { kind: "workflow", name: "fixture-workflow", workflowId: "person-flow", interrupted: true }])
    expect(tasks.awaitedTaskCount()).toBe(2)
    expect(notices).toEqual([])

    // A Resume runs the same work under the same id, and its end releases the wait.
    for (const [id, type] of [["person-child-run", "subagent"], ["person-flow", "workflow"]] as const) {
      const run = Promise.withResolvers<{ status: "completed"; content: string }>()
      const awaited = tasks.awaitedTaskCount()
      tasks.track({ meta: { id, type, description: id }, done: run.promise })
      expect(tasks.awaitedTaskCount()).toBe(awaited)
      run.resolve({ status: "completed", content: "" })
      await Bun.sleep(0)
      await tasks.deliverDurableSubagentNotification({ text: "done", completionRunIds: [id] })
    }
    expect(tasks.awaitedTaskCount()).toBe(0)
  } finally {
    store.close()
  }
})

test("an agent's Resume continues only the subagents that its interrupt paused, and says which one could not continue", async () => {
  const root = temporaryDirectory("continued-child-work-")
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  try {
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const manager = createSessionManager({ ...projectFolders(root), executionCwd: root, store, writer })
    await manager.createChat({ id: "chat", conversationId: "chat-conversation", name: "Chat" })
    await publishTestSubagent(manager, root, "parent", "chat")
    const child = async (id: string, by: TurnInterruption, conversationId = "parent-conversation") => {
      await publishTestSubagent(manager, root, id, "parent", conversationId)
      const tree = await tryOpenConversationTree({ conversationId: `${id}-conversation`, sessionId: id, store: reader, writer })
      if (!tree) throw new Error(`${id} has no conversation`)
      const end = interruptedTurnEnd(by)
      try { await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(by, false), origin: "system" }, turnEndEntryId(end, "cut")) } finally { tree.dispose() }
      await writer.append(prepareSessionFactAppend(id, buildSubagentPaused({ childRunId: `${id}-run`, pausedBy: end.pausedBy === "agent" ? "person" : end.pausedBy })))
    }
    await child("paused", "with-parent")
    await child("refused", "with-parent")
    // A runtime cut that this interrupt did not make, such as a refused
    // continuation's, reads the same but for the mark.
    for (const by of ["person", "agent", "runtime", "close"] as const) await child(`${by}-child`, by)
    await child("earlier", "with-parent", "earlier-conversation")

    const notices: string[] = []
    const resumed: string[] = []
    let interrupted = false
    const tasks = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: (text) => { notices.push(text) } })
    const continued = () => continuePausedChildren({
      projectionReader: reader, parentSessionId: "parent", parentConversationId: "parent-conversation", tasks,
      agent: { isPaused: () => interrupted, children: { resume: async (parentSessionId, childSessionId) => {
        resumed.push(`${parentSessionId} ${childSessionId}`)
        return childSessionId === "refused" ? { ok: false, error: "Its model is unavailable." } : { ok: true }
      } } },
    })
    await continued()
    await Bun.sleep(0)
    expect(resumed.toSorted()).toEqual(["parent paused", "parent refused"])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain("The runtime interrupted this child.")
    expect(tasks.processRecord("refused-run")?.status).toBe("interrupted")
    expect(tasks.awaitedTaskCount()).toBe(0)

    // Another interrupt that overtakes the Resume keeps the child paused for the next one.
    interrupted = true
    await continued()
    await Bun.sleep(0)
    expect(notices).toHaveLength(1)
  } finally {
    store.close()
  }
})
