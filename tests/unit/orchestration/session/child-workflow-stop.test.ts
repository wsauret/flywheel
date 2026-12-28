import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { asAsyncEventWriter, asAsyncEventReadSurface, type AsyncEventWriter, type FactQuery, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { contentEvidence } from "../../../../src/infra/substrate/runtime-facts/content-evidence"
import { buildHandoffWrittenFact } from "../../../../src/workflows/output-contract/facts.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../../src/orchestration/session/persistence/tool-execution-store"
import { reconcileChildSessionCompletions } from "../../../../src/orchestration/session/control/children/child-session-reconciliation"
import { recordChildWorkflowStartFailure, recordChildWorkflowStop } from "../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { readToolExecution } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
import { readChildCall, readChildStop, workflowSessionActions, workflowToolCall } from "../../../../src/orchestration/session/control/chat-session-run-evidence"
import { putHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { readOwedWork } from "../../../../src/orchestration/session/control/owed-work.js"
import { workflowRunReader, workflowRunOwner } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { holdQueuedBackgroundNotification, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications"
import { WorkflowSessionFactSchema } from "../../../../src/workflows/vm/facts/session-facts"
import { recordCompletionEntry, replaceWorkflowState, terminalWorkflowFacts } from "./_child-session-reconciliation-fixtures"
import { createConversationTreeWriterController, type ConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { createBackgroundNotificationDelivery } from "../../../../src/orchestration/workflow-host/execution/background-notification-delivery"
import { WorkflowInjectionQueue } from "../../../../src/orchestration/workflow-host/execution/injection-queue"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

let tmpDir: string
let stores: LocalSqliteEventStore[]
let trees: ConversationTreeWriterController[]

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "child-workflow-stop-"))
  stores = []
  trees = []
})

