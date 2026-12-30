import { afterEach, describe, expect, it, mock } from "bun:test"
import { FIXTURE_WORKFLOW_ID } from "../../../helpers/project-definitions.js"
import { NO_MODULE_RUNTIMES } from "../../../../src/infra/definitions/modules/module-runtime.js"
import { NO_MODULE_SERVICES } from "../../../../src/infra/definitions/modules/module-service.js"
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work.js"
import { registerLiveSessionControl } from "../../../../src/orchestration/session/control/live-session-control.js"
import { readRecipientState } from "../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { restoreReplyWaits, suspendReplyWaits } from "../../../../src/orchestration/session/control/messaging/reply-waits.js"
import { holdReplyWait } from "../../../../src/orchestration/session/conversation/reply-wait-cells.js"
import { recordChildWorkflowStartFailure } from "../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { readToolExecution } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection.js"
import type { AwaitedWorkItem } from "../../../../src/orchestration/session/control/background-work/background-work-progress.js"
import { createWorkflowLaunchLifecycle } from "../../../../src/orchestration/workflow-host/lifecycle/launch-lifecycle.js"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller.js"
import { chatRunner } from "../app-service/_frontend-projection-fixtures.js"
import { cleanupProjectRoots, createDeps, createMockManager, seedWorkflowRequest } from "./_workflow-controller-fixtures"
import { createMockWorkflowHosts } from "./_workflow-host-fixtures"
import { seedModelWorkflowCall } from "./_workflow-progress-fixtures.js"
import { bindModuleHost, composeModuleHosts } from "../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import { workflowLaunchHost } from "../../../../src/orchestration/workflow-host/lifecycle/launch-operation-contract.js"
import { createChildSessionControl } from "../../../../src/orchestration/session/control/messaging/child-session-control.js"
import { createProcessTool } from "../../../../src/orchestration/agent-runtime/tools/sessions/process.js"
import { createWaitToolPolicy } from "../../../../src/orchestration/agent-runtime/loop/agent-loop-wait.js"
import { processSettled } from "../../../helpers/process-settled.js"
import { dispatchedToolContext } from "../../../helpers/dispatched-tool-context.js"
import { projectFolders } from "../../../helpers/directories.js"

afterEach(cleanupProjectRoots)

