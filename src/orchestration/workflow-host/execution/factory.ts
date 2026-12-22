import { createEmit, type EventBus, type EmitFn } from "../../../infra/substrate/events/event-bus.js"
import { personaRoleIds } from "../../../workflows/definitions/definition-registry.js"
import type { ControlInterruption, PlannedCutInterrupt, TurnInterruption } from "../../session/conversation/turn-end-record.js"
import type { ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightSwap } from "../../../infra/substrate/store/event-store-types.js"
import type { SessionManager } from "../../session/manager.js"
import { createSessionMessaging } from "../../session/control/messaging/session-messaging.js"
import { installedChildSessionHistory } from "../../session/control/module-session-operations.js"
import { workflowStopRefusal } from "../../session/control/chat-session-run-evidence.js"
import { DEFAULT_BUDGET, toBudgetLimits, workflowBudgetRefusal } from "../../../workflows/run/budget.js"
import type { BudgetLimitKind } from "../../../workflows/control-facts/committed-control.js"
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import type { WorkflowView } from "../../../workflows/view/types.js"
import { resolveWorkflowAgents } from "../../../workflows/definitions/agent-resolution.js"
import { createAttemptExecutor } from "../../../workflows/vm/host/attempt-runner.js"
import { createWorkflowVmHost } from "../../../workflows/vm/host/host.js"
import type {
  WorkflowVmHost,
  WorkflowVmStartMode,
} from "../../../workflows/vm/host/host-types.js"
import type { BackgroundWorkTracking } from "../../session/control/background-work/background-work.js"
import { createObserverChain } from "../../agent-runtime/loop/batch-observers.js"
import type { RoleResolver } from "../../config/roles.js"
import type { WorkflowAgentInputs } from "./agent-inputs.js"
import type { AdmittedWorkflowDeps } from "../../agent-runtime/runner/workflow-deps.js"
import { wireSessionSubscribers } from "../../session/persistence/create-session-infra.js"

import type { SessionResources } from "../../session/persistence/session-resources-service.js"
import { createWorkerCallback } from "./agent-callback.js"
import { disabledToolReason } from "../../agent-runtime/tools/dispatch/tool-catalog.js"
import { readParentMessages } from "../attempt/request-addenda.js"
import { readAddressedWorkflowMessages, retireAddressedWorkflowMessages } from "../../session/conversation/addressed-workflow-messages.js"
import { buildArtifactContext } from "../attempt/artifact-context.js"
import { conversationsWithServedResponse, memberConversationCheckpoint } from "../attempt/attempt-progress.js"
import { createCommandEvidenceSource } from "../attempt/command-evidence.js"
import { resolveSessionRoles } from "../../agent-runtime/request/roles/session-roles.js"
import { disabledAgentTypes, workflowRunReader } from "../../module-contract/module-catalog.js"
import { definitionAvailabilityOf } from "../../config/policy/definition-availability.js"
import { createConversationTreeWriterController } from "../../chat/tree-writer.js"
import type { AttachChildSessionProjection } from "../../module-contract/module-seams.js"
import type { WorkflowDefinition } from "../../../workflows/schema/workflow-schema.js"
import { readWorkflowUsage } from "../member-totals.js"

interface CreateWorkflowHostInput {
  deps: AdmittedWorkflowDeps
  eventBus: EventBus
  sessionId: string
  /** The definition admission resolved for this run. */
  workflow: WorkflowDefinition
  description: string
  startMode: WorkflowVmStartMode
  continuationAuthority?: InFlightSwap
  /** Set on the start of an explicit Resume (`WorkflowStartOptions.explicitResume`). */
  explicitResume?: { readonly turnBudget?: TurnBudget }
  /** Canonical directory that owns this project's durable state. */
  projectRoot: string
  /** Directory where this workflow's workers and their tools execute. */
  executionCwd: string
  eventStore: AsyncEventStateReadSurface
  projectionReader: AsyncEventStateReadSurface
  eventWriter: AsyncEventWriter
  manager: SessionManager
  attachChildProjection?: AttachChildSessionProjection
  initializeInfra: () => SessionResources
  agentInputs: WorkflowAgentInputs
  /** Runs after durable definition replay accepts the pinned revision and before any model role is resolved. */
  onDefinitionAccepted?: () => void | Promise<void>
  onPostPreflight?: () => void | Promise<void>
  /** Releases what the runner holds, once the host's own resources are
   *  disposed. */
  disposeRemaining: () => Promise<void>
}

