import { queueFactsForState } from "../../../../src/workflows/view/view-diff.js"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface, type AsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { NO_MODULE_SERVICES } from "../../../../src/infra/definitions/modules/module-service.js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import type { StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types.js"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { SessionAuthAdmission } from "../../../../src/orchestration/auth/session-auth-profile.js"
import type { WorkflowDeps } from "../../../../src/orchestration/agent-runtime/runner/workflow-deps.js"
import { createChatRunner } from "../../../../src/orchestration/chat/runner.js"
import { composeModuleProtocolRuntimes } from "../../../../src/orchestration/app-service/module-protocol-host.js"
import { continueOwedWork } from "../../../../src/orchestration/app-service/executor/execution/owed-work-continuation.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { subagentsModule } from "../../../../src/orchestration/modules/subagents.js"
import { buildDurableSubagentCreated, buildSubagentPrompted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { createConversationTree, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId, type TurnInterruption } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { putHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import type { WorkflowView } from "../../../../src/workflows/view/types.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, supervisorBaseDeps, testSessionAuthAdmission, resumeDispatch, type SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { newTestRunner } from "../../../helpers/agent-runner.js"
import { asModelClient } from "../agent-runtime/_model-client.js"
import { repoDefinitions } from "../../../helpers/project-definitions.js"
import { workflowControlInitializedEvent } from "../../workflows/vm/_workflow-control-fixtures.js"
import { roleCapture } from "../../../helpers/role-capture.js"

/** A SQLite-backed project for recovery scenarios. */
export async function withProject(run: (ctx: SupervisorTestContext, writer: AsyncEventWriter) => Promise<void>): Promise<void> {
  const ctx = createSupervisorTestContext()
  try {
    await run(ctx, ctx.runtime.runSync(EventStoreWriterService))
  } finally {
    await disposeSupervisorTestContext(ctx)
  }
}

/** Appends one message to the conversation, under `id` when given. */
export async function append(ctx: SupervisorTestContext, writer: AsyncEventWriter, sessionId: string, conversationId: string, message: ConversationMessage, id?: string): Promise<void> {
  const handle = { conversationId, sessionId, store: asAsyncEventReadSurface(ctx.store), writer }
  const tree = await tryOpenConversationTree(handle) ?? await createConversationTree(handle)
  try {
    await tree.appendMessage(message, id)
  } finally {
    tree.dispose()
  }
}

export const userTurn: ConversationMessage = { kind: "user", content: "Do the fixture work.", origin: "human" }

/** Records the turn end of an interrupt by `by`, as its interrupt records it. */
export async function recordTurnEnd(ctx: SupervisorTestContext, writer: AsyncEventWriter, sessionId: string, conversationId: string, by: TurnInterruption): Promise<void> {
  const end = interruptedTurnEnd(by)
  await append(ctx, writer, sessionId, conversationId, { kind: "user", content: interruptedTurnMessage(end.pausedBy, false), origin: "system" }, turnEndEntryId(end, crypto.randomUUID()))
}

/** An active chat that ended on an exit cut. */
export async function cutChat(ctx: SupervisorTestContext, writer: AsyncEventWriter, crash = false): Promise<{ readonly sessionId: string; readonly conversationId: string }> {
  const conversationId = `conversation-${crypto.randomUUID()}`
  const sessionId = await ctx.manager.createChat({ conversationId })
  await append(ctx, writer, sessionId, conversationId, userTurn)
  if (crash) await append(ctx, writer, sessionId, conversationId, { kind: "user", content: "The process exited.", origin: "system" }, turnEndEntryId({ reason: "crash", recovery: true }, sessionId))
  else await recordTurnEnd(ctx, writer, sessionId, conversationId, "exit")
  return { sessionId, conversationId }
}

export const WORKFLOW = "flow"
export const STEP_CONVERSATION = "step-conversation"
export const SIBLING_CONVERSATION = "sibling-conversation"

/** A hosted workflow whose current attempt, if any, ended on an exit cut. */
export async function cutWorkflow(ctx: SupervisorTestContext, writer: AsyncEventWriter, phase: "between" | "single" | "parallel" = "single"): Promise<void> {
  const first = { id: "step-1", definitionId: "implement", lastConversationId: STEP_CONVERSATION }
  const second = { id: "step-2", definitionId: "review", lastConversationId: SIBLING_CONVERSATION }
  const members = phase === "between" ? [] : phase === "parallel" ? [first, second] : [first]
  const queue: WorkflowView = {
    tree: { nodes: phase === "between" ? [] : [
      { id: "step-1:phase", kind: "phase", form: phase, phaseId: "implement", label: "Implement", parentId: null, disposition: "running" },
      ...members.map(({ id, definitionId }) => ({ id, kind: "agent" as const, definitionId, label: definitionId, parentId: "step-1:phase", disposition: "running" as const, attempts: 1, currentAttemptId: id })),
    ] },
    attempts: members.map((member) => ({ ...member, briefId: member.definitionId, workflowDefinitionId: "implement", name: member.definitionId, status: "running", writes: [], resumeRevertCount: 0 })),
    cursor: 0,
    status: "running",
    mutationLog: [],
  }
  await writer.append(workflowControlInitializedEvent(WORKFLOW, 0))
  await writer.appendBatch(queueFactsForState(null, queue).map((fact) => ({ aggregateId: `workflow:${WORKFLOW}`, timestamp: 0, sessionId: WORKFLOW, ...fact })))
  for (const { lastConversationId } of members) {
    await append(ctx, writer, WORKFLOW, lastConversationId, userTurn)
    await recordTurnEnd(ctx, writer, WORKFLOW, lastConversationId, "exit")
  }
  const now = new Date(0).toISOString()
  await writer.append({
    aggregateId: `workflow:${WORKFLOW}`, sessionId: WORKFLOW, timestamp: 0, actor: "flywheel",
    type: "workflow.run.registered", version: 1,
    payload: {
      settings: { workflowDefinitionId: "implement", label: "Implement", executionCwd: ctx.baseDir, createdAt: now, lastUpdated: now, roleAssignments: { defaults: {}, overrides: {} } },
      request: "Do the fixture work",
      launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "launch" },
    },
  })
  await putHostedWorkflow(writer, WORKFLOW)
}

export const CHILD = "child"
export const CHILD_CONVERSATION = "child-conversation"
export const CHILD_RUN = "run"

/** A running child, as its dispatch records it. */
export async function runningChild(ctx: SupervisorTestContext): Promise<void> {
  await ctx.manager.createChat({ id: "parent", conversationId: "parent-conversation" })
  const launchedFrom = { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "dispatch-1" }
  const description = "Do the fixture work."
  await ctx.manager.publishSubagent({
    id: CHILD, conversationId: CHILD_CONVERSATION, launchedFrom, description, initialRoles: {},
    assignment: description,
    runBinding: prepareSessionFactAppend(CHILD, buildDurableSubagentCreated({
      childSessionId: CHILD, childRunId: CHILD_RUN, conversationId: CHILD_CONVERSATION,
      parentSessionId: launchedFrom.parentSessionId, parentConversationId: launchedFrom.conversationId, parentToolCallId: launchedFrom.toolUseId,
      persona: { name: "explorer", kind: "persona" },
      capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "test" },
      admittedModuleIds: [], skillsRevision: 1, model: "test/model", tools: ["read"], executionCwd: ctx.baseDir,
      budget: { maxTurns: 10, maxTokens: 0 }, parentDepth: 0, description,
    })),
    promptFact: prepareSessionFactAppend(CHILD, buildSubagentPrompted({
      childRunId: CHILD_RUN, prompt: description, task: description, toolNames: ["read"],
    })),
  })
}