afterEach(async () => {
  for (const tree of trees) await tree.dispose()
  for (const store of stores) store.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

function openStore() {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
  stores.push(store)
  return { store, writer: asAsyncEventWriter(store) }
}

const TOOL_USE_ID = "workflow-tool"
const LAUNCH = { parentSessionId: "parent", toolUseId: TOOL_USE_ID }

/** A chat whose model launched a workflow that the runtime's teardown left
 *  paused: the shape a Stop leaves behind before it records the stop. */
async function setup(description = "Implement the reviewed change") {
  const { store, writer } = openStore()
  const manager = createSessionManager({ ...projectFolders(tmpDir), executionCwd: tmpDir, store })
  await manager.createChat({ id: "parent", conversationId: "conversation", name: "Parent" })
  const input = { source: { kind: "path", path: "workflow.workflow.yaml" }, summary: "Reviewed change", description }
  const evidence = contentEvidence(JSON.stringify(input))
  const factWriter = createSessionFactWriter({ sessionId: "parent", writer })
  await factWriter.record({
    type: "tool.input.completed", version: 2, actor: "agent",
    payload: {
      toolUseId: TOOL_USE_ID, providerCallId: TOOL_USE_ID, providerToolName: "workflow", toolName: "workflow", input,
      inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview,
      executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request",
    },
  })
  factWriter.dispose()
  const decode = Schema.decodeUnknownSync(WorkflowSessionFactSchema)
  await manager.publishWorkflow({
    id: "child", description, workflowDefinitionId: "workflow", initialRoles: {},
    launchedFrom: { parentSessionId: "parent", conversationId: "conversation", workflowDefinitionId: "workflow", toolUseId: TOOL_USE_ID, description },
    facts: terminalWorkflowFacts(description, "paused").map((fact) => decode(fact)),
  })
  return { store, writer }
}

function stop(store: LocalSqliteEventStore, writer: AsyncEventWriter, stoppedBy: "person" | "agent") {
  return recordChildWorkflowStop({ reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow", stoppedBy })
}

function parentNotifications(store: LocalSqliteEventStore, writer: AsyncEventWriter) {
  const reader = asAsyncEventReadSurface(store)
  const tree = createConversationTreeWriterController({ sessionId: "parent", conversationId: "conversation", ...projectFolders(tmpDir), store: reader, projectionReader: reader, writer })
  trees.push(tree)
  tree.beginTurn()
  const queue = new WorkflowInjectionQueue()
  const delivery = createBackgroundNotificationDelivery({ conversation: tree, queue, awaitDurableFacts: async () => {}, abort() { throw new Error("notification hold failed") } })
  return {
    queue,
    deliverNotification: async (notification: { text: string; key?: string }) => {
      void delivery.enqueue(notification.text, notification.key).catch(() => {})
      await delivery.settle()
      return true
    },
    async commit() {
      const notice = queue.drainPending()
      if (notice?.kind !== "message") throw new Error("missing workflow completion")
      expect(queue.drainPending()).toBeNull()
      // The runner's commit: the notice's entry has the key of its notification.
      await tree.commitBackgroundNotification({ text: notice.text, key: notice.backgroundNotificationIds?.[0] })
      await tree.flushSavePoint()
      return notice.text
    },
  }
}

describe("a workflow Stop", () => {
  test("reads a durable Stop only from the parent's launching call, also after a restart", async () => {
    const { store, writer } = await setup()
    await putHostedWorkflow(writer, "child")
    expect(await readOwedWork(asAsyncEventReadSurface(store), "child")).toEqual({ kind: "workflow", workflowId: "child" })
    expect(await readChildStop(asAsyncEventReadSurface(store), LAUNCH)).toBeUndefined()

    expect(await stop(store, writer, "person")).toBe(true)

    const [result] = store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })
    expect(result?.payload).toMatchObject({ toolUseId: TOOL_USE_ID, outcome: "stopped" })
    const queries: FactQuery[] = []
    const reader = {
      ...store,
      read: (query: FactQuery = {}) => {
        queries.push(query)
        return store.read(query)
      },
    }
    expect(await readChildStop(asAsyncEventReadSurface(reader), LAUNCH)).toBe("person")
    expect(queries).toHaveLength(1)
    expect(queries[0]).toMatchObject({ aggregateId: "session:parent", toolUseIds: [TOOL_USE_ID] })
    // A Stop never rewrites how a call ended.
    expect(await stop(store, writer, "agent")).toBe(false)

    // Cold read: a fresh store over the same file, as after a restart.
    const reopened = openStore()
    // An exit before Cancel cleaned up the hosted record must not revive the workflow.
    expect(await readOwedWork(asAsyncEventReadSurface(reopened.store), "child")).toBeUndefined()
    expect(await readChildStop(asAsyncEventReadSurface(reopened.store), LAUNCH)).toBe("person")
    const call = await readChildCall(asAsyncEventReadSurface(reopened.store), LAUNCH)
    // A Cancel is final, so the row offers deletion only (PI-INTERACTION-115).
    expect(workflowSessionActions("inactive", "paused", { toolCall: workflowToolCall(TOOL_USE_ID, call), message: false })).toEqual(["session.delete"])
  })

  test("passed by a Resume of a build before 2026-12-08 stays passed, after which a new Cancel ends the run again and owes its own notice", async () => {
    const { store, writer } = await setup()
    const reader = asAsyncEventReadSurface(store)
    const notifications = parentNotifications(store, writer)
    const reconcile = () => reconcileChildSessionCompletions({ parentSessionId: "parent", reader, projectionReader: reader, writer, deliverNotification: notifications.deliverNotification })
    await stop(store, writer, "person")
    await reconcile()
    const first = await notifications.commit()
    const cancel = (await readToolExecution(reader, "parent", TOOL_USE_ID))?.resultEventId
    if (cancel === undefined) throw new Error("the Cancel recorded no result")
    // The fact that such a Resume recorded beside the Cancel it passed.
    store.append({ aggregateId: "session:parent", sessionId: "parent", timestamp: Date.now(), type: "workflow.tool_result.resumed", version: 1, actor: "flywheel", payload: { toolUseId: TOOL_USE_ID, childSessionId: "child", resultEventId: cancel, by: "person" } })
    expect(await readChildCall(reader, LAUNCH)).toEqual({})
    expect((await reconcile()).linkedNonterminalWorkflowToolUseIds).toEqual([TOOL_USE_ID])

    expect(await stop(store, writer, "person")).toBe(true)
    expect(await readChildStop(reader, LAUNCH)).toBe("person")
    // The second Cancel says what the first said, and it is still a new
    // decision that the parent reads.
    await reconcile()
    expect(await notifications.commit()).toBe(first)
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
  })

  test.each(["first", "second"])("on reopen assigns a legacy base notice to the %s of two identical Cancels", async (order) => {
    const { store, writer } = await setup()
    await stop(store, writer, "person")
    const first = await readToolExecution(asAsyncEventReadSurface(store), "parent", TOOL_USE_ID)
    if (!first?.contentPreview || !first.resultEventId) throw new Error("missing first Cancel")
    const notice = () => recordCompletionEntry(store, writer, "parent", "conversation", "child", first.contentPreview!, { replyRequired: true })
    if (order === "first") await notice()
    store.append({ aggregateId: "session:parent", sessionId: "parent", timestamp: Date.now(), type: "workflow.tool_result.resumed", version: 1, actor: "flywheel", payload: { toolUseId: TOOL_USE_ID, childSessionId: "child", resultEventId: first.resultEventId, by: "person" } })
    expect(await stop(store, writer, "person")).toBe(true)
    if (order === "second") await notice()

    const reopened = openStore()
    const reader = asAsyncEventReadSurface(reopened.store)
    const result = await reconcileChildSessionCompletions({ parentSessionId: "parent", reader, projectionReader: reader, writer: reopened.writer })
    expect(result.reconciledCount).toBe(order === "first" ? 1 : 0)
    expect(reopened.store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toHaveLength(order === "first" ? 1 : 0)
  })

  test("ends a call that crash recovery guessed interrupted, because the guess is no result: the row offers Stop, and the Stop becomes the call's result", async () => {
    const { store, writer } = await setup()
    const reader = asAsyncEventReadSurface(store)
    const tools = createSessionToolExecutionStore({ sessionId: "parent", projectionReader: reader })
    const facts = createSessionFactWriter({ sessionId: "parent", writer })
    await repairInterruptedToolExecutions(tools, facts)
    tools.dispose()
    facts.dispose()
    const outcomes = () => store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] }).map(({ payload }) => payload.outcome)
    expect(outcomes()).toEqual(["interrupted"])

    const call = await readChildCall(reader, LAUNCH)
    expect(call).toEqual({})
    expect(workflowSessionActions("active", "running", { toolCall: workflowToolCall(TOOL_USE_ID, call) })).toContain("background.terminate")

    expect(await stop(store, writer, "person")).toBe(true)
    expect(outcomes()).toEqual(["interrupted", "stopped"])
    expect(await readChildStop(reader, LAUNCH)).toBe("person")
  })

  test("by the requesting agent reads as canceled", async () => {
    const { store, writer } = await setup()
    await stop(store, writer, "agent")
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })[0]?.payload).toMatchObject({ outcome: "cancelled" })
    expect(await readChildStop(asAsyncEventReadSurface(store), LAUNCH)).toBe("agent")
  })

  test("reconciliation delivers the stop's notification, with the last handoff as a record, to the waiting parent once and holds no call open for it", async () => {
    const { store, writer } = await setup()
    // A step handed off before the Stop: the parent learns what finished,
    // framed as a record, and the person's Stop instruction still ends it.
    const content = { summary: "Plan reviewed" }
    store.append({
      aggregateId: "workflow:child", sessionId: "child", timestamp: Date.now(),
      ...buildHandoffWrittenFact({ attemptId: "review", agentName: "Review", definitionId: "review", workflowDefinitionId: "workflow", content }),
    })
    await stop(store, writer, "person")
    await replaceWorkflowState(store, "child", "Implement the reviewed change", "completed")
    const notifications = parentNotifications(store, writer)
    const reconcile = () => reconcileChildSessionCompletions({
      parentSessionId: "parent", reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
      deliverNotification: notifications.deliverNotification,
    })

    const first = await reconcile()
    expect(first.durableTerminalChildSessionIds).toEqual([])
    expect(first.linkedNonterminalWorkflowToolUseIds ?? []).toEqual([])
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toHaveLength(1)
    expect((await reconcile()).durableTerminalChildSessionIds).toEqual([])
    const delivered = await notifications.commit()
    expect(delivered).toContain("The user canceled it before it finished. It is final and cannot resume.")
    expect(delivered).toEndWith('The last handoff before the Cancel, a record of finished work and not a request to continue, is from step "Review":\n{\n  "summary": "Plan reviewed"\n}')
    expect((await reconcile()).durableTerminalChildSessionIds).toContain("child")
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    expect(notifications.queue.drainPending()).toBeNull()
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })[0]?.payload).toMatchObject({ outcome: "stopped" })
    expect(workflowSessionActions("inactive", "completed", { toolCall: workflowToolCall(TOOL_USE_ID, { stoppedBy: "person" }) })).toEqual(["session.delete"])
  })

  test("a deletion of the child delivers a recorded Stop's notification before it removes the child, when the Stop's own reconciliation has not run", async () => {
    const { store, writer } = await setup()
    expect(await stop(store, writer, "person")).toBe(true)
    const aborted: string[] = []
    const run = await workflowRunReader(asAsyncEventReadSurface(store)).read("child")
    if (!run) throw new Error("the workflow is missing")

    await workflowRunOwner().settleDeletion({
      projectRoot: tmpDir, workflowId: "child", run,
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
      abort: async (sessionId) => { aborted.push(sessionId) },
    })

    const settlement = (await readToolExecution(asAsyncEventReadSurface(store), "parent", TOOL_USE_ID))?.resultEventId
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND).map(({ key }) => key)).toEqual([expect.stringContaining(`workflow-completion:child:${settlement}:`)])
    expect(aborted).toEqual(["child"])
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] }).map(({ payload }) => payload.outcome)).toEqual(["stopped"])
  })

  test("a deletion delivers what the teardown of the run still tells the parent", async () => {
    const { store, writer } = await setup()
    const run = await workflowRunReader(asAsyncEventReadSurface(store)).read("child")
    if (!run) throw new Error("the workflow is missing")
    const delivered: (string | undefined)[] = []
    await workflowRunOwner().settleDeletion({
      projectRoot: tmpDir, workflowId: "child", run,
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
      abort: async () => { await holdQueuedBackgroundNotification(writer, "parent", "conversation", "The work of an agent did not land.", "teardown") },
      deliverNotification: async (_parent, { key }) => { delivered.push(key); return true },
    })
    expect(delivered).toContain("teardown")
  })

  test("neither a person nor the parent can replace a completed result with a Stop", async () => {
    const { store, writer } = await setup()
    await replaceWorkflowState(store, "child", "Implement the reviewed change", "completed")
    await reconcileChildSessionCompletions({
      parentSessionId: "parent", reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
    })

    expect(await stop(store, writer, "person")).toBe(false)
    expect(await stop(store, writer, "agent")).toBe(false)
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded", "workflow.tool_result.corrected"] }).map(({ payload }) => payload.outcome)).toEqual(["ok"])
  })

  test("records nothing when the workflow completes after the Cancel read its control and before the Cancel's append", async () => {
    const { store, writer } = await setup()
    let completed = false
    const racing: AsyncEventWriter = {
      ...writer,
      async appendBatchGuarded(events) {
        if (!completed) {
          completed = true
          await replaceWorkflowState(store, "child", "Implement the reviewed change", "completed")
        }
        return await writer.appendBatchGuarded(events)
      },
    }

    expect(await stop(store, racing, "agent")).toBe(false)
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded", "workflow.tool_result.corrected"] })).toEqual([])
  })
})