interface CreateWorkflowHostResult {
  emitToAgent(attemptId: string): EmitFn | undefined
  releaseForegroundBash(toolUseId: string): boolean
  transferForegroundForReplacement(): Promise<void>
  host: WorkflowVmHost
  resolveRoles: RoleResolver
  readQueue: () => Promise<WorkflowView>
  /** The addressed workers whose attempt cuts were accepted, including generation assembly. */
  interruptWorkers: (by: TurnInterruption, attemptIds?: readonly string[]) => readonly string[]
  awaitWorkerParks(attemptIds: readonly string[]): Promise<void>
  continueMemberMessages(): Promise<void>
  /** A person's interrupt of the agents the runtime's cut ended, through the
   *  workers that hold the agents' conversations; `ended` when none
   *  does. */
  interruptPlannedCut: (by: ControlInterruption, attemptIds?: readonly string[]) => Promise<PlannedCutInterrupt>
  /** Waits for an admitted agent's host, bounded by the caller's live workflow. */
  workerModules: (conversationId: string, signal: AbortSignal) => Promise<ModuleRuntimes | undefined>
  workerBackgroundTasks: (conversationId: string) => BackgroundWorkTracking | undefined
  terminateBackgroundWork: (toolUseId: string) => void
}

/** Build the sole production workflow authority: an Effect-owned VM host with a persistence-free attempt runner. */
export function createWorkflowHost(input: CreateWorkflowHostInput): CreateWorkflowHostResult {
  const { deps, eventBus, sessionId, projectRoot, executionCwd } = input
  const revision = deps.definitionRevision
  const { workflow } = input
  const skills = revision.skills
  const resolvedAgents = resolveWorkflowAgents(workflow)
  const personas = revision.personas
  const emit = createEmit(eventBus)
  const moduleSelection = deps.moduleSelection()
  const infra = input.initializeInfra()
  let awaitDurableFacts: (() => Promise<void>) | undefined
  const commandEvidenceSource = createCommandEvidenceSource({
    workflowId: sessionId,
    projectRoot,
    projectionReader: input.projectionReader,
    awaitDurableFacts: async () => {
      if (!awaitDurableFacts) throw new Error("Runtime fact persistence is not initialized")
      await awaitDurableFacts()
    },
  })
  const readQueue = async (): Promise<WorkflowView> => {
    const queue = await infra.queueStore.loadQueue()
    if (!queue) throw new Error("Workflow VM host has no durable queue projection")
    return queue
  }
  const runs = workflowRunReader(input.projectionReader)
  const resolveRoles: RoleResolver = async (capture) => {
    const run = await runs.read(sessionId)
    if (!run) throw new Error(`Workflow not found: ${sessionId}`)
    return resolveSessionRoles(run.roleAssignments, capture ?? await deps.captureProviderConnection(), deps.userDataRoot, personaRoleIds(personas))
  }
  const createChildConversation = (childRunId: string) => createConversationTreeWriterController({
    conversationId: childRunId,
    sessionId,
    projectRoot,
    store: input.eventStore,
    projectionReader: input.projectionReader,
    writer: input.eventWriter,
  })
  const subagentSessions = installedChildSessionHistory().createAuthority({
    manager: input.manager, reader: input.eventStore, projectionReader: input.projectionReader, writer: input.eventWriter, projectRoot,
    attachProjection: input.attachChildProjection,
  })
  const sessionMessaging = deps.childSessions ? createSessionMessaging({ manager: input.manager, projectionReader: input.projectionReader, eventWriter: input.eventWriter }, deps.childSessions) : undefined
  // The budget gate and the budget notice read one usage: the attempts that
  // the workflow's own store counts, and the tokens of every member, which
  // each member records in its own session.
  const budgetUsage = {
    getInvocationsUsed: () => infra.budgetStore.getInvocationsUsed(),
    getTokensUsed: async () => {
      const { policy } = await readWorkflowUsage(input.projectionReader, sessionId)
      return { reported: policy.totalInputTokens + policy.totalOutputTokens, unmeasuredRequests: policy.unmeasuredRequests }
    },
  }
  // The limits that the run's committed control lifted, as the host's last
  // gate check read them, so the budget notice and the gate agree: a lifted
  // limit no longer pauses the run, and the notice counts it as unbounded
  // (PI-AGENT-041). The host checks the gate before any attempt starts.
  let liftedLimits: ReadonlySet<BudgetLimitKind> = new Set()
  const budgetGate = (lifted: ReadonlySet<BudgetLimitKind>) => {
    liftedLimits = lifted
    return workflowBudgetRefusal({ budget: deps.captureRuntimeConfig().budget ?? DEFAULT_BUDGET, usage: budgetUsage, reader: input.projectionReader, sessionId, lifted })
  }
  const getBudgetInfo = async () => {
    const limits = toBudgetLimits(deps.captureRuntimeConfig().budget ?? DEFAULT_BUDGET)
    const maxInvocations = liftedLimits.has("invocations") ? 0 : limits.max_invocations
    const maxTokens = liftedLimits.has("tokens") ? null : limits.max_tokens
    if (maxInvocations === 0 && maxTokens === null) return null
    return {
      remainingCalls: maxInvocations > 0 ? Math.max(0, maxInvocations - await budgetUsage.getInvocationsUsed()) : Number.POSITIVE_INFINITY,
      remainingTokens: maxTokens !== null ? Math.max(0, maxTokens - (await budgetUsage.getTokensUsed()).reported) : Number.POSITIVE_INFINITY,
    }
  }
  // The chat seam belongs to the chat runner; the workflow host composes only
  // the batch observers declared for its own seam. Each agent gets its own,
  // whose context notice reads the agent's own context.
  const createAgentObserverChain = (getContextPercent: () => Promise<number>) => createObserverChain(moduleSelection.observers.flatMap((declaration) =>
    declaration.seam === "workflow" ? [declaration.observer({ getBudgetInfo, getContextPercent })] : []))
  // The workflow's admitted modules and the agent types turned off now: an agent that starts after a type was
  // turned off is judged as a dispatch of it is.
  const availability = () => definitionAvailabilityOf(revision, moduleSelection.enabledModuleIds, disabledAgentTypes(deps.captureRuntimeConfig().moduleSections))
  let workerCallback: ReturnType<typeof createWorkerCallback> | null = null
  const getWorkerCallback = (): ReturnType<typeof createWorkerCallback> => {
    if (workerCallback) return workerCallback
    const created = createWorkerCallback({
      updateLifecycleState: (id, state) => input.manager.updateLifecycleState(id, state),
      createAgent: deps.createAgent,
      planCapabilities: deps.planCapabilities,
      createLLMClient: deps.createLLMClient,
      captureProviderConnection: deps.captureProviderConnection,
      auth: deps.auth,
      resolveRoles,
      availableModels: deps.availableModels,
      activeProfileId: deps.activeProfileId,
      proactiveCompactionThreshold: () => deps.captureRuntimeConfig().proactiveCompactionThreshold,
      emit,
      sessionId,
      projectRoot,
      userDataRoot: deps.userDataRoot,
      accountHome: deps.accountHome,
      executionCwd,
      agentInputs: input.agentInputs,
      attachChildProjection: input.attachChildProjection,
      createObserverChain: createAgentObserverChain,
      sessionEventWriter: infra.sessionEventWriter,
      commandEvidenceSource,
      resolvedAgents,
      skills,
      availability,
      eventStore: input.eventStore,
      projectionReader: input.projectionReader,
      eventWriter: input.eventWriter,
      createChildConversation,
      subagentSessions,
      ...(sessionMessaging ? { sessionMessaging } : {}),
      ...(deps.capabilityAccess ? { capabilityAccess: deps.capabilityAccess } : {}),
      moduleSelection,
      ...(deps.commandHandover ? { commandHandover: deps.commandHandover } : {}),
      awaitModelAccessSettled: deps.awaitModelAccessSettled,
    })
    workerCallback = created
    return created
  }
  const attemptRunner = createAttemptExecutor({
    resolvedAgents,
    skills,
    context: infra.contextStore,
    worker: (...args) => getWorkerCallback().worker(...args),
    recordInvocation: async () => { await infra.budgetStore.recordInvocation() },
    buildArtifactContext: (writers, signal) => buildArtifactContext(writers, { executionCwd, projectRoot, reader: input.projectionReader, workflowId: sessionId }, signal),
    // A tool that the live selection serves is refused by the persona that the agent runs as.
    unavailableToolReason: (term) => disabledToolReason(term, moduleSelection) ?? `${term} is not one of the tools of its persona`,
    earlierCheckpoint: (conversationId, capabilities) => memberConversationCheckpoint(input.projectionReader, sessionId, conversationId, capabilities),
  })
  let continuationAuthority = input.continuationAuthority
  const host = createWorkflowVmHost({
    startMode: input.startMode,
    ...(input.explicitResume === undefined ? {} : { explicitResume: input.explicitResume }),
    budgetGate,
    // The record's `max_llm_calls` wins over its persona's turn budget
    // (PI-AGENT-139), as the worker resolves it for an attempt from before
    // starts recorded it.
    attemptTurnBudget: ({ definitionId }) => {
      const agent = resolvedAgents.get(definitionId)
      if (agent?.maxLLMCalls !== undefined || agent?.persona === undefined) return agent?.maxLLMCalls
      const persona = availability().availablePersonas.get(agent.persona)
      return persona?.kind === "persona" ? persona.maxTurns : undefined
    },
    sessionId,
    reader: input.projectionReader,
    writer: input.eventWriter,
    async commitBatch(events) {
      const [first, ...rest] = events
      if (!continuationAuthority || !first) return input.manager.commitWorkflow({ workflowId: sessionId, events })
      const result = await input.manager.commitWorkflow({
        workflowId: sessionId,
        events: [{ ...first, inFlight: [...first.inFlight ?? [], continuationAuthority] }, ...rest],
      })
      if (result.kind === "stored") continuationAuthority = undefined
      return result
    },
    queueStore: infra.queueStore,
    contextStore: infra.contextStore,
    definitionRevision: revision,
    workflow,
    attemptRunner,
    conversationId: () => `agent-${crypto.randomUUID()}`,
    emit: (event) => { emit(event.type, { sessionId, data: event.data }) },
    preAttemptPolicy: async () => {
      // A child whose parent's call holds a current Cancel starts no attempt.
      // A Cancel can land while the child's runtime still starts, so only
      // this read, where work begins, holds for every start. An explicit
      // Resume records that it passes the Cancel before its start, so every
      // read here finds the Cancel passed until a later Cancel lands.
      return await workflowStopRefusal(input.projectionReader, (await runs.read(sessionId))?.launchedFrom) ?? null
    },
    requestAddenda: ({ conversationId }) => readParentMessages(input.projectionReader, conversationId),
    servedConversations: (since) => conversationsWithServedResponse(input.projectionReader, since),
    addressedMessages: {
      read: () => readAddressedWorkflowMessages(input.projectionReader, input.eventWriter, sessionId),
      retire: (keys) => retireAddressedWorkflowMessages(input.eventWriter, sessionId, keys),
    },
    onPostPreflight: async () => {
      await input.onDefinitionAccepted?.()
      const sessionSubscribers = wireSessionSubscribers(eventBus, infra, sessionId)
      awaitDurableFacts = sessionSubscribers.awaitDurableFacts
      await input.onPostPreflight?.()
    },
    lifecycle: {
      settleBackground: () => subagentSessions.settleReconciliation(),
      drainEventBus: infra.lifecycle.drainEventBus,
      drainWriter: infra.lifecycle.drainWriter,
      disposeProjections: infra.lifecycle.disposeProjections,
      disposeRemaining: input.disposeRemaining,
    },
  })
  return {
    emitToAgent: (attemptId) => workerCallback?.emitToAgent(attemptId),
    releaseForegroundBash: (id) => workerCallback?.releaseForegroundBash(id) ?? false,
    transferForegroundForReplacement: async () => { await workerCallback?.transferForegroundForReplacement() },
    host,
    resolveRoles,
    readQueue,
    interruptWorkers: (by, attemptIds) => workerCallback?.interruptWorkers(by, attemptIds) ?? [],
    awaitWorkerParks: async (attemptIds) => { await workerCallback?.awaitWorkerParks(attemptIds) },
    continueMemberMessages: async () => { await workerCallback?.continueMemberMessages() },
    interruptPlannedCut: (by, attemptIds) => workerCallback?.interruptPlannedCut(by, attemptIds) ?? Promise.resolve("ended"),
    workerModules: (conversationId, signal) => getWorkerCallback().workerModules(conversationId, signal),
    workerBackgroundTasks: (conversationId) => getWorkerCallback().workerBackgroundTasks(conversationId),
    terminateBackgroundWork: (toolUseId) => { workerCallback?.terminateBackgroundWork(toolUseId) },
  }
}