/** Interrupts the child through the same module mutation a client sends. */
export async function interruptChild(ctx: SupervisorTestContext, writer: AsyncEventWriter) {
  const bus = createRuntimeUiBus()
  const reader = asAsyncEventReadSurface(ctx.store)
  const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, ctx.sessionStore, { reader }))
  const controls = composeModuleProtocolRuntimes([subagentsModule], {
    eventStore: reader,
    projectionReader: reader,
    eventWriter: writer,
    manager: ctx.manager,
    sessionStore: ctx.sessionStore,
    interruptSession: (id) => supervisor.interruptSession(id, "person"),
    definitions: repoDefinitions(),
    onStored: () => () => {}, onSelectionChanged: () => () => {},
    publish: bus.publish,
    snapshotPosition: bus.snapshotPosition,
    hasLiveSession: () => false,
    backgroundQuery: async () => { throw new Error("Unexpected background query") },
    background: async () => { throw new Error("The interrupt reads no background history") },
    modules: NO_MODULE_SERVICES,
  }, () => [subagentsModule.id])
  try {
    return await controls.mutate({ type: "subagent.interrupt", sessionId: CHILD })
  } finally {
    controls.dispose()
    await supervisor.disposeAll()
    await bus.clear()
  }
}

/** Runs continuation over the real store and records the requested resumes. */
export async function successorContinues(ctx: SupervisorTestContext, writer: AsyncEventWriter): Promise<{ readonly resumed: readonly string[]; readonly dispatched: readonly FrontendMutation[] }> {
  const dispatched: FrontendMutation[] = []
  const resumed: string[] = []
  await continueOwedWork({
    reader: ctx.runtime.runSync(EventReaderService),
    writer,
    manager: ctx.manager,
    lanes: ctx.lanes,
    settle: async () => {},
    supervisor: { activateSession: async (id) => { resumed.push(id); return true } },
    dispatch: resumeDispatch(async (mutation) => { dispatched.push(mutation); return { ok: true } }),
    workflows: { resumeWorkflow: async (id) => { resumed.push(id); return { kind: "resumed", sessionId: id } } },
    endSavedScripts: async () => {},
    settled: () => {},
    stopped: () => false,
  })
  return { resumed, dispatched }
}

