import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"

import { NO_MODULE_RUNTIMES } from "../../../../../../src/infra/definitions/modules/module-runtime.js"
import { bindRetainedOperationHost, composeRetainedOperationHosts } from "../../../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import { EventStoreWriterService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { continueCapacityWaits } from "../../../../../../src/orchestration/app-service/executor/execution/capacity-wait-continuation.js"
import { adoptHandedOverCommands, composeExecutorCommandHandover } from "../../../../../../src/orchestration/app-service/executor/execution/executor-command-handover.js"
import { continueOwedWork } from "../../../../../../src/orchestration/app-service/executor/execution/owed-work-continuation.js"
import { createSavedWorkContinuation } from "../../../../../../src/orchestration/app-service/executor/execution/saved-work-continuation.js"
import { createCommandKeeper } from "../../../../../../src/orchestration/app-service/runtime/command-keeper.js"
import { createRuntimeSupervisor } from "../../../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { workflowLaunchRetainedOperation } from "../../../../../../src/orchestration/modules/workflows/launch-operation.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/command-handover.js"
import { WHOLE_WORKFLOW } from "../../../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { holdReplyWait, REPLY_WAIT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/reply-wait-cells.js"
import { CONTINUATION_MESSAGES, isVisibleTurnEnd, turnEndEntryId } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import type { ConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { registerCapacityWaits } from "../../../../../../src/orchestration/session/control/capacity-wait.js"
import { putCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { readChatTurnEnd, readChatTurnEndEvidence } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { putHostedWorkflow } from "../../../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { interruptOwedWork, readOwedWork } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { readSessionMetadata } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { WORKFLOW_LAUNCH_OPERATION_KIND, workflowLaunchHost, type WorkflowLaunchOperation } from "../../../../../../src/orchestration/workflow-host/lifecycle/launch-operation-contract.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, resumeDispatch, supervisorBaseDeps, supervisorWithRunner, type SupervisorTestContext } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { handedOverRow } from "../../../agent-runtime/_command-handover-fixtures.js"
import { publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"

describe("continuation of saved work", () => {
  let ctx: SupervisorTestContext
  beforeEach(() => { ctx = createSupervisorTestContext() })
  afterEach(async () => {
    setSystemTime()
    await disposeSupervisorTestContext(ctx)
  })

  const reader = () => asAsyncEventReadSurface(ctx.store)
  const writer = () => ctx.runtime.runSync(EventStoreWriterService)

  async function changeConversation(sessionId: string, change: (tree: ConversationTree) => Promise<void>): Promise<void> {
    const session = await readSessionMetadata(reader(), sessionId)
    if (!session || session.kind === "workflow") throw new Error("Missing conversation owner")
    const tree = await tryOpenConversationTree({ conversationId: session.conversationId, sessionId, store: reader(), writer: writer() })
    if (!tree) throw new Error("Missing conversation tree")
    try {
      await change(tree)
    } finally {
      tree.dispose()
    }
  }

  async function cutChat(id: string, cut: "exit" | "person" | "crash" | "recovery" = "exit", wait?: "process" | "reply"): Promise<void> {
    await ctx.manager.createChat({ id, conversationId: `${id}-conversation` })
    await changeConversation(id, async (tree) => {
      await tree.appendMessage({ kind: "user", content: "Do the work." })
      if (wait) {
        const call = wait === "reply"
          ? { name: "message_session", input: { target: "session", to: "child", wait: true } }
          : { name: "process", input: { action: "wait", soft_timeout: 60 } }
        await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "wait", ...call }] })
        await tree.appendMessage({ kind: "toolResult", toolUseId: "wait", content: [{ type: "text", text: "Wait acknowledged." }], isError: false })
        if (wait === "reply") await holdReplyWait(writer(), id, { addresseeSessionId: "child", toolUseId: "wait", openedAtMs: Date.now() })
      }
      if (cut === "crash" || cut === "recovery") {
        const end = cut === "recovery" ? { reason: "crash", recovery: true } as const : { reason: "crash" } as const
        await tree.appendMessage({ kind: "user", content: "The process exited.", origin: "system" }, turnEndEntryId(end, id))
      } else {
        await createConversationTreeWriter({ tree }).commitTurnEnd(cut)
      }
    })
  }

  async function cutChild(id: string, parent: string, parentConversationId = `${parent}-conversation`): Promise<void> {
    await publishTestSubagent(ctx.manager, ctx.baseDir, id, parent, parentConversationId)
    await changeConversation(id, async (tree) => { await createConversationTreeWriter({ tree }).commitTurnEnd("exit") })
  }

  const commitResume = (sessionId: string) => changeConversation(sessionId, async (tree) => {
    await tree.appendMessage({ kind: "user", content: CONTINUATION_MESSAGES.resumed, origin: "system" })
  })

  function retainedLaunch(sessionId: string): WorkflowLaunchOperation {
    return {
      kind: WORKFLOW_LAUNCH_OPERATION_KIND, version: 1, operationId: "accepted", parentSessionId: sessionId,
      parentConversationId: `${sessionId}-conversation`, childSessionId: "reserved", toolUseId: "launch",
      parentEntryId: "launch-entry", acceptedAt: new Date().toISOString(), initiator: "person",
      launch: { workflowDefinitionId: "fixture-workflow", description: "Accepted work" },
    }
  }

  function continueCuts(overrides: Partial<Parameters<typeof continueOwedWork>[0]> = {}) {
    return continueOwedWork({
      reader: reader(), writer: writer(), manager: ctx.manager, lanes: ctx.lanes, settle: async () => {},
      dispatch: resumeDispatch(async () => { throw new Error("Unexpected resume") }),
      supervisor: { activateSession: async () => { throw new Error("Unexpected chat attach") } },
      workflows: { resumeWorkflow: async () => { throw new Error("Unexpected workflow resume") } },
      settled: () => {}, stopped: () => false,
      ...overrides,
    })
  }

  test("adopts commands before continuing nested chat children, the chat and workflow, workflow children, and then due capacity waits", async () => {
    await cutChat("chat")
    await cutChild("chat-child", "chat")
    await cutChild("nested-child", "chat-child")
    const workflow = await publishTestWorkflow(ctx.manager, { id: "workflow" })
    const workflowAgent = await startTestWorkflowMember(ctx.manager, ctx.store, workflow)
    await putHostedWorkflow(writer(), workflow)
    await cutChild("workflow-child", workflowAgent, "workflow-conversation")
    await ctx.manager.createChat({ id: "command-chat", conversationId: "command-conversation", initialState: "inactive" })
    await ctx.manager.createChat({ id: "capacity-chat" })
    await ctx.manager.createChat({ id: "future-chat" })
    const due = Date.now() - 1_000
    const future = Date.now() + 60_000
    await putCapacityWait(writer(), { sessionId: "capacity-chat", continuesAt: due })
    await putCapacityWait(writer(), { sessionId: "future-chat", continuesAt: future })
    for (const owner of [{ sessionId: "command-chat", conversationId: "command-conversation" }, { sessionId: workflowAgent, conversationId: "workflow-conversation" }]) {
      const row = handedOverRow(ctx.baseDir, owner)
      await writer().putInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, row)
    }

    const steps: string[] = []
    const keeper = createCommandKeeper({ reader: reader(), writer: writer(), manager: ctx.manager })
    const projectionReader = reader()
    using _sweepRead = spyOn(projectionReader, "sessionsWithInFlight").mockRejectedValueOnce(new Error("The project state reader is busy"))
    const handover = composeExecutorCommandHandover({
      reader: reader(), projectionReader, writer: writer(), userDataRoot: ctx.baseDir, keeper,
      launcher: {
        adoptOwned: async () => { steps.push("keeper adopted"); return { kind: "ended", record: { kind: "absent" } } },
        spawnOwned: async () => { throw new Error("Recorded commands must not launch") },
      },
    })
    const ledger = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    const dispatch = resumeDispatch(async ({ sessionId }) => { steps.push(sessionId); return { ok: true } })
    const workflows: Parameters<typeof continueOwedWork>[0]["workflows"] = {
      resumeWorkflow: async (id, address, options) => {
        expect(id).toBe(workflow)
        expect(address).toEqual(WHOLE_WORKFLOW)
        expect(options).toEqual({ wake: "exit" })
        steps.push(id)
        return { kind: "resumed", sessionId: id }
      },
    }
    const settled = () => {}
    try {
      const saved = createSavedWorkContinuation({
        adoptCommands: (signal) => adoptHandedOverCommands({
          ...handover, manager: ctx.manager, signal,
          supervisor: {
            activateSession: async () => true,
            ensureChatRunner: async (id) => ({ adoptHandedOver: async () => { steps.push(`host adopted ${id}`) } }),
          },
        }),
        continueCutWork: (stopped) => continueCuts({ stopped, dispatch, workflows }),
        continueCapacityWaits: (signal) => continueCapacityWaits({
          projectionReader: reader(), liveStore: reader(), lanes: ctx.lanes, ledger, dispatch, workflows, settled, signal,
        }),
        capacityTime: ledger.wakeAt,
      })
      await expect(saved.run()).rejects.toThrow("The project state reader is busy")
      expect(steps).toEqual([])
      expect(await saved.run()).toEqual({ pending: 0, at: due, next: future })
      expect(steps.slice(0, 4)).toEqual(["host adopted command-chat", "keeper adopted", "chat-child", "nested-child"])
      expect(steps.slice(4, 6).sort()).toEqual(["chat", "workflow"])
      expect(steps.slice(6)).toEqual(["workflow-child", "capacity-chat"])
      expect(ledger.held("capacity-chat")).toBe(true)
      expect(ledger.held("future-chat")).toBe(false)
    } finally {
      ledger.dispose()
      await keeper.close()
    }
  })

  test("a refusal writes a visible runtime interrupt while a throw stays owed and retries without repeating other resumes", async () => {
    await cutChat("refused")
    await cutChat("throws", "recovery")
    await cutChat("continues")
    await cutChat("person", "person")
    await cutChat("old-crash", "crash")
    await cutChat("already-resumed")
    await commitResume("already-resumed")
    let fail = true
    const resumed: string[] = []
    const dispatch = resumeDispatch(async ({ sessionId }) => {
      if (sessionId === "refused") return { ok: false, error: "The runner did not resume the turn" }
      if (sessionId === "throws" && fail) throw new Error("The state connection closed")
      resumed.push(sessionId)
      await commitResume(sessionId)
      return { ok: true }
    })

    const settled: string[] = []
    const attempt = () => continueCuts({ dispatch, settled: (id) => { settled.push(id) } })
    expect(await attempt()).toBe(1)
    expect(resumed).toEqual(["continues"])
    expect(settled.toSorted()).toEqual(["continues", "refused", "throws"])
    const refused = await readChatTurnEnd(reader(), "refused-conversation")
    expect(refused).toMatchObject({ end: { reason: "paused", pausedBy: "runtime" }, recorded: true })
    expect(isVisibleTurnEnd(refused?.end)).toBe(true)
    expect(await ctx.manager.read("refused")).toMatchObject({ lifecycleState: "inactive" })
    expect(await readOwedWork(reader(), "refused")).toBeUndefined()
    expect(await readOwedWork(reader(), "throws")).toMatchObject({ kind: "chat" })
    expect(await readChatTurnEnd(reader(), "throws-conversation")).toMatchObject({ end: { reason: "crash", recovery: true } })

    fail = false
    expect(await attempt()).toBe(0)
    expect(resumed).toEqual(["continues", "throws"])
    expect(await readOwedWork(reader(), "throws")).toBeUndefined()
  })

  test.each([false, true])("a second continuation waits for the first and does not start during shutdown (%p)", async (stop) => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const steps: string[] = []
    const saved = createSavedWorkContinuation({
      adoptCommands: async () => { steps.push("adopt") },
      continueCutWork: async () => {
        steps.push("cuts")
        entered.resolve()
        await release.promise
        return 0
      },
      continueCapacityWaits: async () => { steps.push("capacity"); return { pending: 0, next: null } },
      capacityTime: async () => null,
    })
    const first = saved.run()
    await entered.promise
    const second = saved.run()
    const settled = Promise.allSettled([first, second])
    try {
      await Promise.resolve()
      expect(steps).toEqual(["adopt", "cuts"])
      if (stop) saved.stop()
    } finally {
      release.resolve()
      await settled
    }
    expect(steps).toEqual(stop ? ["adopt", "cuts"] : ["adopt", "cuts", "capacity", "adopt", "cuts", "capacity"])
    expect((await settled).map(({ status }) => status)).toEqual(stop ? ["rejected", "rejected"] : ["fulfilled", "fulfilled"])
  })

  test("stop does not resume a queued workflow or consume its cut", async () => {
    const workflow = await publishTestWorkflow(ctx.manager, { id: "workflow" })
    await startTestWorkflowMember(ctx.manager, ctx.store, workflow)
    await putHostedWorkflow(writer(), workflow)

    const queued = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const holding = ctx.lanes.run(workflow, () => release.promise)
    const resumed: string[] = []
    const saved = createSavedWorkContinuation({
      adoptCommands: async () => {},
      continueCutWork: (stopped) => continueCuts({
        stopped,
        lanes: {
          run(id, task) {
            const waiting = ctx.lanes.run(id, task)
            queued.resolve(id)
            return waiting
          },
        },
        workflows: {
          resumeWorkflow: async (id) => {
            resumed.push(id)
            return { kind: "unavailable", message: "The host is stopping" }
          },
        },
      }),
      continueCapacityWaits: async () => ({ pending: 0, next: null }),
      capacityTime: async () => null,
    })
    const finished = Promise.allSettled([saved.run()])
    try {
      expect(await Promise.race([queued.promise, finished])).toBe(workflow)
      saved.stop()
    } finally {
      release.resolve()
      await Promise.all([holding, finished])
    }
    expect(await finished).toMatchObject([{ status: "rejected", reason: { message: "The executor stopped admitting saved work" } }])
    expect(resumed).toEqual([])
    expect(await readOwedWork(reader(), workflow)).toMatchObject({ kind: "workflow" })
  })

  test("reports a repair that could not be read without skipping other sessions", async () => {
    await cutChat("unreadable")
    await cutChat("readable")
    let unavailable = true
    const resumed: string[] = []
    const attempt = () => continueCuts({
      settle: async (ids) => {
        if (unavailable && ids.includes("unreadable")) throw new Error("State worker could not finish repair")
      },
      dispatch: resumeDispatch(async ({ sessionId }) => {
        resumed.push(sessionId)
        await commitResume(sessionId)
        return { ok: true }
      }),
    })
    expect(await attempt()).toBe(1)
    expect(resumed).toEqual(["readable"])
    expect(await readOwedWork(reader(), "unreadable")).toMatchObject({ kind: "chat" })
    unavailable = false
    expect(await attempt()).toBe(0)
    expect(resumed).toEqual(["readable", "unreadable"])
  })

  test("an interrupt already in the session lane wins over automatic resume and leaves retained work alone", async () => {
    await cutChat("interrupt")
    const operation = retainedLaunch("interrupt")
    await writer().putInFlight("interrupt", WORKFLOW_LAUNCH_OPERATION_KIND, operation.operationId, { ...operation })
    const release = Promise.withResolvers<void>()
    const listed = Promise.withResolvers<void>()
    const interrupting = ctx.lanes.run("interrupt", async () => {
      await release.promise
      return interruptOwedWork({ reader: reader(), writer: writer(), manager: ctx.manager, id: "interrupt", by: "person" })
    })
    const resumed: string[] = []
    const continuing = continueCuts({
      settle: async () => { listed.resolve() },
      dispatch: resumeDispatch(async ({ sessionId }) => { resumed.push(sessionId); return { ok: true } }),
    })
    await listed.promise
    release.resolve()
    expect(await interrupting).toBe(true)
    expect(await continuing).toBe(0)
    expect(resumed).toEqual([])
    expect(await readChatTurnEnd(reader(), "interrupt-conversation")).toMatchObject({ end: { reason: "paused", pausedBy: "person" } })
    expect(ctx.store.readInFlight("interrupt", WORKFLOW_LAUNCH_OPERATION_KIND).map(({ key }) => key)).toEqual([operation.operationId])
  })

  test("an owed chat uses ordinary Resume to settle a retained launch without starting a model turn", async () => {
    await cutChat("launching")
    const operation = retainedLaunch("launching")
    const commits: string[] = []
    const authority = workflowLaunchRetainedOperation.bind({
      reader: reader(), writer: writer(),
      hosts: composeRetainedOperationHosts([bindRetainedOperationHost(workflowLaunchHost, {
        commitLaunch: async (launch, cell) => {
          commits.push(launch.operationId)
          const retired = await writer().swapInFlight(cell.sessionId, cell.kind, cell.key, cell.raw, null)
          return retired ? { kind: "committed", dispatch: () => {} } : { kind: "retained" }
        },
        restoreLaunchTracking: async () => {},
        stopLaunch: async () => { throw new Error("Unexpected launch stop") },
        launchCut: async () => undefined,
        resumeLaunch: async () => { throw new Error("Unexpected launch resume") },
      })]),
    })
    await authority.accept({ sessionId: "launching", conversationId: "launching-conversation", operation: {
      kind: WORKFLOW_LAUNCH_OPERATION_KIND, key: operation.operationId, payload: operation,
    } })
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: async ({ sessionId }) => mockRunner(sessionId, {
        acceptRetainedOperation: async (held) => {
          await changeConversation(sessionId, (tree) => createConversationTreeWriter({ tree }).acceptRetainedOperation(held))
        },
        resume: () => { throw new Error("Retained work must not resume a model turn") },
        resumeCommitted: () => { throw new Error("Retained work must not resume a model turn") },
      }) }),
      retainedOperations: [authority],
    })
    try {
      expect(await continueCuts({
        dispatch: resumeDispatch(async ({ sessionId }) => {
          const resumed = await supervisor.resumeChat(sessionId)
          return resumed.ok ? { ok: true } : { ok: false, error: resumed.reason }
        }),
      })).toBe(0)
      expect(commits).toEqual(["accepted"])
      expect(ctx.store.readInFlight("launching", WORKFLOW_LAUNCH_OPERATION_KIND)).toEqual([])
    } finally {
      await supervisor.disposeAll()
    }
  })

  test.each(["ahead", "expired", "reply", "recovery"] as const)("reattaches the saved background wait (%s) without resuming a model turn", async (kind) => {
    const at = Date.now() - (kind === "ahead" ? 30_000 : 90_000)
    setSystemTime(at)
    await cutChat("waiting", kind === "recovery" ? "recovery" : "exit", kind === "reply" ? "reply" : "process")
    await cutChat("person", "person", "process")
    setSystemTime()
    const restored = kind === "reply" ? { replyWaitIds: ["wait"] } : {
      expiry: { seconds: 60, deadlineMs: at + 60_000 }, replyWaitIds: [], ...(kind === "recovery" ? { recovery: true as const } : {}),
    }
    const attached: string[] = []
    const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId, {
      hold: async () => { attached.push(sessionId); return NO_MODULE_RUNTIMES },
      resumeCommitted: () => { throw new Error("Restoration must not resume a model turn") },
    }))
    try {
      expect(await continueCuts({ supervisor })).toBe(0)
      expect(attached).toEqual(["waiting"])
      expect((await readChatTurnEndEvidence(reader(), "waiting-conversation", { restoreWait: true }))?.restoredWait).toEqual(restored)
    } finally {
      await supervisor.disposeAll()
    }
  })

  test("stop during the saved background-wait read leaves the chat owed without reattaching it", async () => {
    await cutChat("waiting", "exit", "reply")
    const waitingReader = reader()
    const readInFlight = waitingReader.readInFlight
    let stopped = false
    using _waitRead = spyOn(waitingReader, "readInFlight").mockImplementation(async (id, kind, prefix) => {
      const rows = await readInFlight(id, kind, prefix)
      if (kind === REPLY_WAIT_IN_FLIGHT_KIND) stopped = true
      return rows
    })
    const dispatched: string[] = []
    await continueCuts({
      stopped: () => stopped,
      dispatch: resumeDispatch(async ({ sessionId }) => { dispatched.push(sessionId); return { ok: true } }),
      supervisor: { activateSession: async (id) => { dispatched.push(id); return true } },
    })

    expect(stopped).toBe(true)
    expect(dispatched).toEqual([])
    expect(await readOwedWork(reader(), "waiting")).toMatchObject({ kind: "chat" })
  })

  test("a refused background-wait attach leaves the wait parked for the person", async () => {
    const at = Date.now() - 30_000
    setSystemTime(at)
    await cutChat("waiting", "exit", "process")
    setSystemTime()

    expect(await continueCuts({ supervisor: { activateSession: async () => false } })).toBe(0)
    const evidence = await readChatTurnEndEvidence(reader(), "waiting-conversation", { restoreWait: true })
    expect(evidence?.turnEnd).toMatchObject({ end: { reason: "paused", pausedBy: "runtime" }, recorded: true })
    expect(evidence?.restoredWait).toEqual({
      expiry: { seconds: 60, deadlineMs: at + 60_000 }, replyWaitIds: [], parkOnly: true,
    })
    expect(await readOwedWork(reader(), "waiting")).toBeUndefined()
  })
})
