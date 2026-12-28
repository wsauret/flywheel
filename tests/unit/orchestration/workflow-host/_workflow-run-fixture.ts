import { contentEvidence } from "../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import type { AsyncEventStateReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { reconcileChildSessionCompletions } from "../../../../src/orchestration/session/control/children/child-session-reconciliation.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { redactMessage } from "../../../../src/orchestration/session/conversation/redact-message.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { recordChildWorkflowStartFailure } from "../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { liveWorkflowControl } from "../../../../src/orchestration/session/control/live-session-control.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createWorkflowLaunchLifecycle } from "../../../../src/orchestration/workflow-host/lifecycle/launch-lifecycle.js"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish.js"
import type { WorkflowHosts } from "../../../../src/orchestration/workflow-host/host-collection.js"
import { createWorkflowHosts } from "../../../../src/orchestration/modules/workflows/host-collection.js"
import { childSessionProjectionAttachment } from "../../../../src/orchestration/session-store/child-session-projection.js"
import type { WorkflowDefinition } from "../../../../src/workflows/schema/workflow-schema.js"
import type { WorkflowDeps } from "../../../../src/orchestration/agent-runtime/runner/workflow-deps.js"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { cleanupProjectRoots, createDeps, makeWorkflowDeps } from "./_workflow-controller-fixtures.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { projectFolders } from "../../../helpers/directories.js"

const contexts: ReturnType<typeof createSupervisorTestContext>[] = []
const hosts: WorkflowHosts[] = []

/** Ends every run and context that a test made. A suite that uses this fixture runs it after each test. */
export async function disposeWorkflowRuns(): Promise<void> {
  for (const host of hosts.splice(0)) await host.disposeAll("runtime")
  cleanupProjectRoots()
  for (const ctx of contexts.splice(0)) {
    await ctx.sessionStore.disposeAll()
    await disposeSupervisorTestContext(ctx)
  }
}

/** A supervisor context that `disposeWorkflowRuns` ends. */
export function runContext() {
  const ctx = createSupervisorTestContext()
  contexts.push(ctx)
  return ctx
}

export function servedHosts(ctx: ReturnType<typeof createSupervisorTestContext>, reader: AsyncEventStateReadSurface): WorkflowHosts {
  const collection = createWorkflowHosts({ runtime: ctx.runtime, projectionReader: reader, writer: ctx.store, attachChildProjection: childSessionProjectionAttachment(ctx.sessionStore), served: true })
  hosts.push(collection)
  return collection
}

/** A launched run of `options.workflow` on `options.workflowDeps`, by default a zero-agent workflow over an empty list.
 *  `options.beforeStart` runs after publication, before the host starts the run. */
