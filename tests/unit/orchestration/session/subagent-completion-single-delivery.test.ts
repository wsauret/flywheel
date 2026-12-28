import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work"
import type { BackgroundWorkResult } from "../../../../src/orchestration/session/control/background-work/background-work-types"
import { chatEntry } from "../app-service/_frontend-projection-fixtures"
import { createBackgroundNotificationDelivery } from "../../../../src/orchestration/app-service/supervisor/session-background-notifications"
import { createBackgroundNotificationDelivery as createRunnerNotificationDelivery } from "../../../../src/orchestration/workflow-host/execution/background-notification-delivery"
import { registerLiveSessionControl } from "../../../../src/orchestration/session/control/live-session-control"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { buildSubagentCompleted, buildSubagentPaused } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { stopSubagentSession } from "../../../../src/orchestration/modules/subagents/execution/control/direct-child-control"
import { reconcileChildSessionCompletions } from "../../../../src/orchestration/session/control/children/child-session-reconciliation"
import { readChildCompletionConversation } from "../../../../src/orchestration/session/control/children/child-completion-conversation"
import { readReconciledBranch, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { WorkflowInjectionQueue } from "../../../../src/orchestration/workflow-host/execution/injection-queue"
import { countStateRequests, factsRead } from "../../../helpers/state-requests"
import { addSubagentChild } from "./_child-session-reconciliation-fixtures"
import { loadToolExecutionTimelineFromEvents } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("subagent completion delivery", () => {
  test("one child completion does not reread its unchanged siblings", async () => {
    const costs: Array<{ requests: number; facts: number }> = []
    for (const siblings of [2, 20]) {
      const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-subagent-completion-cost-"))
      directories.push(projectRoot)
      const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
      try {
        const writer = asAsyncEventWriter(store)
        const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
        const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
        for (let i = 0; i < siblings; i += 1) {
          await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", i, "created")
        }
        const counter = countStateRequests(asAsyncEventReadSurface(store))
        const tree = await tryOpenConversationTree({ conversationId: "parent-conversation", sessionId: parentSessionId, store: counter.reader, writer })
        if (!tree) throw new Error("missing parent conversation")
        for (let index = 0; index < siblings * 2; index++) await tree.appendMessage({ kind: "user", content: `retained ${index}` })
        const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
        await reconcileChildSessionCompletions(input)
        const validated = await readChildCompletionConversation({ input }, parentSessionId, "parent-conversation")
        counter.take()
        const { entriesById } = await tree.getState()
        const childWriter = createSessionFactWriter({ sessionId: "child-0", writer })
        await childWriter.record(buildSubagentCompleted({ childRunId: "run-0", status: "completed", isError: false, content: "Reviewed.", durationMs: 1 }))
        childWriter.dispose()
        let entryVisits = 0
        const keys = Object.keys
        const traversal = spyOn(Object, "keys").mockImplementation((object) => {
          const result = keys(object)
          if (object === entriesById) entryVisits += result.length
          return result
        })
        try {
          expect((await reconcileChildSessionCompletions(input)).reconciledCount).toBe(1)
          expect(entryVisits).toBe(0)
        } finally {
          traversal.mockRestore()
          validated?.dispose()
          tree.dispose()
        }
        const requests = counter.take()
        costs.push({ requests: requests.length, facts: factsRead(requests) })
        expect(store.readInFlight(parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)[0]?.payload.text).toContain(`remaining_active>${siblings - 1}`)
      } finally {
        store.close()
      }
    }
    expect(costs[1]).toEqual(costs[0])
  })

  test("a Cancel after a delivered failed result tells the parent once and keeps its failed tool result", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-subagent-cancel-after-failure-"))
    directories.push(projectRoot)
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    try {
      const reader = asAsyncEventReadSurface(store)
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
      await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", 0, "created")
      store.append(prepareSessionFactAppend("child-0", buildSubagentCompleted({ childRunId: "run-0", status: "failed", isError: true, content: "The attempt failed.", durationMs: 1 })))
      const sweep = () => reconcileChildSessionCompletions({ parentSessionId, reader, projectionReader: reader, writer, deliverNotification: async () => false })
      await sweep()
      const held = () => store.readInFlight(parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND).map((row) => String(row.payload.text))
      expect(held()).toEqual([expect.stringContaining("The attempt failed.")])

      expect(await stopSubagentSession({ eventStore: reader, projectionReader: reader, writer, projectRoot, childSessionId: "child-0", parentSessionId, by: "person", inactive: false }))
        .toEqual({ ok: true, status: "stopped" })
      await sweep()
      const notices = held()
      expect(notices).toHaveLength(2)
      expect(notices.filter((text) => text.includes("was canceled by the person"))).toHaveLength(1)
      const results = store.read({ aggregateId: `session:${parentSessionId}`, types: ["tool.result.recorded"] })
      expect(results.filter((fact) => fact.payload.toolUseId === "tool-0")).toEqual([expect.objectContaining({ payload: expect.objectContaining({ outcome: "error" }) })])
    } finally {
      store.close()
    }
  })

  test("a parent row this release cannot read leaves only the child it names open", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-subagent-unreadable-link-"))
    directories.push(projectRoot)
    const path = resolveEventStoreDbFile(projectStateDir(projectRoot))
    const store = createSqliteEventStore(path)
    try {
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
      for (let i = 0; i < 3; i += 1) await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", i, "completed")
      const links = store.read({ aggregateId: `session:${parentSessionId}`, types: ["session.child.linked"] })
      const db = new Database(path)
      try {
        // A broken disk damaged one link, and a newer build wrote another in
        // a shape this build cannot read.
        db.query("update event set payload = '{bad json' where position = ?").run(links[0]!.position)
        db.query("update event set version = 99 where position = ?").run(links[2]!.position)
      } finally {
        db.close()
      }
      const input = { parentSessionId, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, projectRoot }
      expect((await reconcileChildSessionCompletions(input)).reconciledCount).toBe(1)
      const results = loadToolExecutionTimelineFromEvents(store.read({ aggregateId: `session:${parentSessionId}`, types: ["tool.input.completed", "tool.result.recorded"] }))
      expect(results.filter((tool) => tool.resultEventId !== undefined).map((tool) => tool.toolUseId)).toEqual(["tool-1"])
    } finally {
      store.close()
    }
  })

  test.each([
    { parent: "subagent", stopped: false },
    { parent: "workflow", stopped: true },
  ] as const)("the $parent registry and durable drain deliver one completion once (stopped=$stopped)", async ({ parent, stopped }) => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-subagent-single-delivery-"))
    directories.push(projectRoot)
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    try {
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
      const conversationId = "parent-conversation"
      const toolUseId = "tool-0"
      const childSessionId = "child-0"
      const childRunId = "run-0"
      const description = "Review"
      const toolInput = { persona: "explorer", description }
      const parentTree = await tryOpenConversationTree({ conversationId, sessionId: parentSessionId, store: asAsyncEventReadSurface(store), writer })
      if (!parentTree) throw new Error("missing parent conversation")
      await parentTree.appendMessage({ kind: "user", content: "delegate" })
      await parentTree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "subagent", input: toolInput }] })
      await parentTree.appendMessage({ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Dispatched." }] })
      parentTree.dispose()

      await addSubagentChild(store, writer, projectRoot, parentSessionId, conversationId, 0, "created")
      const childWriter = createSessionFactWriter({ sessionId: childSessionId, writer })
      await childWriter.record(stopped ? buildSubagentPaused({ childRunId, pausedBy: "person" }) : buildSubagentCompleted({
        childRunId,
        status: "completed",
        isError: false,
        content: "One P3 finding.",
        durationMs: 12,
        totalTokens: 21,
        toolUses: 2,
      }))
      childWriter.dispose()

      // The live step owns a durable hold and its queued copy across an idle
      // Resume commit, before the loop pushes the copy through a save point.
      const treeWriter = createConversationTreeWriterController({ conversationId, sessionId: parentSessionId, ...projectFolders(projectRoot), store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer })
      const queue = new WorkflowInjectionQueue()
      const liveDelivery = createRunnerNotificationDelivery({ conversation: treeWriter, queue, awaitDurableFacts: async () => {}, abort: () => { throw new Error("delivery failed") } })
      const registry = createBackgroundWorkRegistry({
        kind: "chat",
        enqueueNotification: liveDelivery.enqueue,
      })
      const unregister = registerLiveSessionControl(asAsyncEventReadSurface(store), {
        sessionId: parentSessionId, state: async () => "running",
        deliver: async () => ({ status: "delivered", startsTurn: false }),
        ...(parent === "subagent" ? { child: {
          runId: "parent-run", parentSessionId: "root", parentConversationId: "root-conversation", parentToolCallId: "parent-call",
          backgroundTasks: registry, modules: async () => undefined, terminateBackgroundWork: () => false, stop: () => {}, interrupt: async () => true,
          progress: () => ({ toolUses: 0, totalTokens: 0, startedAtMs: 0 }),
        } } : { member: {
          workflowId: "workflow", backgroundTasks: registry, modules: async () => undefined, compact: async () => false, interrupt: async () => false, releaseForegroundBash: () => false, transferForegroundForReplacement: async () => {}, terminateBackgroundWork: () => false,
        } }),
        notify: async () => { throw new Error("completion bypassed the live registry") },
      })
      const childResult: BackgroundWorkResult = { status: "completed", content: "One P3 finding." }
      registry.track({
        done: Promise.resolve(stopped ? { status: "interrupted", content: "", interruptedBy: "person" } : childResult),
        meta: { id: childRunId, type: "subagent", description, toolUseId },
      })
      await Promise.resolve()
      if (stopped) {
        expect(registry.awaitedTaskCount()).toBe(1)
        expect(await stopSubagentSession({
          eventStore: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
          projectRoot, childSessionId, parentSessionId, by: "person", inactive: false,
        })).toEqual({ ok: true, status: "stopped" })
      }

      // The subagent tool's path: reconciliation settles the parent tool, holds
      // the durable notification, and hands it to the live registry.
      await reconcileChildSessionCompletions({
        parentSessionId,
        reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store),
        writer,
        // An attached-chat lookup cannot find a nested parent's runner. Its
        // live session input is still the delivery owner.
        deliverNotification: async () => false,
      })
      await liveDelivery.settle()
      expect(registry.assertHandoffReady()).not.toBeNull()
      await reconcileChildSessionCompletions({ parentSessionId, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, deliverNotification: async () => false })
      await liveDelivery.settle()
      await treeWriter.commitSystemTurn("Resume")
      expect((await treeWriter.buildContext()).messages.filter((message) =>
        message.kind === "user" && String(message.content).includes("<subagent_notifications>"))).toHaveLength(0)
      expect(store.readInFlight(parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toHaveLength(1)
      treeWriter.beginTurn()
      const queued = queue.drainPending()
      if (queued?.kind !== "message") throw new Error("missing queued completion")
      await treeWriter.recordCanonicalMessage({
        kind: "user",
        content: queued.text,
        backgroundNotificationIds: queued.backgroundNotificationIds,
        replyRequired: true,
      })
      await treeWriter.flushSavePoint()
      expect(registry.assertHandoffReady()).toBeNull()
      expect([registry.activeTaskCount(), registry.awaitedTaskCount()]).toEqual([0, 0])
      expect(queue.drainPending()).toBeNull()
      unregister()
      await treeWriter.dispose()

      // The durable path: a later drain of held notifications and a later
      // reconciliation see the same completion again.
      const delivery = createBackgroundNotificationDelivery({ sessionId: parentSessionId, ...projectFolders(projectRoot), projectionReader: asAsyncEventReadSurface(store), eventWriter: writer, admitsDelivery: () => true, sweepAfterCommit: () => {} })
      const entry = chatEntry({ conversationId, runner: null })
      await delivery.drainHeld(entry)
      await reconcileChildSessionCompletions({
        parentSessionId,
        reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store),
        writer,
        deliverNotification: (notification) => delivery.deliver(entry, notification),
      })
      await delivery.drainHeld(entry)

      const branch = await readReconciledBranch({ conversationId, sessionId: parentSessionId, store: asAsyncEventReadSurface(store), writer, stateDir: projectStateDir(projectRoot) })
      const notifications = (branch ?? []).filter((item) =>
        item.kind === "message"
        && item.message.kind === "user"
        && typeof item.message.content === "string"
        && item.message.content.includes("<subagent_notifications>"))
      expect(notifications).toHaveLength(1)
      expect(queued.backgroundNotificationIds).toEqual([notifications[0]!.id])
      expect(store.readInFlight(parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    } finally {
      store.close()
    }
  })
})