describe("a workflow that cannot start", () => {
  test("settles the parent's call as failed once, never as a Stop, keeps the child, and delivers its notification once", async () => {
    const { store, writer } = await setup()
    const startFailure = () => recordChildWorkflowStartFailure({
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow",
    })

    expect(await startFailure()).toBe(true)
    expect(await startFailure()).toBe(false)

    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] }).map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ toolUseId: TOOL_USE_ID, outcome: "error" }),
    ])
    expect(await readChildStop(asAsyncEventReadSurface(store), LAUNCH)).toBeUndefined()
    const notifications = parentNotifications(store, writer)
    const reconcile = () => reconcileChildSessionCompletions({
      parentSessionId: "parent", reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer,
      deliverNotification: notifications.deliverNotification,
    })

    // The call is settled, but its notification stays owed until commit.
    const first = await reconcile()
    expect(first.durableTerminalChildSessionIds).toEqual([])
    expect(first.linkedNonterminalWorkflowToolUseIds ?? []).toEqual([])
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toHaveLength(1)
    expect((await reconcile()).durableTerminalChildSessionIds).toEqual([])
    expect(await notifications.commit()).toContain("Workflow failed to start: ")
    expect((await reconcile()).durableTerminalChildSessionIds).toContain("child")
    expect(notifications.queue.drainPending()).toBeNull()

    // The start failure left the workflow resumable, and its parent cancels
    // it: the Cancel is a new outcome and owes its own notice, once.
    expect(await recordChildWorkflowStop({
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow", stoppedBy: "agent",
    })).toBe(true)
    await reconcile()
    await reconcile()
    expect(await notifications.commit()).toContain("Workflow canceled: ")
    expect((await reconcile()).durableTerminalChildSessionIds).toContain("child")
    expect(store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    expect(notifications.queue.drainPending()).toBeNull()
    const manager = createSessionManager({ ...projectFolders(tmpDir), executionCwd: tmpDir, store })
    expect(await workflowRunReader(asAsyncEventReadSurface(store)).read("child")).toMatchObject({ launchedFrom: { parentSessionId: "parent", toolUseId: TOOL_USE_ID } })
    expect(await manager.read("child")).toBeNull()
    expect((await manager.read("parent"))?.childSessionIds).toBeUndefined()
  })

  test("stays admitted once the call holds a start failure, and the Cancel corrects that result", async () => {
    const { store, writer } = await setup()
    const actionsWhileRunning = async () => workflowSessionActions("active", "running", {
      toolCall: workflowToolCall(TOOL_USE_ID, await readChildCall(asAsyncEventReadSurface(store), LAUNCH)),
    })
    await recordChildWorkflowStartFailure({
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow",
    })

    // A failed workflow is not final until it is canceled (PI-INTERACTION-115).
    expect(await actionsWhileRunning()).toEqual(["workflow.interrupt", "background.terminate", "session.delete"])
    expect(await stop(store, writer, "person")).toBe(true)
    expect(store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] }).map(({ payload }) => payload.outcome)).toEqual(["error"])
    expect((await readToolExecution(asAsyncEventReadSurface(store), "parent", TOOL_USE_ID))?.resultOutcome).toBe("stopped")
    expect(await actionsWhileRunning()).toEqual(["session.delete"])
  })
})

describe("a workflow Stop of a call whose description has line breaks", () => {
  const description = "Build the host.\n\nRead first: the spike results."

  async function startFailed() {
    const { store, writer } = await setup(description)
    const reader = asAsyncEventReadSurface(store)
    await recordChildWorkflowStartFailure({ reader, projectionReader: reader, writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow" })
    return { writer, reader }
  }

  test("corrects the call's earlier result, and the parent's tool history still reads", async () => {
    const { writer, reader } = await startFailed()

    expect(await recordChildWorkflowStop({ reader, projectionReader: reader, writer, parentSessionId: "parent", toolUseId: TOOL_USE_ID, childSessionId: "child", workflowDefinitionId: "workflow", stoppedBy: "agent" })).toBe(true)

    expect((await readToolExecution(reader, "parent", TOOL_USE_ID))?.resultOutcome).toBe("cancelled")
  })
})