export async function workflowRun(firstReport: "pending" | "fails" | "delayed", resumeStartFailure = false, summary?: string, options: { readonly workflow?: WorkflowDefinition; readonly workflowDeps?: WorkflowDeps; readonly beforeStart?: () => void } = {}) {
  const ctx = runContext()
  const reader = ctx.runtime.runSync(EventReaderService)
  const parentSessionId = await ctx.manager.createChat({ id: "parent", name: "Parent" })
  const parent = await ctx.manager.read(parentSessionId)
  if (parent?.kind !== "chat") throw new Error("missing parent")
  const workflow = options.workflow ?? loadedWorkflow({
    id: "empty-list", name: "Empty list",
    input: { fields: { items: { type: "list", description: "Targets", max: 1, unique: "id", of: { type: "object", fields: { id: { type: "string", description: "Target" } } } } } },
    phases: [{ phase: "work", over: "input.items", brief: "Do the work.", writes: [] }],
  })
  const base = options.workflowDeps ?? makeWorkflowDeps()
  const definitionRevision = base.definitions.captureRevision()
  const prepared = await prepareWorkflowLaunch({
    workflow, description: "No targets", deps: base, authProfileId: "default", projectRoot: ctx.baseDir, definitionRevision,
    ...options.workflow === undefined ? { input: { items: resumeStartFailure ? [{ id: "one" }] : [] } } : {},
  })
  const input = { source: { kind: "path", path: `${workflow.id}.workflow.yaml` }, description: "No targets", summary: "No targets" }
  const evidence = contentEvidence(JSON.stringify(input))
  const writer = createSessionFactWriter({ sessionId: parentSessionId, writer: ctx.store })
  await writer.record({
    type: "tool.input.completed", version: 2, actor: "agent",
    payload: {
      toolUseId: "launch", providerCallId: "launch", providerToolName: "workflow", toolName: "workflow", input,
      inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview,
      executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request",
    },
  })
  writer.dispose()
  await ctx.manager.publishWorkflow({
    id: "child", ...prepared, ...(summary === undefined ? {} : { summary }),
    launchedFrom: { parentSessionId, conversationId: parent.conversationId, workflowDefinitionId: workflow.id, toolUseId: "launch", description: "No targets" },
    facts: prepared.workflowFacts,
  })
  // The parent is a live chat whose one conversation writer commits each
  // offered completion in turn and retires its hold, as its runner does.
  let commits = Promise.resolve()
  const commitNotification = async ({ key, text }: { key?: string; text: string }) => {
    const tree = key === undefined ? undefined : await tryOpenConversationTree({ conversationId: parent.conversationId, sessionId: parentSessionId, store: reader, writer: ctx.store })
    if (!tree || key === undefined) return false
    const [append] = await tree.prepareMessagesAppend([{ id: key, message: redactMessage({ kind: "user", content: text, replyRequired: true }, false) }])
    tree.dispose()
    if (append) await ctx.store.appendBatch([{ ...append, inFlight: [{ op: "drop", kind: QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, key }] }])
    return true
  }
  const reconcile = () => reconcileChildSessionCompletions({
    parentSessionId, reader, projectionReader: reader, writer: ctx.store,
    deliverNotification: (notification) => {
      const committed = commits.then(() => commitNotification(notification))
      commits = committed.then(() => {}, () => {})
      return committed
    },
  })
  if (resumeStartFailure) {
    await recordChildWorkflowStartFailure({
      parentSessionId, reader, projectionReader: reader, writer: ctx.store, toolUseId: "launch", childSessionId: "child", workflowDefinitionId: workflow.id,
    })
    // The parent reads the start failure before the person resumes the run.
    await reconcile()
  }
  const resumed = Promise.withResolvers<void>()
  const continueRun = Promise.withResolvers<void>()
  let reconcilePriorFailure = resumeStartFailure
  const projectionReader = {
    ...reader,
    readSlice: async (slice: Parameters<typeof reader.readSlice>[0]) => {
      if (reconcilePriorFailure && slice.aggregateId === "workflow:child" && liveWorkflowControl(reader, "child")) {
        reconcilePriorFailure = false
        await reconcile()
        resumed.resolve()
        await continueRun.promise
      }
      return reader.readSlice(slice)
    },
  }
  const reported = Promise.withResolvers<void>()
  const releaseReport = Promise.withResolvers<void>()
  let reports = 0
  const workflowHosts = servedHosts(ctx, resumeStartFailure ? projectionReader : reader)
  const lifecycle = createWorkflowLaunchLifecycle(createDeps({
    ...ctx, workflowHosts, ...projectFolders(ctx.baseDir), executionCwd: ctx.baseDir,
    eventReader: reader, projectionReader: reader, eventWriter: ctx.store,
    reconcileChildSessionCompletions: async () => {
      reports += 1
      if (reports > 1) return reconcile()
      if (firstReport === "delayed") await releaseReport.promise
      if (firstReport === "fails") throw new Error("parent writer unavailable")
      return { reconciledCount: 0, workflowAggregateReads: 0, durableTerminalChildSessionIds: [] }
    },
  }))
  const tracking = await lifecycle.track("child", workflow.name, "new")
  options.beforeStart?.()
  const ended = Promise.withResolvers<void>()
  const names: { label: string; shortLabel: string }[] = []
  await workflowHosts.start({
    sessionId: "child", description: "No targets", workflow, startMode: resumeStartFailure ? "operator_resume" : "launch",
    ...projectFolders(ctx.baseDir), executionCwd: ctx.baseDir, manager: ctx.manager,
    workflowDeps: { ...base, definitionRevision },
    onSessionName: (labels) => { names.push(labels) },
    onCoreCompleted: async (id, result) => {
      try { return await lifecycle.notifyOriginCoreCompleted(id, result) }
      finally { reported.resolve() }
    },
    onRunnerDone: async (id, result) => { await lifecycle.handleRunnerDone(id, result); ended.resolve() },
    onRunnerError: async (id, error) => { await lifecycle.handleRunnerError(id, error); ended.resolve() },
  })
  return { ctx, workflowHosts, reader, lifecycle, tracking, resumed: resumed.promise, continueRun: continueRun.resolve, reported: reported.promise, releaseReport: releaseReport.resolve, ended: ended.promise, reconcile, reports: () => reports, names }
}