describe("workflow parent restoration", () => {
  it.each<[string, { path?: string; summary?: string }, string, string | undefined]>([
    ["the call's summary", { summary: "Repair the feed" }, "Repair flow", "Repair the feed"],
    ["the file's name without a summary", {}, "Repair flow", "Repair"],
    ["the name that a generic file declares", { path: "workflow.workflow.yaml" }, "Repair flow", "Repair flow"],
    ["nothing when every name is generic", { path: "workflow.workflow.yaml" }, "Workflow", undefined],
  ])("names an awaited workflow by %s", async (_case, call, workflowName, expected) => {
    const manager = createMockManager()
    let awaited: readonly AwaitedWorkItem[] = []
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {}, onAwaitedWorkChanged: (work) => { awaited = work } })
    await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
    const deps = createDeps({ manager, workflowHosts: createMockWorkflowHosts(), openChatRunner: async () => ({ ...chatRunner("parent"), backgroundTasks: tasks }) })
    await seedWorkflowRequest(deps, "child", "Saved request", { parentSessionId: "parent", toolUseId: "launch" })
    await seedModelWorkflowCall(deps, "parent", "launch", "Saved request", call)
    try {
      await createWorkflowLaunchLifecycle(deps).track("child", workflowName, "new")
      expect(awaited).toEqual([{ kind: "workflow", workflowId: "child", ...(expected === undefined ? {} : { name: expected }) }])
    } finally {
      await tasks.terminateAll()
    }
  })

  it.each(["idle attachment with tracking and reply wait", "parent attachment", "stop", "repeated resume with an earlier run notice", "failed resume"] as const)("restores a launched workflow after its parent restarts: %s", async (assertion) => {
    const manager = createMockManager()
    const workflowHosts = createMockWorkflowHosts()
    // A notice of the earlier run commits only after a Resume started the next run.
    const earlierRunNotice = Promise.withResolvers<void>()
    const parentTasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (_text, key) => key === "workflow-completion:child:1" ? earlierRunNotice.promise : undefined })
    const notices: string[] = []
    const stepTasks = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: (text) => { notices.push(text) } })
    await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
    let unregister: (() => void) | undefined
    const hold = mock(async () => NO_MODULE_RUNTIMES)
    const send = mock(async () => "accepted" as const)
    const resume = mock(() => true)
    const openChatRunner = mock(async () => {
      unregister ??= registerLiveSessionControl(deps.projectionReader, {
        sessionId: "parent", state: async () => "waiting_on_work",
        deliver: async () => ({ status: "delivered", startsTurn: false }), notify: async () => true,
      })
      return { ...chatRunner("parent"), backgroundTasks: parentTasks, hold, send, resume }
    })
    const deps = createDeps({ manager, workflowHosts, openChatRunner,
      reconcileChildSessionCompletions: async () => ({ reconciledCount: 1, workflowAggregateReads: 1, durableTerminalChildSessionIds: ["child"] }),
    })
    await seedWorkflowRequest(deps, "child", "Saved request", { parentSessionId: "parent", toolUseId: "original-launch" })
    await seedModelWorkflowCall(deps, "parent", "original-launch", "Saved request")
    await holdReplyWait(deps.eventWriter, "child", { addresseeSessionId: "parent", toolUseId: "saved-question", openedAtMs: Date.now() })
    let started: Parameters<typeof workflowHosts.start>[0] | undefined
    workflowHosts.start = mock(async (options) => {
      started = options
      await options.onPrepared?.()
      await restoreReplyWaits({
        projectionReader: deps.projectionReader, eventWriter: deps.eventWriter,
        addresseeState: async (id) => readRecipientState(deps, id, await manager.read(id)),
        lineage: async (id) => id === "child" ? ["child", "parent"] : [id],
      }, { sessionId: "child", tasks: stepTasks }, async () => "Parent")
      return options.sessionId
    })
    const controller = createWorkflowController(deps)
    try {
      expect(await controller.resumeWorkflow("child")).toEqual({ kind: "resumed", sessionId: "child" })
      if (assertion === "parent attachment") {
        parentTasks.stopAdmission()
        await parentTasks.terminateAll()
        const replacement = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
        const children = createChildSessionControl({
          manager, reader: deps.eventReader, projectionReader: deps.projectionReader, writer: deps.eventWriter,
          ...projectFolders(deps.projectRoot), modules: NO_MODULE_SERVICES, deliverNotification: async () => true,
          hosts: () => composeModuleHosts([bindModuleHost(workflowLaunchHost, controller)]),
          interrupt: async () => false,
        })
        try {
          await children.restoreTracking("parent", replacement)
          const tool = createProcessTool(replacement)
          const context = dispatchedToolContext({ executionCwd: deps.projectRoot, userDataRoot: `${deps.projectRoot}/.test-account`, ...projectFolders(deps.projectRoot), artifactScopeId: "parent", retrievalSessionId: "parent" })
          const result = await tool.execute({ action: "wait", soft_timeout: 60 }, context)
          expect(result.outcome).toBe("ok")
          let parked = false
          const notifications: string[] = []
          createWaitToolPolicy(
            () => replacement.awaitedTaskCount() > 0,
            () => { parked = true },
            (notice) => { notifications.push(notice) },
          ).settleWaitCalls([{ id: "wait", name: "process", input: { action: "wait", soft_timeout: 60 } }])
          expect(parked).toBe(true)
          expect(notifications).toEqual([])
          expect(replacement.processRecord("child")?.status).toBe("running")
          expect((await tool.execute({ action: "list" }, context)).content).toContain("child")
          expect((await tool.execute({ action: "status", process_id: "child" }, context)).content).toContain("running")
          const waiting = processSettled(replacement, "child")
          await started?.onCoreCompleted?.("child", { completed: true, attemptsCompleted: 1, attemptsTotal: 1, tokens: 0, cost: 0 })
          expect(await waiting).toBe(true)
          expect(replacement.awaitedTaskCount()).toBe(0)
          expect(replacement.activeBackgroundCommands()).toEqual([])
        } finally {
          await replacement.terminateAll()
        }
      } else if (assertion === "idle attachment with tracking and reply wait") {
        expect(openChatRunner).toHaveBeenCalledWith("parent")
        expect(hold).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()
        expect(resume).not.toHaveBeenCalled()
        expect(stepTasks.awaitedTaskCount()).toBe(1)
        expect(notices).toEqual([])
        expect(parentTasks.awaitedTaskCount()).toBe(1)
        expect(parentTasks.activeBackgroundCommands()).toMatchObject([{ id: "child", description: "Saved request", toolUseId: "original-launch" }])
        const waiting = processSettled(parentTasks, "child")
        await started?.onCoreCompleted?.("child", { completed: true, attemptsCompleted: 1, attemptsTotal: 1, tokens: 0, cost: 0 })
        expect(await waiting).toBe(true)
        expect(parentTasks.awaitedTaskCount()).toBe(0)
      } else {
        if (assertion === "failed resume") {
          await recordChildWorkflowStartFailure({ reader: deps.eventReader, projectionReader: deps.projectionReader, writer: deps.eventWriter, parentSessionId: "parent", toolUseId: "original-launch", childSessionId: "child", workflowDefinitionId: FIXTURE_WORKFLOW_ID })
          await started?.onCoreCompleted?.("child", { completed: false, attemptsCompleted: 0, attemptsTotal: 1, tokens: 0, cost: 0, reason: "Step failed" })
          expect(parentTasks.awaitedTaskCount()).toBe(0)
        }
        const notice = assertion === "repeated resume with an earlier run notice" ? parentTasks.deliverDurableSubagentNotification({ key: "workflow-completion:child:1", text: "Workflow failed" }) : undefined
        if (assertion !== "stop") {
          expect(await controller.resumeWorkflow("child")).toEqual({ kind: "resumed", sessionId: "child" })
          expect(parentTasks.awaitedTaskCount()).toBe(1)
        }
        earlierRunNotice.resolve()
        await notice
        expect(parentTasks.awaitedTaskCount()).toBe(1)
        const waiting = processSettled(parentTasks, "child")
        expect(parentTasks.terminate("original-launch")).toBe(true)
        expect(await waiting).toBe(true)
        expect(workflowHosts._abortCalls).toContain("child")
        if (assertion === "failed resume") {
          expect((await readToolExecution(deps.projectionReader, "parent", "original-launch"))?.resultOutcome).toBe("stopped")
          expect((await deps.projectionReader.readLatestByAggregateAndTypes("session:parent", ["tool.result.recorded", "workflow.tool_result.corrected"])).map((fact) => [fact.type, fact.payload.outcome])).toEqual([["tool.result.recorded", "error"], ["workflow.tool_result.corrected", "stopped"]])
        }
      }
    } finally {
      suspendReplyWaits(deps.projectionReader)
      await stepTasks.terminateAll()
      await parentTasks.terminateAll()
      unregister?.()
    }
  })
})
