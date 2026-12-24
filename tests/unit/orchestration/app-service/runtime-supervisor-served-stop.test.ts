import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, mockWorkflowRunner, resumeDispatch, supervisorBaseDeps } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { continueOwedWork } from "../../../../src/orchestration/app-service/executor/execution/owed-work-continuation.js"
import { registerTestChildRun } from "../../../helpers/live-child-run.js"
import { createKeyedLanes } from "../../../../src/infra/async/ordered-lane.js"
import { CONTINUATION_MESSAGES, interruptedTurnEnd, turnEndEntryId } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { putHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { readChatTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import type { SessionStore } from "../../../../src/orchestration/session-store/types.js"
import { createSessionStore } from "../../../../src/orchestration/session-store/store.js"
import type { ChatRunnerDeps } from "../../../../src/orchestration/chat/runner.js"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures.js"
import { publishWorkerAttempt } from "../workflow-host/_workflow-host-fixtures.js"
import { CONVERSATION, STEP, WORKFLOW, handoffCall, scriptedWorker } from "../workflow-host/_worker-step-fixtures.js"
import { attemptBrief } from "../../../helpers/attempt-brief.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { continuationService, createUnstartedChild, heldRunner, runs, subagentChildHarnesses } from "../modules/subagents/_subagent-child-fixtures.js"
import { predecessorChat, successorContinues } from "./_session-recovery-fixture.js"

const createHarness = subagentChildHarnesses()

test("a child continues its same run and reads its recorded crash after the parent host returns", async () => {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  const host = continuationService(harness, runner.createAgent)
  try {
    const { childSessionId: sessionId, childConversationId: conversationId } = await createUnstartedChild(harness.manager, harness.projectRoot)
    const { reader, writer, manager } = harness
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
    if (!tree) throw new Error("missing child tree")
    try {
      await tree.appendMessage({ kind: "user", content: "The process exited.", origin: "system" }, turnEndEntryId({ reason: "crash", recovery: true }, sessionId))
    } finally {
      tree.dispose()
    }
    const resumed: string[] = []
    expect(await continueOwedWork({
      reader, writer, manager, lanes: createKeyedLanes(), settle: async () => {}, stopped: () => false, settled: () => {}, endSavedScripts: async () => {},
      supervisor: { activateSession: async () => { throw new Error("not a chat") } },
      dispatch: resumeDispatch(async (mutation) => {
        const result = await host.service.resume(mutation.sessionId)
        resumed.push(mutation.sessionId)
        return result.outcome === "ok" ? { ok: true } : { ok: false, error: result.content }
      }),
      workflows: { resumeWorkflow: async () => { throw new Error("not a workflow") } },
    })).toBe(0)
    expect(resumed).toEqual([sessionId])
    expect(runs(harness.store, sessionId)).toEqual([expect.objectContaining({ childRunId: "run-1", continuationCount: 1 })])
    const conversation = runner.options[0]?.conversation
    if (conversation?.kind !== "durable-tree") throw new Error("missing resumed child context")
    expect(conversation.priorMessages.map((message) => message.content)).toContain(CONTINUATION_MESSAGES.unexpected_exit)
  } finally {
    await host.close()
    await harness.close()
  }
})

describe("RuntimeSupervisor served stop", () => {
  let ctx: SupervisorTestContext
  beforeEach(() => { ctx = createSupervisorTestContext() })
  afterEach(async () => { await disposeSupervisorTestContext(ctx) })

  test.each(["empty", "handoff"])("a workflow cut at a control boundary (%s) completes one handoff across both hosts", async (boundary) => {
    const authority = handoverAuthority({ reader: ctx.store, writer: ctx.runtime.runSync(EventStoreWriterService) })
    const { reader, writer } = authority
    const { manager } = await publishWorkerAttempt({ projectRoot: ctx.baseDir, reader, writer, workflowId: WORKFLOW, attemptId: STEP.id, conversationId: CONVERSATION })
    const calls: string[] = []
    const run = (summary: string) => scriptedWorker(ctx.baseDir, authority, [handoffCall({ summary })], () => { calls.push(summary) })(STEP, attemptBrief("work"), undefined, CONVERSATION)
    if (boundary === "handoff") expect((await run("original")).handoffContent).toMatchObject({ summary: "original" })
    // The control commit that would have settled the attempt never landed.
    await putHostedWorkflow(writer, WORKFLOW)
    let result: Awaited<ReturnType<typeof run>> | undefined
    expect(await continueOwedWork({
      reader, writer, manager, lanes: ctx.lanes, settle: async () => {}, stopped: () => false, settled: () => {}, endSavedScripts: async () => {},
      supervisor: { activateSession: async () => { throw new Error("not a chat") } },
      dispatch: async () => { throw new Error("not a chat or child") },
      workflows: { resumeWorkflow: async (sessionId) => {
        expect(sessionId).toBe(WORKFLOW)
        result = await run("successor")
        return { kind: "resumed", sessionId }
      } },
    })).toBe(0)
    const expected = boundary === "handoff" ? "original" : "successor"
    expect(calls).toEqual([expected])
    expect(result).toMatchObject({ output: "completed", handoffContent: { summary: expected } })
  })

  test("an empty chat a tab holds survives a stop, and the successor takes its first message and titles it", async () => {
    // The tab's client holds the project as the service stops.
    const withRunner = (sessionStore: SessionStore, onRunner: (deps: ChatRunnerDeps) => void = () => {}) => createRuntimeSupervisor({
      ...supervisorBaseDeps(ctx, sessionStore, { createRunner: async (deps) => { onRunner(deps); return mockRunner(deps.sessionId) } }),
      clientsHold: () => true,
    })
    const predecessor = withRunner(ctx.sessionStore)
    const blankId = await predecessor.openSessionRuntime()
    // The tab's keeper attached the runner; the person has typed nothing yet.
    await predecessor.ensureChatRunner(blankId)

    await predecessor.disposeAll()

    const kept = await ctx.manager.read(blankId)
    if (kept?.kind !== "chat") throw new Error("the stop removed the empty chat")
    expect(kept.lifecycleState).toBe("inactive")
    // The successor serves the same durable state from a fresh store. The
    // tab's keeper activates the chat again, and the executor adopts a
    // durable chat that holds no message, as it does for any such activation.
    let successorRunner: ChatRunnerDeps | undefined
    const successor = withRunner(createSessionStore(ctx.runtime, ctx.runtime.runSync(EventReaderService)), (deps) => { successorRunner = deps })
    successor.adoptBlankChat({ sessionId: blankId, conversationId: kept.conversationId, description: kept.label })
    await expect(successor.sendChat(blankId, "draft typed before the update")).resolves.toEqual({ ok: true })
    expect(successorRunner?.generateTitleForNextMessage).toBe(true)
    await successor.disposeAll()
  })

  test("an ordinary stop cuts a live turn and leaves it active for the next runtime", async () => {
    const writer = ctx.runtime.runSync(EventStoreWriterService)
    const reader = ctx.runtime.runSync(EventReaderService)
    const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
    let stop: Promise<void> | undefined
    try {
      expect(await supervisor.sendChat(sessionId, "Run the fixture turn.")).toEqual({ ok: true })
      await model.requested
      stop = supervisor.disposeAll()
      await model.aborted
      model.unwind()
      await stop

      expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("active")
      expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual(interruptedTurnEnd("exit"))
      expect(await successorContinues(ctx, writer)).toEqual({
        resumed: [sessionId],
        dispatched: [],
      })
    } finally {
      model.unwind()
      await (stop ?? supervisor.disposeAll())
    }
  })

  test.each([false, true])("stop still cuts the workflow and chat when a child fails to close (planned replacement: %s)", async (handsOver) => {
    const reader = ctx.runtime.runSync(EventReaderService)
    const order: string[] = []
    const releaseTransfer = Promise.withResolvers<void>()
    const transferStarted = Promise.withResolvers<void>()
    const workflow = mockWorkflowRunner(WORKFLOW, {
      transferForegroundForReplacement: async () => { order.push("workflow transfer"); await releaseTransfer.promise },
      interruptForExit: async () => { order.push("workflow cut") },
    })
    const releaseChild = registerTestChildRun(reader, {
      sessionId: "child", runId: "child-run", parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "dispatch",
      stop: () => {},
      async interrupt(by) { order.push(`child cut: ${by}`); throw new Error("child did not settle") },
    })
    const deps = supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: async (runner) => mockRunner(runner.sessionId, {
      transferForegroundForReplacement: async () => { order.push("chat transfer"); transferStarted.resolve(); await releaseTransfer.promise },
      prepareForShutdown: (by) => { order.push(`chat cut: ${by}`) },
    }) })
    const supervisor = createRuntimeSupervisor({
      ...deps, served: true, beginStop: () => handsOver,
      // The scripts stop before any held command moves, so none reads the move as its command's result (ARCH-TOOLS-030).
      stopModuleWork: async () => { order.push("scripts stop"); await Bun.sleep(1); order.push("scripts stopped") },
      workflowHosts: { ...ctx.workflowHosts, allIds: () => [WORKFLOW], get: () => workflow },
    })
    let stop: Promise<void> | undefined
    try {
      const sessionId = await supervisor.openSessionRuntime()
      await supervisor.ensureChatRunner(sessionId)
      stop = supervisor.disposeAll()
      if (handsOver) {
        await transferStarted.promise
        expect(order).toEqual(["scripts stop", "scripts stopped", "chat transfer", "workflow transfer"])
      }
      releaseTransfer.resolve()
      await stop

      expect(order).toEqual([
        ...(handsOver ? ["scripts stop", "scripts stopped", "chat transfer", "workflow transfer"] : []),
        "child cut: exit", "workflow cut", "chat cut: exit",
      ])
    } finally {
      releaseTransfer.resolve()
      releaseChild()
      await (stop ?? supervisor.disposeAll())
    }
  })
})
