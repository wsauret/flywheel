import type { AuthContext } from "../../../infra/providers/auth/auth-context.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { emitBackgroundCommandRecorded, emitToolExecutionOutput, emitToolExecutionOutputRecorded } from "../../agent-runtime/runner/emit.js"
import type { EmitFn } from "../../../infra/substrate/events/event-bus.js"
import type { ConnectionState } from "../../../infra/substrate/events/output-blocks.js"
import type { TurnParkedContext } from "../../../infra/substrate/events/agent-loop-events.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js"
import { isVisibleTurnEnd, interruptedTurnEnd, isRuntimeInterruption, turnEndOfEntry, type TurnInterruption } from "../../session/conversation/turn-end-record.js"
import type { ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js"
import { resolveSessionDir, sessionScratchRelativeDir } from "../../../infra/platform/files/paths.js"
import type { AttemptRow } from "../../../workflows/view/types.js"
import type { SkillRegistryRevision } from "../../../workflows/skills/skill-schema.js"
import type { DefinitionAvailabilitySnapshot } from "../../config/policy/definition-availability.js"
import type { ResolvedAgent } from "../../../workflows/definitions/agent-resolution.js"
import { agentPersonaRun, personaTask } from "../attempt/agent-persona.js"
import type { AgentOutput } from "../../../workflows/vm/host/agent-outcome.js"
import type { AttemptReport, ComposeAttemptBrief } from "../../../workflows/vm/host/attempt-runner.js"
import type { ProjectFolders } from "../../../infra/platform/files/directory-authorities.js"
import { stateDirLocation } from "../../../infra/platform/files/project-state-directory.js"
import { contextFilesLocation, recordedContextFiles, writeContextFiles } from "../../../workflows/context-bundle/context-files.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js"
import type { ObservedAgent } from "../../agent-runtime/loop/batch-observers.js"
import type { CapabilityPlanner } from "../../agent-runtime/loop/turn/preparation/request-preparation.js"
import { createAgentGeneration } from "../../agent-runtime/runner/turn-host/host.js"
import { createBackgroundNotificationDelivery } from "./background-notification-delivery.js"
import type { AgentHostContextOptions } from "../../agent-runtime/runner/turn-host/types.js"
import { readAuthorizedRestoredWait, readChatTurnEndEvidence } from "../../session/control/chat-session-run-evidence.js"
import type { SessionFactWriter } from "../../session/persistence/session-fact-writer.js"
import { personaRoleChain, resolveWorkflowAgentRole } from "../../config/models/role-selection.js"
import type { RoleResolver } from "../../config/roles.js"
import { createUnattendedRecovery } from "../../agent-runtime/runner/unattended-recovery.js"
import { capacityWaitAuthority } from "../../session/control/capacity-wait.js"
import type { WorkflowCancel } from "../runner-types.js"
import { workerOutcome } from "../attempt/worker-outcome.js"
import { HandoffCorrectionExhausted } from "../../agent-runtime/handoff-failures.js"
import type { WorkflowRequest } from "../../../workflows/context-bundle/context.js"
import { requestPersonWords } from "../../../workflows/context-bundle/workflow-request.js"
import { HandoffInvalidError } from "../../../workflows/context-bundle/handoff-errors.js"
import { workflowAgentSubagents } from "../../../workflows/agents/subagent-reachability.js"
import { createBackgroundExecutionOwner, type BackgroundExecutionOwner } from "../../agent-runtime/background-execution/background-execution-owner.js"
import type { CommandHandoverAuthority } from "../../agent-runtime/background-execution/command-handover.js"
import { createBackgroundWorkRegistry, type BackgroundWorkTracking } from "../../session/control/background-work/background-work.js"
import { createForegroundBashHoldController } from "../../session/control/background-work/foreground-bash-hold.js"
import type { FirstPartyModuleComposition } from "../../module-contract/module-catalog.js"
import { createAgentEnvironment } from "../../agent-runtime/runner/agent-environment.js"
import type { RetryState } from "../../agent-runtime/llm/retry-budget.js"
import type { Agent, AgentFactory, CreateChildConversation, RoleHold } from "../../agent-runtime/types.js"
import type { CaptureProviderConnection, LLMClientFactory } from "../../agent-runtime/request/model-runtime-capture.js"
import { createRefusedHandoff, handoffToolSchemaFromOutput } from "../../agent-runtime/tools/sessions/handoff-tool-schema.js"
import { createRunnerBusBridge } from "../../agent-runtime/runner/bus-bridge.js"
import { afterDurableFacts, createWorkflowLoopObservers, type AgentObserverChain } from "./loop-observers.js"
import type { CapabilityAccess } from "../../agent-runtime/tools/types.js"
import type { AttachChildSessionProjection, ChildSessionAuthority } from "../../module-contract/module-seams.js"
import type { SessionMessaging } from "../../session/control/messaging/session-messaging.js"
import type { CommandEvidenceSource } from "../attempt/command-evidence.js"
import type { WorkflowAgentInput, WorkflowAgentInputs } from "./agent-inputs.js"
import { loadQueueSnapshotFromReader } from "../../../workflows/vm/recovery/workflow-view.js"
import { startedAgents } from "../../../workflows/vm/host/host-commit-controller.js"
import { continuePausedChildren, restoreChildWork } from "../../session/control/children/restored-child-work.js"
import { readCapacityWait } from "../../session/control/capacity-wait-cell.js"
import { createWorkflowTurnInterruptions, type WorkflowTurnInterruptions } from "./turn-interruptions.js"
import type { RuntimeEvent } from "../../../infra/substrate/runtime-facts/runtime-event-types.js"
import { briefEntryId, recordedEntryBrief } from "../../session/conversation/tree/brief-entry.js"
import { createToolUseCounter } from "../../../infra/substrate/runtime-facts/runtime-tool-records.js"
import { conversationToolUseIds } from "../started-agent-states.js"
import { openChildExecutionResources, type ChildExecutionResources } from "../../chat/children/child-execution-resources.js"
import { workflowMembershipReader } from "../../session/metadata/workflow-membership.js"
import type { SessionLifecycleState } from "../../session/metadata/types.js"
import { createSessionRoleResolver } from "../../agent-runtime/request/roles/session-roles.js"
import { createConversationTreeWriterController, type ConversationTreeWriterController } from "../../chat/tree-writer.js"
import { registerLiveSessionControl } from "../../session/control/live-session-control.js"
import { createWorkflowMemberInputs } from "./member-inputs.js"
import { workflowMemberDelivery } from "./member-delivery.js"
import { settleMember, settlementFailures } from "./member-settlement.js"
import { buildPriorAgentContext, savedAgentHandoff } from "./agent-prior-context.js"
import { unlandedWorkEntry } from "../attempt/kept-work.js"
import { createModuleWaiters } from "../attempt/module-waiters.js"
import { replacedAttemptSession } from "../attempt/replaced-session.js"
import { maxLLMCallsOf, type TurnBudget } from "../../../infra/definitions/turn-budget.js"

const log = Log.create({ service: "workflow-agent" })

export interface WorkerCallbackDeps extends ProjectFolders {
  /** The session manager's lifecycle authority (ARCH-SESSIONS-003): an
   *  agent's session is active while the agent runs. */
  updateLifecycleState(sessionId: string, state: SessionLifecycleState): Promise<void>
  createAgent: AgentFactory
  /** Plans an agent's run before its brief commits, so the brief renders for the agent's check (ARCH-CONTEXT-033). */
  planCapabilities: CapabilityPlanner
  createLLMClient: LLMClientFactory
  captureProviderConnection: CaptureProviderConnection
  auth: AuthContext
  proactiveCompactionThreshold: () => number
  availableModels?: ReadonlyMap<ModelFamily, ReadonlySet<string>>
  activeProfileId?: string
  resolveRoles: RoleResolver
  emit: EmitFn
  sessionId: string
  /** Startup-selected account data root every runner this worker builds reads
   *  account-global state from. */
  userDataRoot: string
  /** Account home `userDataRoot` was derived from, for the account paths
   *  outside it: global memory, global `AGENTS.md`, and `~/.agents`. */
  accountHome: string
  /** Directory where this workflow's workers and their tools execute. */
  executionCwd: string
  /** The workflow's one consumer of accepted messages: each agent opens its
   *  own input, adopts the held messages at its start, and releases the
   *  rest when it ends. */
  agentInputs: WorkflowAgentInputs
  attachChildProjection?: AttachChildSessionProjection
  /** Builds the batch observers of one agent, whose notices reach only that
   *  agent, over the context use that the agent's own session measured. */
  createObserverChain?: (agent: ObservedAgent) => AgentObserverChain
  sessionEventWriter: SessionFactWriter
  /** Admitted agents keyed by definition id. Each owns its output contract,
   *  the personas its worker may dispatch, and the persona it runs as. */
  resolvedAgents: ReadonlyMap<string, ResolvedAgent>
  /** Skill revision and personas the workflow host bound. Passed to every
   *  runner this worker builds so deterministic required-skill composition,
   *  for the agent and for any persona it dispatches, uses the pinned bytes. */
  skills: SkillRegistryRevision
  /** The definition availability an agent starts under, over the bound definition revision: which persona it may run
   *  as, which ones it may dispatch, and the installed personas that scope its dispatch. */
  availability: () => DefinitionAvailabilitySnapshot
  eventStore: AsyncEventStateReadSurface
  projectionReader: AsyncEventStateReadSurface
  eventWriter: AsyncEventWriter
  createChildConversation?: CreateChildConversation
  subagentSessions?: ChildSessionAuthority
  /** The runtime runs headless, which the launch of each agent's execution environment states. */
  headless?: boolean
  /** The run's Cancel, which ends the work of each agent for good. */
  cancel?: WorkflowCancel
  /** The project's session messaging authority, which the agent's tools and
   *  every child it launches use. */
  sessionMessaging?: SessionMessaging
  commandEvidenceSource?: CommandEvidenceSource
  /** Capability boundary every runner this worker builds passes: the admitted
   *  workflow's own grant, so a capability disabled mid-run cannot refuse a
   *  agent's tools, plus the policy anything the grant does not cover admits
   *  against. */
  capabilityAccess?: CapabilityAccess
  moduleSelection: FirstPartyModuleComposition
  /** The executor's command handover: each attempt's background owner hands
   *  its commands over through it and adopts what a previous build handed to
   *  the attempt's conversation. */
  commandHandover?: CommandHandoverAuthority
  /** Resolves when the profile's model discovery, its access audit included,
   *  has settled (`WorkflowDeps.awaitModelAccessSettled`). */
  awaitModelAccessSettled: (signal: AbortSignal) => Promise<void>
}

interface WorkerHandoffContent {
  [field: string]: unknown
}

/** One agent that runs. Several run at the same time, each in its
 *  own attempt and conversation. */
interface WorkerSlot {
  readonly resources: ChildExecutionResources
  readonly foreground: ReturnType<typeof createForegroundBashHoldController>
  readonly input: WorkflowAgentInput
  readonly conversationId: string
  readonly interruptions: WorkflowTurnInterruptions
  readonly background: BackgroundExecutionOwner
  /** The agent's recovery between failed runs, whose capacity wait an
   *  interrupt ends. */
  readonly recovery: ReturnType<typeof createUnattendedRecovery>
  readonly environment: ReturnType<typeof createAgentEnvironment>
  runner: Agent | null
  modules: ModuleRuntimes | undefined
  readonly continueHeldInput: () => Promise<void>
}

interface WorkerCallbackControls {
  emitToAgent(attemptId: string): EmitFn | undefined
  releaseForegroundBash(toolUseId: string): boolean
  transferForegroundForReplacement(): Promise<void>
  worker: (attempt: AttemptRow, brief: ComposeAttemptBrief, signal?: AbortSignal, conversationId?: string, report?: AttemptReport, request?: WorkflowRequest, turnBudget?: TurnBudget) => Promise<AgentOutput>
  continueMemberMessages(): Promise<void>
  /** Waits for an admitted agent's assembly or settlement; the caller cancels if the workflow ends first. */
  workerModules(conversationId: string, signal: AbortSignal): Promise<ModuleRuntimes | undefined>
  workerBackgroundTasks(conversationId: string): BackgroundWorkTracking | undefined
  terminateBackgroundWork(toolUseId: string): void
}

export function createWorkerCallback(
  opts: WorkerCallbackDeps,
): WorkerCallbackControls {
  const {
    createAgent, availableModels, auth,
    sessionId: workflowId, projectRoot, stateDir,
    eventStore, resolvedAgents,
  } = opts

  // The workers that run now, by attempt id, in the order they started.
  const slots = new Map<string, WorkerSlot>()
  const moduleWaiters = createModuleWaiters()
  // One captured prefix for all workers in this admitted workflow.
  const memorySnapshot = opts.moduleSelection.contributions.flatMap((entry) => entry.domain === "memory" ? [entry.value.snapshot({ stateDir, accountHome: opts.accountHome })] : []).filter((value): value is string => value !== null).join("\n\n") || null

  const worker = async (attempt: AttemptRow, composeBrief: ComposeAttemptBrief, signal?: AbortSignal, conversationId?: string, report?: AttemptReport, request?: WorkflowRequest, attemptTurnBudget?: TurnBudget): Promise<AgentOutput> => {
    if (!conversationId) throw new Error("worker invoked without a conversationId; workflow host must mint and persist it before invoking the attempt runner")
    const resolvedAgent = resolvedAgents.get(attempt.definitionId)
    if (!resolvedAgent) throw new Error(`worker invoked without admitted agent '${attempt.definitionId}'`)
    // An agent whose record names a persona runs as that persona runs when a
    // subagent dispatch starts it, on the same system prompt and tool
    // surface as every other agent (refer to `agentPersonaRun`).
    const persona = agentPersonaRun({ agent: resolvedAgent, availability: opts.availability(), skills: opts.skills, sessionMessaging: opts.sessionMessaging !== undefined, modules: opts.moduleSelection })
    // The attempt's own budget, which its start or an explicit Resume
    // recorded, wins. An attempt from before starts recorded one reads the
    // record's `max_llm_calls`, which wins over the persona's turn budget. An
    // agent with none of them runs with no budget (PI-AGENT-139).
    const turnBudget = attemptTurnBudget ?? resolvedAgent.maxLLMCalls ?? persona?.maxTurns

    const member = await workflowMembershipReader(opts.projectionReader).conversation(workflowId, conversationId)
    if (!member) throw new Error(`Workflow attempt ${attempt.id} has no committed session for ${conversationId}`)
    const sessionId = member.sessionId
    // The brief entry of the attempt that opened the conversation. A
    // reopened agent continues in its failed attempt's conversation, which
    // holds the brief under that attempt's id.
    const briefEntry = briefEntryId(member.membership.attemptId)
    // The files that the brief names sit beside it, keyed by the same attempt.
    const scratch = stateDirLocation(stateDir, sessionScratchRelativeDir(sessionId))
    const contextFiles = contextFilesLocation(scratch.baseDir, scratch.relativePath, member.membership.attemptId)
    // The session of a reopened or restarted attempt went inactive when its
    // earlier run settled; a new session starts active.
    await opts.updateLifecycleState(sessionId, "active")
    const resources = await openChildExecutionResources({
      kind: "workflow-agent", workflowId, sessionId, conversationId, description: attempt.name,
      executionCwd: opts.executionCwd, projectRoot, stateDir, eventStore,
      projectionReader: opts.projectionReader, writer: opts.eventWriter,
    }).catch(async (error: unknown) => { await opts.updateLifecycleState(sessionId, "inactive"); throw error })
    const resolveRoles = createSessionRoleResolver({
      reader: opts.projectionReader, projectRoot, sessionId, userDataRoot: opts.userDataRoot,
      capture: opts.captureProviderConnection, requiredRoleIds: new Set(persona?.role ? [persona.role] : []),
      personas: new Map([[attempt.definitionId, { roles: personaRoleChain(persona?.role) }]]),
    })
    const foregroundBashHold = createForegroundBashHoldController((ids) => { resources.projection?.updateForegroundBash(ids) })
    try {

    // A fresh agent's tree is empty until its brief commits as its opening
    // turn, under the agent's brief entry id. An exit can save the interrupt
    // of an agent before its brief, so a turn end alone is still fresh.
    const tree = await resources.conversation.getState()
    const fresh = Object.values(tree.entriesById).every((entry) => turnEndOfEntry(entry) !== undefined)
    // A message that this conversation read live is an addendum of the
    // request too, under the id of its entry, and a launch reads it there.
    const recorded = recordedEntryBrief(tree, briefEntry)
    // A held input recovered before the brief commits gets only the task, not the launch description.
    const briefedPersonWords = request && requestPersonWords(request, (key) => tree.entriesById[key] === undefined, fresh ? undefined : recorded?.text ?? null)
    // Count the committed conversation, not model context: compaction can hide
    // earlier calls from context while they still belong to this attempt.
    // The parked count of the live view reads the same rule.
    const toolUseIds = conversationToolUseIds(tree)
    const savedHandoff = fresh ? undefined : await savedAgentHandoff(tree, attempt.id)
    if (savedHandoff) return { output: "completed", handoffContent: savedHandoff, durationMs: 0, toolUses: toolUseIds.length }
    // The agent's own input and its own events: every event it emits names
    // the agent's own session, so a client tells the agents that run at the
    // same time apart.
    const agentInput = opts.agentInputs.open({ attemptId: attempt.id, conversationId })
    let settlePrivateInput = true
    const injectionQueue = agentInput.queue
    const emitAgent: EmitFn = (type, event) => {
      const timestamp = type === "agent.turn.parked" && "park" in event.data && event.data.park === "interrupted" ? agentInput.cut?.timestamp : event.timestamp
      resources.emit<typeof type>(type, { sessionId, data: event.data, ...(timestamp === undefined ? {} : { timestamp }) })
    }
    const setConnectionState = (state: ConnectionState): void => { resources.projection?.lifecycle.onConnectionState?.(state) }
    let contextResets = 0
    // The agent's own check, which its run's tool plan answers before the first request.
    let capabilities: CapabilityCheck = () => false
    const chain = opts.createObserverChain?.({
      getContextUse: async () => ({ ...await resources.contextUtilization(), resets: contextResets }),
      capabilities: (term) => capabilities(term),
    })
    const observerChain = chain && afterDurableFacts(chain, resources.awaitDurableFacts)
    const countToolUses = createToolUseCounter(toolUseIds)
    // The agent's live entry carries the same count, so the workflow's live
    // view reads no durable tree while the agent runs.
    let toolUses = countToolUses()
    const reportToolUses = (): void => { report?.toolUses(toolUses); resources.projection?.updateOperations(toolUses) }
    const forward = (event: RuntimeEvent): void => {
      if (event.type === "agent.compaction.completed" && event.data.status === "completed") contextResets += 1
      // An agent emits an event per streamed delta; only a new call restates
      // the count, which every view of the agent's session reads.
      const counted = countToolUses(event)
      if (counted !== toolUses) { toolUses = counted; reportToolUses() }
      emitAgent(event.type, { sessionId, data: event.data })
    }

    // The agent owns its background work: everything it dispatches is drained
    // before the agent's tree writer and injection queue are disposed, or
    // handed to the next build when the executor heard a planned
    // replacement's handoff.
    const treeWriter = resources.conversation
    const notifications = createBackgroundNotificationDelivery({
      conversation: treeWriter, queue: injectionQueue, awaitDurableFacts: resources.awaitDurableFacts, abort: () => slot.runner?.abort(),
    })
    // Every run of this attempt keeps the role pair that its first run resolved (ARCH-RUNTIME-082).
    const roleHold: RoleHold = {}
    const privateInputs = createWorkflowMemberInputs({ sessionId, conversationId, reader: opts.projectionReader, writer: opts.eventWriter, tree: treeWriter, deactivate: () => opts.updateLifecycleState(sessionId, "inactive"), queue: injectionQueue, notifications })
    const isPaused = (): boolean => agentInput.cut !== undefined && !isRuntimeInterruption(agentInput.cut.by)
    const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: notifications.enqueue,
      onChange: (commands) => { resources.projection?.updateBackgroundCommands(commands) },
      onExecutionOutput: (toolUseId, output, identity) => {
        emitToolExecutionOutput(forward, toolUseId, output, identity)
      },
      onExecutionOutputRecorded: (toolUseId, output, identity, edits) => {
        emitToolExecutionOutputRecorded(forward, toolUseId, output, identity, edits)
        return resources.awaitDurableFacts()
      },
      onCommandRecorded: (record) => { emitBackgroundCommandRecorded(forward, record) },
      isPaused,
    }), opts.commandHandover ? {
      authority: opts.commandHandover, sessionId, conversationId, holder: "conversation",
      // Adoption runs before the agent's first request, which then reads it.
      deliver: async (completion) => { await treeWriter.commitBackgroundNotification(completion) },
    } : undefined, { records: { reader: opts.projectionReader, sessionId } })
    const onNotice: Parameters<typeof createAgentEnvironment>[0]["onNotice"] = (operation) => { emitAgent("agent.notice.changed", { sessionId, data: { operation } }) }
    const showSystemMessage = (message: string, level?: "info" | "error"): void => { emitAgent("agent.system_message.recorded", { sessionId, data: { message, level } }) }
    const recovery = createUnattendedRecovery({
      sessionId,
      runId: attempt.id,
      caller: "workflow-agent",
      unattendedRun: opts.capabilityAccess?.unattended === true,
      agentName: attempt.name,
      onNotice,
      awaitAccessSettled: opts.awaitModelAccessSettled,
      // Each agent holds a row of its own session, and a continuation
      // resumes only the agents that hold one.
      capacity: capacityWaitAuthority(eventStore, sessionId),
    })
    const observers = createWorkflowLoopObservers({
      // An agent has message_session exactly when its host has session messaging.
      parentChannel: opts.sessionMessaging !== undefined,
      injectionQueue,
      observerChain,
      backgroundTasks: background.tasks,
      emit: emitAgent,
      sessionId,
    })
    observers.reset()

    const stepOutput = resolvedAgent.output
    const handoffSchema = stepOutput ? { ...handoffToolSchemaFromOutput(stepOutput), attemptId: attempt.id } : undefined

    // Captured by the handoff tool's in-memory sink. Null until the worker
    // submits a handoff; the orchestrator records the fact from this content.
    let capturedHandoff: WorkerHandoffContent | null = null
    // The last handoff that the tool refused, which the attempt delivers when
    // the agent's handoff correction or its turn budget runs out.
    const refused = createRefusedHandoff()

    // The worker's conversation is a durable `conversation:<conversationId>`
    // tree, the same mechanism and writer as chat. A paused agent resumes by
    // replaying priorMessages from this tree; there is no separate cache.
    // The brief of a fresh agent commits before its live view attaches.
    // Gated to the first attempt: only proven historical
    // operator-only trees need a missing-context append; other resumes never
    // re-seed the context.
    let firstRun = true
    // The agent's brief, composed for its check before the run starts.
    let userPrompt: string
    let task: string
    let reopenedFailure: string | undefined
    // One environment for every run of this attempt, so a recovery continues with the files of the run before it.
    const environment = createAgentEnvironment({
      composition: opts.moduleSelection, reader: opts.projectionReader,
      sessionId, projectRoot, executionCwd: opts.executionCwd, signal,
      publishes: persona?.role === "ship", needsThisComputer: resolvedAgent.needsThisComputer, headless: opts.headless === true,
      replacedSession: () => replacedAttemptSession(opts.projectionReader, workflowId, attempt.id, sessionId),
      continued: !fresh, commands: () => background.tasks,
      onNotice,
    })
    const endWork = async (): Promise<void> => {
      const forNow = agentInput.cut?.by === "exit" ? "handed_over" : parkedByInterrupt ? "parked" : "paused"
      await environment.end(!opts.cancel?.requested && (signal?.aborted || forNow === "handed_over") ? forNow : "ended")
      if (environment.unlanded) report?.unlanded(environment.unlanded)
      if (!environment.unlanded || !opts.cancel?.requested) return
      opts.cancel.unlanded.push({ agent: attempt.name, work: environment.unlanded })
      const notice = unlandedWorkEntry(attempt.id, environment.unlanded)
      await treeWriter.commitSystemMessage(notice)
      emitAgent("agent.system_message.recorded", { sessionId, data: { id: notice.id, message: notice.content, level: "error" } })
    }
    // Writes again each file that the committed brief names, so a reset that
    // restates the brief finds them (ARCH-CONTEXT-047).
    let restoreContextFiles = (): void => {}

    // The save point coalesces a turn's assistant + tool_result entries into
    // one fact/fsync. Returning the serialized flush keeps the loop from
    // draining input or issuing the next provider request before durability.
    let tail: Promise<void> = Promise.resolve()

    const flushAttemptFailure = async (): Promise<void> => {
      tail = tail.then(() => treeWriter.flushSavePoint())
      try {
        await tail
      } catch (err) {
        // Presentation family "runtime.tree_flush_failed": transcript channel.
        emitAgent("agent.system_message.recorded", { sessionId, data: { message: `worker tree flush failed: ${errorMessage(err)}`, level: "error" } })
        throw err
      }
    }

    const buildPriorContext = async (restoringWait: boolean): Promise<Awaited<ReturnType<typeof treeWriter.buildContext>>> => {
      const context = await buildPriorAgentContext({
        tree: treeWriter, reader: opts.projectionReader, attemptId: attempt.id, conversationId, briefEntry,
        fresh, firstRun, restoringWait, task, reopenedFailure,
        interruptPending: () => agentInput.cut !== undefined,
        adopt: [() => agentInput.adopt(treeWriter), () => privateInputs.adopt()],
      })
      firstRun = false
      return context
    }

    const busBridge = createRunnerBusBridge({ emit: emitAgent, sessionId })
    const childWork = { projectionReader: opts.projectionReader, parentSessionId: sessionId, parentConversationId: conversationId, tasks: background.tasks }
    const children = opts.sessionMessaging?.children
    const pausable = children && { children, isPaused }
    // Only the hand-back of an interrupt reads which subagents it paused, not
    // every wake of a park.
    let parkedByInterrupt = false
    const onTurnParked = async (ctx: TurnParkedContext): Promise<void> => {
      parkedByInterrupt = ctx.userResumeRequired
      if (ctx.userResumeRequired) {
        await treeWriter.flushSavePoint()
        await resources.awaitDurableFacts()
      }
      agentInput.parked(ctx.park)
      busBridge.lifecycle.onTurnParked(ctx)
      if (ctx.userResumeRequired && agentInput.cut?.by !== "exit") await environment.pause()
    }
    const onTurnResumed = async (): Promise<void> => {
      const handedBack = parkedByInterrupt
      parkedByInterrupt = false
      agentInput.resumed()
      busBridge.lifecycle.onTurnResumed()
      environment.resume()
      // The loop discards pending interrupts when it consumes a hand-back.
      // A cut still owned by the slot came after admission of that input.
      if (agentInput.cut) {
        if (slot.runner?.interruptGeneration?.()) agentInput.takeOpeningInterrupt()
        return
      }
      // An agent that has not assembled its module runtimes cannot run a
      // subagent yet. Its assembly continues them.
      if (handedBack && pausable && slot.modules) await continuePausedChildren({ ...childWork, agent: pausable })
    }
    /** Parks on a cut that no generation took, until a hand-back or the end of `until`. */
    const parkOnCut = async (until = new AbortController().signal): Promise<void> => {
      await slot.interruptions.parkCutWait(agentInput, onTurnParked, () => background.tasks.awaitedTaskCount(), until)
      if (!until.aborted) await onTurnResumed()
    }
    const selectModel = (roles: Awaited<ReturnType<RoleResolver>>) => resolveWorkflowAgentRole(attempt, roles, persona?.role)
    // The options of one run of the agent. Its capability plan reads them before the brief commits, with no history.
    const runOptions = (run: {
      readonly selectedModel?: ReturnType<typeof selectModel>
      readonly providerSessionKey?: string
      readonly priorMessages: Awaited<ReturnType<ConversationTreeWriterController["buildContext"]>>["messages"]
      readonly waits?: Partial<Awaited<ReturnType<typeof readAuthorizedRestoredWait>>>
    }): AgentHostContextOptions => {
      const { selectedModel, providerSessionKey } = run
      const { restoredWait, continuedWait } = run.waits ?? {}
      const allowedSubagentTypes = persona?.allowedSubagentTypes ?? new Set(workflowAgentSubagents(resolvedAgent, opts.availability().availablePersonas))
      let runnerAssembled = false
      return {
        purpose: { kind: "workflow-agent", briefScope: { briefId: attempt.briefId }, workflowAttemptId: attempt.id, ...(request?.inheritedIntent === undefined ? {} : { inheritedIntent: request.inheritedIntent }), ...(briefedPersonWords === undefined ? {} : { briefedPersonWords }) },
        model: selectedModel?.model,
        speed: selectedModel?.speed,
        providerOptions: selectedModel?.providerOptions,
        proactiveCompactionThreshold: opts.proactiveCompactionThreshold,
        auth,
        availableModels,
        activeProfileId: opts.activeProfileId,
        resolveRoles,
        allowedSubagentTypes,
        skills: opts.skills,
        agentRegistry: opts.availability().definitionRevision.personas,
        effort: selectedModel?.effort,
        requestSelection: (currentRoles) => selectModel(currentRoles) ?? { roleId: "workflow-agent" },
        roleHold,
        ...(persona === undefined ? {} : { toolGrant: persona.toolGrant, ...(persona.readOnly ? { readOnly: true } : {}) }), ...(turnBudget === undefined ? {} : { maxLLMCalls: maxLLMCallsOf(turnBudget) }), turnBudgetOverride: agentInput.turnBudgetOverride,
        executionCwd: opts.executionCwd, projectRoot, stateDir,
        userDataRoot: opts.userDataRoot, accountHome: opts.accountHome,
        sessionDir: resolveSessionDir(sessionId, stateDir),
        createChildConversation: (childRunId) => createConversationTreeWriterController({
          conversationId: childRunId, sessionId, projectRoot, stateDir, store: eventStore,
          projectionReader: opts.projectionReader, writer: opts.eventWriter,
        }),
        memorySnapshot,
        moduleSelection: () => opts.moduleSelection,
        standingBrief: async () => { restoreContextFiles(); return recordedEntryBrief(await treeWriter.getState(), briefEntry) },
        conversation: {
          kind: "durable-tree",
          sessionId, conversationId,
          priorMessages: run.priorMessages,
          providerSessionKey: providerSessionKey ?? conversationId,
          resolveLeafId: () => treeWriter.getLeafId(),
          committedTree: () => treeWriter.getState(),
          captureCommittedForkMessages: () => treeWriter.captureCommittedForkMessages(),
          // A person's interrupt of the agent records the same turn end a
          // chat's does, in the agent's own attempt conversation, so the row
          // admits Resume from it and the resume continues this conversation.
          recordInterruption: () => slot.interruptions.record(),
          reserveMessageId: treeWriter.reserveMessageId, releaseMessageId: treeWriter.releaseMessageId,
          append: (message, entryId) => treeWriter.recordCanonicalMessage(message, entryId),
          recordCompaction: (compactionInput) => treeWriter.recordCompaction(compactionInput).then((result) => result?.messages),
          flush: treeWriter.flushSavePoint,
          awaitDurableFacts: resources.awaitDurableFacts,
        },
        waitForEventCapacity: resources.waitForEventCapacity,
        runtimeSurfaces: {
          handoff: {
            onContent: (content) => { capturedHandoff = content; environment.handedOff() },
            ...(environment.own ? { workCopy: environment.own } : {}),
            onRejected: refused.record,
            ...(opts.commandEvidenceSource ? { readCommandEvidence: opts.commandEvidenceSource.forConversation(conversationId), readToolResults: opts.commandEvidenceSource.toolResultsOf(conversationId) } : {}),
            ...(handoffSchema ? { schema: handoffSchema } : {}),
          },
          background,
          foregroundBashHold,
          ...(environment.current ? { executionEnvironment: environment.current } : {}),
          ...(opts.sessionMessaging ? { sessions: opts.sessionMessaging } : {}),
        },
        ...busBridge,
        onEvent: forward,
        onSystemMessage: showSystemMessage,
        onChildEvent: (childSessionId, event) => { opts.emit(event.type, { sessionId: childSessionId, data: event.data }) },
        lifecycle: {
          kind: "parkable", ...(restoredWait ? { restoredWait } : {}), ...(continuedWait ? { continuedWait } : {}),
          ...busBridge.lifecycle,
          signal, inputSource: observers.inputSource,
          onConnectionState: setConnectionState,
          onTurnEnded: observers.onTurnEnded,
          onToolBatchSettled: observers.onToolBatchSettled,
          onHandoffStarted: () => { injectionQueue.handoffStarted() },
          onHandoffReopened: () => { injectionQueue.handoffReopened() },
          onTurnParked,
          onTurnResumed,
          // The agent's module runtimes are published before its first
          // request, and that request waits for any child the runtime
          // interrupted under this attempt, which the successor resumes
          // through them. An agent that opens interrupted leaves the
          // subagents that its interrupt paused to its hand-back. A later
          // generation, from a module selection change, only replaces the
          // published runtimes.
          onRuntimeAssembled: async ({ modules }) => {
            const firstGeneration = !runnerAssembled
            runnerAssembled = true
            slot.modules = modules
            moduleWaiters.settle(conversationId, modules)
            if (firstGeneration) await restoreChildWork({ ...childWork, reader: eventStore, agent: pausable })
          },
        },
        sessionEventWriter: resources.eventWriter,
        sessionEventStore: eventStore,
        sessionEventReader: opts.projectionReader,
        ...(opts.subagentSessions ? { subagentSessions: opts.subagentSessions } : {}),
        ...(opts.capabilityAccess ? { capabilityAccess: opts.capabilityAccess } : {}),
      }
    }
    const createContextOptions = async ({ providerSessionKey }: RetryState): Promise<AgentHostContextOptions> => {
      const selectedModel = selectModel(await resolveRoles())
      // Build context per attempt (resilience may rebuild the runner mid-turn):
      // a retry must see entries flushed by the prior attempt, never stale
      // history.
      const waits = agentInput.cut === undefined ? await readAuthorizedRestoredWait(opts.projectionReader, conversationId) : {}
      const priorContext = await buildPriorContext(waits.restoredWait !== undefined)
      // beginTurn after buildContext so subsequent canonical messages buffer
      // until the next save point.
      treeWriter.beginTurn()
      return runOptions({ selectedModel, ...(providerSessionKey === undefined ? {} : { providerSessionKey }), priorMessages: priorContext.messages, waits })
    }
    const finalizeResources = async (): Promise<void> => {
      const failures = await settlementFailures([
        () => background.close(),
        endWork,
        () => notifications.settle(),
        () => tail,
        () => foregroundBashHold.awaitSettlement(),
        () => foregroundBashHold.dispose(),
        ...(settlePrivateInput ? [() => privateInputs.settle()] : []),
        () => resources.settle(),
      ])
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, "worker tree finalization failed")
    }

    const slot: WorkerSlot = { resources, foreground: foregroundBashHold, input: agentInput, conversationId, interruptions: createWorkflowTurnInterruptions(agentInput, () => { emitAgent("agent.turn.interrupted", { sessionId, data: {}, timestamp: agentInput.cut?.timestamp }) }, (saved) => { resources.eventWriter.openInterruptWindow(saved) }), background, recovery, environment, runner: null, modules: undefined, continueHeldInput: privateInputs.continueHeld }
    try {
    // The brief renders for the check of the agent's first request, which its
    // run's own tool plan answers. A fresh brief commits before the live view
    // attaches, because the view's seed is the only way a committed turn
    // reaches it, and the agent view opens with the brief.
    capabilities = await opts.planCapabilities(runOptions({ priorMessages: [] }))
    const brief = await composeBrief(capabilities, contextFiles)
    userPrompt = brief.userPrompt
    task = personaTask(persona, brief.task, capabilities)
    reopenedFailure = brief.reopenedFailure
    // A committed brief names its files with their hashes. A later run
    // rebuilds them from the recorded context and writes only the ones whose
    // bytes still match, so it never puts other bytes where the brief points.
    const rebuilt = brief.contextFiles ?? []
    const files = fresh ? { restore: rebuilt, unmatched: 0 } : recordedContextFiles(rebuilt, recorded?.text ?? "")
    if (files.unmatched > 0) log.warn("workflow agent context files differ from the recorded brief", { attemptId: attempt.id, sessionId, unmatched: files.unmatched, restored: files.restore.length })
    restoreContextFiles = () => { writeContextFiles(contextFiles, files.restore) }
    restoreContextFiles()
    const endBeforeBrief = fresh ? await readChatTurnEndEvidence(opts.projectionReader, conversationId) : undefined
    if (fresh) await treeWriter.commitSystemTurn({ text: [userPrompt, task].filter(Boolean).join("\n\n"), ...(brief.attachments === undefined ? {} : { attachments: brief.attachments }) }, briefEntry)
    await resources.attach(opts.attachChildProjection)
    reportToolUses()
    const initialEnd = endBeforeBrief ?? await readChatTurnEndEvidence(opts.projectionReader, conversationId)
    const initialQueue = await loadQueueSnapshotFromReader(opts.projectionReader, workflowId)
    // The workflow has one handoff, but each capacity wait belongs to
    // its own member. Reopening a sibling must not spend this member's wait.
    const capacity = !fresh && await readCapacityWait(opts.projectionReader, sessionId) !== undefined
    agentInput.initialize(startedAgents(initialQueue).find(({ attemptId }) => attemptId === attempt.id)?.agent, initialEnd?.turnEnd, initialEnd?.timestamp, capacity)
    slots.set(attempt.id, slot)
    const endStop = agentInput.onInterrupt((by) => { stopTurn(slot, by) })
    const unregister = registerLiveSessionControl(eventStore, {
      sessionId,
      member: {
        workflowId,
        modules: async () => slot.modules,
        backgroundTasks: background.tasks,
        compact: async () => { if (injectionQueue.isHandingOff) return false; injectionQueue.enqueueCompact(); return true },
        interrupt: async (by) => {
          if (!agentInput.interrupt(by)) return false
          await agentInput.saving
          return true
        },
        get savingInterrupt() { return agentInput.saving },
        get interruptedAt() { return agentInput.cut && isVisibleTurnEnd(interruptedTurnEnd(agentInput.cut.by)) ? agentInput.cut.timestamp : undefined },
        releaseForegroundBash: (id) => foregroundBashHold.release(id),
        transferForegroundForReplacement: () => foregroundBashHold.transferForReplacement(),
        terminateBackgroundWork: (id) => background.tasks.terminate(id),
      },
      state: async () => opts.agentInputs.stateOf(attempt.id),
      withInputAdmission: privateInputs.withInputAdmission,
      deliver: workflowMemberDelivery({
        store: eventStore, workflowId, queue: injectionQueue, input: agentInput,
        state: () => opts.agentInputs.stateOf(attempt.id),
        claimDelivery: privateInputs.claimDelivery,
        onQueued: (input) => { resources.projection?.queueUserMessage(input) },
        continueNow: () => recovery.continueNow(),
      }),
      notify: privateInputs.notify,
    })

    emitAgent("agent.logical_turn.started", { sessionId, data: { origin: "system", reason: "new_input" } })
    emitAgent("agent.run.started", { sessionId, data: { stepIndex: 0, toolUseIds } })

    // From here until it ends, the worker holds the agent's conversation.
    const releaseConversation = slot.interruptions.hold((by) => treeWriter.commitTurnEnd(by))
    try {
      // The view is attached now, so its row can state what the environment waits for.
      await environment.open?.(() => parkOnCut(signal))
      if (agentInput.cut !== undefined) await privateInputs.continueHeld()
      // A re-entered agent adopts the commands a previous build handed to its
      // conversation before its first request, and parks on them as on its own.
      // It owes the report of a lost script before it can hand off.
      await Promise.all([background.adoptHandedOver(), background.reportLostScripts()])
      const runStartedAt = Date.now()
      const agentResult = await createAgentGeneration({ createRunner: createAgent }).runTurn({
        createContextOptions,
        onContextCreated: (context) => { slot.runner = context },
        onContextStarted: () => {
          if (agentInput.takeOpeningInterrupt()) slot.runner?.interruptGeneration?.()
        },
        message: userPrompt,
        resilience: {
          setConnectionState,
          pushSystemMessage: showSystemMessage,
          failureStatedByCaller: true,
          onNotice,
          signal,
          originalProviderSessionKey: conversationId,
          // A run again is a new attempt of the agent, so its observers and
          // its handoff reminders start over.
          recover: async (failure, servedRequests, recoverySignal) => {
            let next = await slot.recovery.recover(failure, servedRequests, recoverySignal)
            if (slot.recovery.takeCutInterrupt() !== undefined) {
              // No generation took the cut, so the worker parks before authorizing any retry (ARCH-RUNTIME-082).
              await parkOnCut(recoverySignal)
              if (recoverySignal.aborted) return null
              next ??= {}
            }
            if (next !== null) observers.reset()
            return next
          },
          settle: slot.recovery.settle,
        },
        onAttemptFailure: flushAttemptFailure,
      }).catch((error: unknown) => {
        if (environment.failedToLand(error)) return error
        if (!(error instanceof HandoffCorrectionExhausted)) throw error
        // The runner's handoff correction bound ran out. An agent that handed
        // off at least once finished its work, so its last refused handoff is
        // delivered with the problems that remain (PI-AGENT-115). An agent
        // that never called handoff broke its handoff contract, which is how
        // the attempt reports it.
        const delivered = refused.delivered()
        if (delivered !== undefined) return delivered
        throw new HandoffInvalidError(attempt.id, error.message)
      })
      if (agentResult instanceof Error) return { output: "completed", handoffContent: null, durationMs: Date.now() - runStartedAt, toolUses }
      if (!("terminal" in agentResult)) {
        return { output: "completed", handoffContent: agentResult.payload, handoffIssues: agentResult.issues, durationMs: Date.now() - runStartedAt, toolUses }
      }

      const outcome = workerOutcome(agentResult)
      settlePrivateInput = agentResult.terminal.kind !== "aborted"
      // A run that ended before a handoff passed its contract, as at its turn budget, delivers the last refused one
      // with its problems, as when the correction runs out (PI-AGENT-129, PI-AGENT-138). An accepted handoff wins.
      const delivered = capturedHandoff === null ? refused.delivered() : undefined
      return {
        ...outcome,
        handoffContent: delivered?.payload ?? capturedHandoff,
        ...(delivered === undefined ? {} : { handoffIssues: delivered.issues }),
        durationMs: agentResult.durationMs,
        toolUses,
      }
    } finally {
      unregister()
      endStop()
      slot.runner = null
      releaseConversation()
      slots.delete(attempt.id)
      moduleWaiters.settle(conversationId, undefined)
    }
    } finally {
      // Close producers, flush buffered writes, and dispose the tree in order.
      // Each boundary still runs, and finalization preserves every failure.
      // The agent's input stays open until its writes are durable, so no
      // other agent adopts a cell it read.
      try {
        await finalizeResources()
      } finally {
        agentInput.release()
      }
    }
    } finally {
      await settleMember(resources, foregroundBashHold, () => opts.updateLifecycleState(sessionId, "inactive"))
    }
  }

  // Stops the turn that a cut of the agent's input landed on. Between runs, recovery records and parks a cut wait
  // without opening a generation. Otherwise the generation takes the interrupt, or it remains pending while the first
  // generation opens.
  function stopTurn(slot: WorkerSlot, by: TurnInterruption): void {
    slot.interruptions.cut()
    if (!isRuntimeInterruption(by)) slot.background.tasks.pause()
    // The exit waits until the agent parks, and the next runtime opens the environment again.
    if (by === "exit") slot.environment.cutOpen()
    if (slot.recovery.cutWait(by)) return
    if (slot.runner?.interruptGeneration?.()) slot.input.takeOpeningInterrupt()
  }

  return {
    emitToAgent: (attemptId) => slots.get(attemptId)?.resources.emit,
    releaseForegroundBash: (id) => [...slots.values()].some((slot) => slot.foreground.release(id)),
    transferForegroundForReplacement: async () => { await Promise.all([...slots.values()].map((slot) => slot.foreground.transferForReplacement())) },
    worker,
    continueMemberMessages: async () => { await Promise.all([...slots.values()].map(slot => slot.continueHeldInput())) },
    workerModules: async (conversationId, signal) => {
      const modules = [...slots.values()].find((slot) => slot.conversationId === conversationId)?.modules
      return modules || signal.aborted ? modules : moduleWaiters.wait(conversationId, signal)
    },
    terminateBackgroundWork: (toolUseId) => { [...slots.values()].some((slot) => slot.background.tasks.terminate(toolUseId)) },
    workerBackgroundTasks: (conversationId) => [...slots.values()].find((slot) => slot.conversationId === conversationId && slot.modules)?.background.tasks,
  }
}