/** A model whose chat turn streams until it is cut. Its stream then waits
 *  for `unwind` before it ends, as a provider stream takes time to end
 *  after its request is aborted, so the cut's step is still running while
 *  it waits. */
export function slowToEndModel() {
  const requested = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const unwind = Promise.withResolvers<void>()
  const client = asModelClient({
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(options: StreamOptions) {
      // The session's title request carries no tools.
      if (options.tools.length === 0) {
        yield { kind: "text_delta", text: "Counting", blockKey: "t0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
        return
      }
      requested.resolve()
      yield { kind: "text_delta", text: "1\n2\n3\n", blockKey: "b0" } as const
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve()
        options.signal?.addEventListener("abort", () => resolve(), { once: true })
      })
      aborted.resolve()
      await unwind.promise
    },
  })
  return { client, requested: requested.promise, aborted: aborted.promise, unwind: () => unwind.resolve() }
}

/** The test's auth admission, whose runners stream from `client`. */
export function admissionStreamingFrom(client: ReturnType<typeof slowToEndModel>["client"]): SessionAuthAdmission<WorkflowDeps> {
  const base = testSessionAuthAdmission()
  const current = base.current("any")
  const createLLMClient = async () => client
  const capture = async () => ({
    ...roleCapture([client.model]),
    admit: () => ({ createLLMClient, createAgent: () => { throw new Error("This capture constructs clients only") } }),
  })
  const admitted = Object.freeze({ ...current, workflowDeps: { ...current.workflowDeps, captureProviderConnection: capture, createAgent: (options: Parameters<WorkflowDeps["createAgent"]>[0]) => newTestRunner(options, createLLMClient, undefined, capture) } })
  return { ...base, admitDefaults: async () => admitted, admit: async () => admitted, current: () => admitted }
}

/** A served chat with one answered exchange and a model that is slow to end. */
export async function predecessorChat(ctx: SupervisorTestContext, writer: AsyncEventWriter) {
  const conversationId = `conversation-${crypto.randomUUID()}`
  const sessionId = await ctx.manager.createChat({ conversationId })
  await append(ctx, writer, sessionId, conversationId, userTurn)
  await append(ctx, writer, sessionId, conversationId, { kind: "assistant", content: [{ type: "text", text: "Done." }] })
  const model = slowToEndModel()
  const admission = admissionStreamingFrom(model.client)
  const supervisor = createRuntimeSupervisor({
    ...supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: (deps) => createChatRunner({ ...deps, authAdmission: admission }) }),
    sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store) }),
    served: true,
  })
  return { sessionId, conversationId, model, supervisor }
}

