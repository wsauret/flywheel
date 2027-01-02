import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import { Effect, Exit, Scope } from "effect"
import { createEmit, EventBus, type EmitFn } from "../../../infra/substrate/events/event-bus.js"
import { EventReaderService, EventStoreWriterService } from "../../../infra/substrate/store/event-store-effect.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../infra/diagnostics/operation-log.js"
import { DEFAULT_BUDGET, toBudgetLimits } from "../../../workflows/run/budget.js"
import { interruptedTurnEnd, isRuntimeInterruption, type ControlInterruption, type TurnInterruption, type WorkflowInterruption } from "../../session/conversation/turn-end-record.js"
import { readPendingTurnEnd, readStartedWorkflowAgents, readWorkflowAgentTurnEnds } from "../../session/control/chat-session-run-evidence.js"
import { endOwedTurn, pauseOwedChildren } from "../../session/control/owed-work.js"
import { startedAgents } from "../../../workflows/vm/host/host-commit-controller.js"
import { parentMayContinue, workflowStepCut, type ChildCut } from "../../session/control/child-continuation.js"
import type { WorkflowView } from "../../../workflows/view/types.js"
import type { WorkflowVmHost } from "../../../workflows/vm/host/host-types.js"
import { TITLE_GENERATION_ROLE_ID } from "../../config/roles.js"
import { createWorkflowHost } from "./factory.js"
import { acquireSessionResources, type SessionResources } from "../../session/persistence/session-resources-service.js"
import { repairInterruptedToolExecutions } from "../../session/persistence/tool-execution-store.js"
import { reconcilePendingFileMutations } from "../../session/file-mutations/file-mutation-recovery.js"
import type { WorkflowRunnerFactoryOptions } from "../host-collection.js"
import { generateSessionTitle, type SessionTitleGeneration } from "../../agent-runtime/session-title-generation.js"
import { treeRootSessionIdOf } from "../../session/control/messaging/session-messaging.js"
import { holdQueuedBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"
import { automaticWake, canceledWorkText, workflowCancel, type WorkflowHandBack, type WorkflowResult, type WorkflowRunner } from "../runner-types.js"
import { chatInputImages, type ChatInput, type ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { messageSenderOf } from "../../../infra/substrate/events/output-blocks.js"
import { notifyLiveWorkChanged, registerLiveWorkflowControl, type LiveWorkflowControl } from "../../session/control/live-session-control.js"
import type { DeliveryOutcome } from "../../session/message-disposition.js"
import { addressesWholeWorkflow, retireAddressedWorkflowMessages, WHOLE_WORKFLOW, type WorkflowDeliveryAddress } from "../../session/conversation/addressed-workflow-messages.js"
import { addressReachesFailedAgent, addressReachesStartedAgent, workflowInterruptRefusal } from "../../session/control/messaging/workflow-addressing.js"
import { dropQueuedUserInput, readWorkflowQueuedUserInputs } from "../../session/conversation/queued-user-inputs.js"
import type { CapabilityAdmission } from "../../config/policy/module-policy.js"
import { addressReachesAgent } from "../../../workflows/context-bundle/context-facts.js"
import { createWorkflowAgentInputs } from "./agent-inputs.js"
import { createWorkflowRunCut, unstartedWork } from "./run-cut.js"
import { createStateWaits } from "./state-waits.js"
import { interruptsRun } from "../../../workflows/run/run-facts.js"
import { strongestInterrupt } from "../../session/metadata/workflow-run-record.js"
import { workflowRunReader, workflowRunOwner } from "../../module-contract/module-catalog.js"
import { readWorkflowUsage } from "../member-totals.js"
import { workflowMembershipReader } from "../../session/metadata/workflow-membership.js"

const log = Log.create({ service: "workflow-runner" })

/** The reason an abort records, which each interrupted attempt carries. */
const ABORT_REASONS = {
  person: "Workflow stopped by a person",
  agent: "Workflow stopped by its parent agent",
  runtime: "Workflow paused because the runtime stopped",
  exit: "Workflow paused until the runtime starts again",
} as const satisfies { readonly [cause in WorkflowInterruption]: string }

export function createWorkflowRunner(opts: WorkflowRunnerFactoryOptions): WorkflowRunner {
  const { sessionId, description, projectRoot, stateDir, executionCwd, workflowDeps: deps } = opts
  const eventBus = new EventBus()
  const emit = createEmit(eventBus)
  const resourceScope = Scope.makeUnsafe("sequential")
  const eventStore = opts.runtime.runSync(EventReaderService)
  const eventWriter = opts.runtime.runSync(EventStoreWriterService)
  let resources: SessionResources | null = null
  const runCut = createWorkflowRunCut({
    sessionId,
    save: async (changes) => { await eventWriter.appendBatch(changes.map((next) => workflowRunOwner().cut(sessionId, next))) },
    agentsSaved,
    onChange: () => { createdRuntime?.host.admissionChanged(); publishCuts() },
    unstartedAgents: () => unstartedWork(committedQueue)?.filter(({ kind }) => kind === "agent").length ?? 0,
  })
  const agentInputs = createWorkflowAgentInputs({
    store: opts.projectionReader, sessionId, wake: opts.wake, restore: opts.startMode !== "launch", run: runCut,
    onChange: publishCuts,
    runningAgents: () => startedAgents(committedQueue).flatMap(({ agent, attemptId }) => agentInputs.hasEnded(attemptId) ? [] : [agent]),
  })
  // The one live-runtime binding: null before ensureHost and after dispose.
  // Host, worker interruption, and background-work control are read through it.
  let createdRuntime: ReturnType<typeof createWorkflowHost> | null = null
  let hostCreation: Promise<ReturnType<typeof createWorkflowHost>> | null = null
  let disposePromise: Promise<void> | null = null
  let runSettled: Promise<void> | null = null
  const completionAcknowledged = Promise.withResolvers<void>()
  let terminalSequence: number | undefined
  // Whether the run is live: from `run()` until it settles.
  let running = false
  let committedQueue: WorkflowView | undefined
  // Immutable, so `prepare` reads it once and no control waits for the store.
  let launch: { readonly parentSessionId: string; readonly conversationId: string } | undefined
  const cancel = workflowCancel()
  let publishedInterruption: ControlInterruption | undefined
  /** The interrupt that the whole run shows, from the cut of its last agent:
   *  every agent that started is cut, or none started and the run is. */
  function shownInterrupt(): { readonly by: ControlInterruption; readonly timestamp: number } | undefined {
    const started = startedAgents(committedQueue)
    const cuts = started.length === 0 ? [interruptsRun(runCut.cut) ? runCut.cut : undefined] : started.map(({ agent, attemptId }) => {
      const live = agentInputs.evidence(attemptId)
      return live === undefined ? agentInputs.effective(agent) : live.cut
    })
    if (cuts.includes(undefined)) return undefined
    const by = cuts.some((held) => held?.by === "person") ? "person" : cuts.some((held) => held?.by === "agent") ? "agent" : undefined
    return by && { by, timestamp: Math.max(...cuts.map((held) => held?.timestamp ?? 0)) }
  }
  const interruption = (): ControlInterruption | undefined => shownInterrupt()?.by
  function publishInterruption(): void {
    const next = interruption()
    if (publishedInterruption === next) return
    publishedInterruption = next
    opts.onInterruptionChanged?.(sessionId)
  }

  // Set while one control changes several cuts, which it publishes once.
  let publication: { owed: boolean } | null = null
  /** Publishes a change of the agents' cuts or of the run's. */
  function publishCuts(): void {
    if (publication) {
      publication.owed = true
      return
    }
    interruptAtRest()
    publishInterruption()
    interruptWaits.settle()
    notifyLiveWorkChanged(opts.projectionReader, `workflow:${sessionId}`)
  }
  function publishOnce<T>(control: () => T): T {
    const held = { owed: false }
    publication = held
    try { return control() } finally {
      publication = null
      if (held.owed) publishCuts()
    }
  }

  /** Interrupts a held run again once the agents that single hand-backs
   *  continued have ended or are interrupted: nothing works, so the run's
   *  time stops and it offers its Resume. */
  function interruptAtRest(): void {
    if (runCut.cut?.scope === undefined || !acceptsInterrupt() || exiting || createdRuntime?.host.hasRunnableWork() !== false) return
    if (!startedAgents(committedQueue).every(({ attemptId }) => agentInputs.evidence(attemptId)?.cut !== undefined)) return
    runCut.interrupt(runCut.cut.by)
    void settleRunCut()
  }

  /** Waits for a save of the run's cut that no caller answers for. */
  const settleRunCut = (): Promise<void> => runCut.saved()
    .catch((error: unknown) => recordBackgroundFailure(log, "save the interrupt of a workflow", { sessionId }, error))

  // Whether an exit of the service ends the run. A run that starts during the
  // exit gets only the abort, not the cut before it.
  let exiting = false
  // What waits for agents to save their interrupts. Each change of an agent, of the run's cut, and of the plan checks it.
  const interruptWaits = createStateWaits()

  // Open until `dispose` ended the host, after which no loop holds an agent.
  const hostEnded = Promise.withResolvers<void>()
  /** Resolves once each agent that the whole run's cut still covers holds
   *  its own interrupted turn end. In a run, the agents' loops save them.
   *  Before the run, and after a run that ended first, the missing ones are
   *  saved here. */
  async function agentsSaved(): Promise<void> {
    if (runSettled !== null) await Promise.race([hostEnded.promise, interruptWaits.whileOpen(() => runCut.cut?.scope !== undefined && agentInputs.saving((agent) => runCut.covering(agent) !== undefined))])
    if (runSettled === null || createdRuntime === null) await saveInterrupts()
  }
  /** Waits for the save of a hand-back, or for the end of the run, which
   *  leaves that save to `dispose`. */
  const handBackSaved = (): Promise<void> => Promise.race([runCut.saved(), runSettled ?? hostEnded.promise])

  async function cut(address = WHOLE_WORKFLOW): Promise<ChildCut | undefined> {
    const evidence = await readWorkflowAgentTurnEnds(opts.projectionReader, sessionId)
    const merged = evidence.map((attempt) => {
      const live = agentInputs.evidence(attempt.attemptId)
      const durable = attempt.turnEnd?.end.reason === "paused" ? { by: attempt.turnEnd.end.pausedBy, timestamp: attempt.timestamp } : undefined
      const effective = live === undefined ? strongestInterrupt([durable, agentInputs.effective(attempt.agent)]) : live.cut
      if (live === undefined && effective === undefined) return attempt
      return { ...attempt, turnEnd: effective === undefined ? undefined : { end: interruptedTurnEnd(effective.by), recorded: true } }
    })
    const result = workflowStepCut(merged, address)
    const pending = agentInputs.pendingCut(address)
    const held = addressesWholeWorkflow(address) && interruptsRun(runCut.cut) ? { kind: "interrupt" as const, by: runCut.cut.by } : undefined
    const strongest = strongestInterrupt([result?.kind === "interrupt" ? result : undefined, pending === undefined ? undefined : { kind: "interrupt" as const, by: interruptedTurnEnd(pending.by).pausedBy }, held])
    return strongest ?? result
  }
  let abortPromise: Promise<boolean> | null = null
  let titleGeneration: SessionTitleGeneration | null = null
  let runOutcome: "ok" | "error" | "interrupted" = "error"
  const hostRuntimeConfig = deps.captureRuntimeConfig()

  const readQueue = async (): Promise<WorkflowView> => {
    if (!createdRuntime) throw new Error("Workflow queue is unavailable before VM preflight")
    committedQueue = await createdRuntime.readQueue()
    agentInputs.releaseFinished(new Set(committedQueue.tree.nodes.flatMap(({ id, disposition }) => disposition === "completed" || disposition === "failed" || disposition === "skipped" ? [id] : [])))
    publishInterruption()
    return committedQueue
  }

  const subscribeToAttemptEvents = (): void => {
    for (const type of ["workflow.attempt.started", "workflow.attempt.completed", "workflow.attempt.failed", "workflow.attempt.interrupted"] as const) eventBus.subscribeToType(type, async () => {
      await readQueue()
      interruptWaits.settle()
      notifyLiveWorkChanged(opts.projectionReader, `workflow:${sessionId}`)
    }, { delivery: "direct", deliveryClass: "critical", label: "workflow-committed-attempt-projection" })
  }

  async function initializeHost(): Promise<ReturnType<typeof createWorkflowHost>> {
    const failures = await reconcilePendingFileMutations({ sessionId, store: opts.projectionReader, writer: eventWriter })
    for (const failure of failures) {
      log.error("file mutation recovery deferred", {
        sessionId,
        mutationId: failure.mutationId,
        path: failure.path,
        error: failure.message,
      })
    }
    const created = createWorkflowHost({
      deps,
      eventBus,
      sessionId,
      workflow: opts.workflow,
      description,
      startMode: opts.startMode,
      ...(opts.explicitResume === undefined ? {} : { explicitResume: opts.explicitResume }),
      projectRoot,
      stateDir,
      executionCwd,
      eventStore,
      projectionReader: opts.projectionReader,
      eventWriter,
      manager: opts.manager,
      attachChildProjection: opts.attachChildProjection,
      initializeInfra: () => {
        if (resources) return resources
        resources = opts.runtime.runSync(Scope.provide(resourceScope)(acquireSessionResources({
          sessionId,
          owner: { kind: "workflow", workflowId: sessionId },
          projectRoot,
          emitter: emit,
          eventBus,
          budgetLimits: toBudgetLimits(hostRuntimeConfig.budget ?? DEFAULT_BUDGET),
          projectionReader: opts.projectionReader,
        })))
        return resources
      },
      agentInputs,
      cancel,
      admissionHeld: () => runCut.cut !== null,
      onAdmissionHeld: interruptAtRest,
      onDefinitionAccepted: opts.onDefinitionAccepted,
      onPostPreflight: async () => {
        if (!resources) throw new Error("Workflow runtime infrastructure did not initialize")
        subscribeToAttemptEvents()
        const { sessionEventWriter } = resources
        await repairInterruptedToolExecutions(resources.toolExecutionStore, sessionEventWriter)
        // A short title on the run record is its name: the one its launch
        // gave, or one generated before this run resumed.
        if ((await workflowRunReader(opts.projectionReader).read(sessionId))?.shortLabel !== undefined) return
        titleGeneration = generateSessionTitle(description, ({ full, short }) => {
          opts.onSessionName?.({ label: full, shortLabel: short })
        }, async () => ({
          ...(await created.resolveRoles()).get(TITLE_GENERATION_ROLE_ID),
          resolveRoles: created.resolveRoles,
          createRunner: deps.createAgent, auth: deps.auth, projectRoot, stateDir, userDataRoot: deps.userDataRoot, accountHome: deps.accountHome,
          // The workflow's agents name their tree root through the session manager, so the title does too.
          treeRootSessionId: await treeRootSessionIdOf(opts.manager, sessionId),
          accounting: { owner: { kind: "workflow", workflowId: sessionId }, writer: sessionEventWriter, reader: opts.projectionReader },
        }), deps.headless)
      },
      disposeRemaining: async () => {
        await titleGeneration?.abort()
        await Effect.runPromise(Scope.close(resourceScope, runOutcome === "ok" ? Exit.void : Exit.fail(new Error("workflow failed"))))
      },
    })
    createdRuntime = created
    return created
  }

  async function ensureHost(): Promise<ReturnType<typeof createWorkflowHost>> {
    if (createdRuntime) return createdRuntime
    hostCreation ??= initializeHost()
    return hostCreation
  }

  async function prepare(): Promise<Awaited<ReturnType<WorkflowVmHost["preflight"]>>> {
    const created = await ensureHost()
    const failure = await created.host.preflight()
    if (!failure) await readQueue()
    const runs = workflowRunReader(opts.projectionReader)
    launch = (await runs.read(sessionId))?.launchedFrom
    const recorded = await runs.readCut(sessionId)
    if (recorded === null) return failure
    const { by } = recorded
    if (by === "replacement") await eventWriter.append(workflowRunOwner().cut(sessionId, null))
    else {
      runCut.restore({ ...recorded, by })
      // An explicit control hands back what its address reaches.
      if (opts.startMode !== "launch" && !automaticWake(opts.wake)) runCut.handBack(opts.wake ?? WHOLE_WORKFLOW)
      await runCut.saved()
    }
    return failure
  }

  function run(): Promise<WorkflowResult> {
    const unregisterControl = registerLiveWorkflowControl(eventStore, {
      workflowId: sessionId,
      kind: "workflow",
      parentSessionId: launch?.parentSessionId,
      get view() { return committedQueue },
      get unsavedInterrupt() { return runCut.saving || agentInputs.saving(() => true) ? shownInterrupt() : undefined },
      handBackMember: async (continueMember) => {
        if (await handBackRefusal()) return undefined
        if (!continueMember()) return false
        await handBackSaved()
        return true
      },
      memberHost: async (conversationId) => {
        const modules = await stepModuleRuntimes(conversationId)
        return modules ? { modules, backgroundTasks: createdRuntime?.workerBackgroundTasks(conversationId) } : undefined
      },
      // A sweep reads committed control after the terminal commit, and later
      // facts on the aggregate, such as a learning review's, raise the
      // position it reads. An acknowledgement of an earlier revision, such as
      // a start failure before a Resume, stays below the terminal commit.
      acknowledgeCompletion: (sequence) => { if (terminalSequence !== undefined && sequence >= terminalSequence) completionAcknowledged.resolve() },
      state: async () => agentInputs.state,
      workProgress: async () => {
        const queue = createdRuntime ? await readQueue() : committedQueue
        const members = await workflowMembershipReader(opts.projectionReader).list(sessionId)
        return {
          runnable: createdRuntime?.host.hasRunnableWork() ?? true,
          members: startedAgents(queue).flatMap(({ attemptId, conversationId }) => {
            const member = members.find((candidate) => candidate.conversationId === conversationId)
            return member ? [{
              sessionId: member.sessionId, conversationId,
              state: agentInputs.stateOf(attemptId),
              tasks: createdRuntime?.workerBackgroundTasks(conversationId),
            }] : []
          }),
        }
      },
      withInputAdmission: agentInputs.withInputAdmission,
      deliver: (input, decide, address) => deliverHeldMessage(input, decide, address),
      // A notice reaches the agent that runs now; with no agent running it
      // stays held, and the next agent adopts it.
      notify: async (notification) => agentInputs.notify(notification),
    })
    const promise = Log.runWithSession(sessionId, async () => {
      const created = await ensureHost()
      const runtimeInfra = resources
      if (!runtimeInfra) throw new Error("Workflow runtime infrastructure did not initialize")
      const hostResult = await created.host.run()
      if (abortPromise) await abortPromise
      const { display } = await readWorkflowUsage(opts.projectionReader, sessionId)
      const coreResult = workflowResult(hostResult, display.totalCost, display.totalInputTokens + display.totalOutputTokens)
      const terminal = hostResult.view?.status === "completed" || hostResult.view?.status === "failed"
      if (terminal) terminalSequence = hostResult.controlSeq
      try {
        const acknowledgement = await opts.onCoreCompleted?.(coreResult)
        if (!opts.onCoreCompleted || acknowledgement?.durable) completionAcknowledged.resolve()
      } catch (error) {
        if (!terminal) throw error
        log.warn("workflow parent completion reconciliation deferred", { sessionId, error: errorMessage(error) })
      }
      if (terminal) await completionAcknowledged.promise
      // A completed run refuses an abort from its completed wait, so it stays ok.
      runOutcome = (await abortPromise) ? "interrupted" : coreResult.completed ? "ok" : "error"
      return coreResult
    })
    running = true
    runSettled = promise.then(() => undefined, () => undefined).then(() => {
      running = false
      unregisterControl()
    })
    return promise
  }

  async function abort(cause: WorkflowInterruption): Promise<void> {
    if (cause === "exit") exiting = true
    if (cause === "person" || cause === "agent") cancel.request()
    await Log.runWithSession(sessionId, async () => {
      abortPromise ??= createdRuntime?.host.abort(ABORT_REASONS[cause]) ?? Promise.resolve(false)
      await abortPromise
      completionAcknowledged.resolve()
      await runSettled
    })
  }

  async function stepModuleRuntimes(conversationId: string) {
    if (!running || !runSettled) return undefined
    const ended = runSettled
    const created = await ensureHost()
    const queue = await created.readQueue()
    if (!running || !queue.attempts.some((attempt) => attempt.lastConversationId === conversationId && (attempt.status === "running" || attempt.status === "pending"))) return undefined
    const waiting = new AbortController()
    try {
      return await Promise.race([created.workerModules(conversationId, waiting.signal), ended.then(() => undefined)])
    } finally { waiting.abort() }
  }

  /** Whether the run takes an Interrupt: it runs, and nothing ends it. */
  const acceptsInterrupt = (): boolean => running && abortPromise === null && disposePromise === null

  /** Cuts the started agents that `address` reaches, or none when it also
   *  names one that has not started. Whether a new cut holds an agent now. */
  function interruptTurns(by: TurnInterruption, address = WHOLE_WORKFLOW): boolean {
    return workflowInterruptRefusal(address, startedAgents(committedQueue).map(({ agent }) => agent)) === undefined && agentInputs.interrupt(address, by)
  }

  /** The emitter that shows a notice in the transcript of the agent of
   *  `attemptId`. A workflow has no transcript of its own, so what happens
   *  to an agent shows in that agent's view. */
  function emitToAgent(attemptId: string): EmitFn {
    return (type, input) => { createdRuntime?.emitToAgent(attemptId)?.(type, input) }
  }

  /** Interrupts the agents that `address` reaches. A whole-run Interrupt also
   *  holds every agent that has not started and stops the run's time, until a
   *  hand-back of the whole workflow. All of it applies, and shows, before
   *  the first wait. The answer waits for the save: of the run's cut, which
   *  covers its agents, or of the turn end of each reached agent, unless the
   *  run ends first. It is accepted when it cut an agent or holds work that
   *  has not started. */
  function interrupt(by: ControlInterruption, address = WHOLE_WORKFLOW): Promise<boolean> {
    return Log.runWithSession(sessionId, async () => {
      if (!acceptsInterrupt()) return false
      const whole = addressesWholeWorkflow(address)
      const accepted = publishOnce(() => {
        const cutAgents = interruptTurns(by, address)
        const holds = whole && (cutAgents || unstartedWork(committedQueue)?.length !== 0) && runCut.interrupt(by)
        return cutAgents || holds
      })
      if (whole) await runCut.saved()
      else if (accepted) await Promise.race([interruptWaits.whileOpen(() => agentInputs.saving((agent) => addressReachesAgent(address.addressedTo, agent))), runSettled])
      return accepted
    })
  }

  /** The runtime's cut of the running agents as it stops: each parks and
   *  records its turn end, and the abort that follows pauses the run with
   *  each attempt's conversation kept, so the next start re-enters them and
   *  never restarts an attempt. That start continues the agents, so the cut
   *  shows on none of them. Only the exit's own cuts need this wait.
   *  `saveInterrupts` saves deliberate interrupts after the agents end,
   *  even if they never parked (PI-INTERACTION-102). */
  async function interruptForExit(): Promise<void> {
    exiting = true
    const ended = runSettled
    if (ended === null) return
    if (acceptsInterrupt()) Log.runWithSession(sessionId, () => { interruptTurns("exit") })
    await Promise.race([interruptWaits.whileOpen(agentInputs.awaitsPark), ended])
  }

  /** Continues the agent a person interrupted inside its own attempt and
   *  conversation: the parked worker consumes the resume as its authorizing
   *  input, so the attempt never restarts (PI-INTERACTION-044). */
  function resume(address = WHOLE_WORKFLOW): Promise<boolean> {
    return Log.runWithSession(sessionId, async () => {
      if (!createdRuntime) return false
      const waited = agentInputs.hasPending(address) || (addressesWholeWorkflow(address) && runCut.cut !== null)
      const resumed = agentInputs.resume(address)
      await handBackSaved()
      return waited || resumed.length > 0
    })
  }

  function continueCapacity(conversationIds: ReadonlySet<string>): ReadonlySet<string> {
    return Log.runWithSession(sessionId, () => createdRuntime ? agentInputs.continueCapacity(conversationIds) : new Set<string>())
  }

  function terminateBackgroundWork(toolUseId: string): void {
    Log.runWithSession(sessionId, () => {
      createdRuntime?.terminateBackgroundWork(toolUseId)
    })
  }

  /** Why the person's hand-back of the agent they interrupted, their Resume
   *  or their message, cannot continue it now, or undefined when it can. The
   *  hand-back is new work (ARCH-WORKFLOWS-031). The run keeps the definition revision
   *  it captured, so the hand-back admits the modules that revision requires,
   *  which are the modules the run was admitted for. */
  async function handBackRefusal(): Promise<Extract<CapabilityAdmission, { ok: false }> | undefined> {
    const access = deps.capabilityAccess
    if (!access) return undefined
    const admission = await access.admit({ operation: `resuming the ${opts.workflow.id} workflow`, required: access.grant?.required ?? [] })
    if (admission.ok) return undefined
    log.info("workflow hand-back refused", { sessionId, kind: "module_disabled", missing: admission.missing })
    return admission
  }

  /** Hands the person's messages that wait in the workflow's cells, except
   *  the cells in `except`, to the agents they interrupted: a recovery's
   *  retained input, and each message whose address reaches an agent and that
   *  its conversation does not hold. The first message that a parked agent
   *  reads continues it, as a message the person sends does. A cell that an
   *  agent took already is not handed to it again. False when no message
   *  waits. */
  // A person's held message continues the parked agent, so the wake limit
  // never holds it.
  const PERSON_HAND_OVER = { status: "delivered", startsTurn: true } as const

  async function handOverHeldMessages(address = WHOLE_WORKFLOW, except: readonly string[] = []): Promise<boolean> {
    const retained = (await readWorkflowQueuedUserInputs(opts.projectionReader, sessionId))
      .map(({ key, text, attachments, invocation, submissionIds, producer }): ChatInput => ({ text, dispatchIds: [key], ...(attachments ? { attachments } : {}), ...(invocation ? { invocation } : {}), ...(submissionIds ? { submissionIds } : {}), ...(producer ? { producer } : {}) }))
    const handed = await agentInputs.handOver(retained, ({ producer, dispatchIds = [] }) => producer?.kind !== "session" && !dispatchIds.some((key) => except.includes(key)), PERSON_HAND_OVER, address)
    if (handed === 0) return false
    await handBackSaved()
    log.info("workflow held messages continued the agents", { sessionId, messages: handed })
    return true
  }

  async function handBack(address = WHOLE_WORKFLOW, { turnBudget, commit }: { readonly turnBudget?: TurnBudget; readonly commit?: () => void } = {}): Promise<WorkflowHandBack> {
    return Log.runWithSession(sessionId, async () => {
      const refusal = await handBackRefusal()
      if (refusal) return { kind: "refused" as const, reason: refusal.reason }
      if (createdRuntime === null) return { kind: "not_parked" as const }
      // The cut that a person's message meets, so an agent that has not read
      // its durable cut yet takes the Resume as its slot's hand-back.
      const parked = (await cut(address))?.kind === "interrupt" || (addressesWholeWorkflow(address) && runCut.cut !== null)
      // A failed agent that the Resume reaches runs again beside the agents
      // that run, whatever its kind of failure (PI-AGENT-072). A run that
      // its last sibling failed meanwhile reopens it no more.
      const failed = addressReachesFailedAgent(await readQueue(), address)
      if (!parked && !failed) return { kind: "not_parked" as const }
      commit?.()
      if (parked) {
        // The Resume's own budget reaches each agent that it hands back
        // before a held message can continue it, and control records it so a
        // recovered attempt keeps it (PI-AGENT-139).
        if (turnBudget !== undefined) {
          const handedBack = agentInputs.reached(address).filter((id) => agentInputs.evidence(id)?.cut !== undefined)
          agentInputs.replaceTurnBudget(handedBack, turnBudget)
          createdRuntime.host.replaceTurnBudget(handedBack, turnBudget)
        }
        await handOverHeldMessages(address)
        await resume(address)
      }
      const held = runCut.cut
      const reopened = failed && await (createdRuntime?.host.resumeFailedAgents(turnBudget) ?? false)
      if (reopened) {
        log.info("workflow resumed its failed agents", { sessionId, addressKinds: address.addressedTo.map(({ _tag }) => _tag) })
        // The reopened agent opens uncut, unless an Interrupt landed since. It
        // is handed back once the host runs it again, because a held run with
        // nothing at work is interrupted as a whole (`interruptAtRest`).
        if (runCut.cut === held) runCut.handBack(address)
        await handBackSaved()
      }
      if (parked || reopened) return { kind: "continued" as const }
      return failed ? { kind: "ended" as const } : { kind: "not_parked" as const }
    })
  }

  async function continueHeldMessages(): Promise<void> {
    await Log.runWithSession(sessionId, async () => {
      if (!createdRuntime || await handBackRefusal()) return
      await handOverHeldMessages()
      await createdRuntime.continueMemberMessages()
    }).catch((error: unknown) => {
      log.warn("workflow held messages could not continue the agents", { sessionId, error: errorMessage(error) })
    })
  }

  /** Takes one accepted message, already held in its workflow cell: the
   *  running agent reads it, and the next commit records it for every later
   *  agent that its address reaches. A message to the
   *  interrupted agent, or to a workflow whose new agents an interrupt holds,
   *  is a hand-back, as a Resume is, when it comes from a
   *  person, or from the parent agent while a person did not make the
   *  latest cut (`parentMayContinue`) or the hold. A hand-back drops a carried
   *  interrupt and continues the agent once it passes the same module
   *  admission. While a module the run requires is off, the message waits
   *  in its cell, the agent stays interrupted, and the agent shows why. Any
   *  other message from a session waits behind the interrupt, and the wake
   *  limit holds it at an agent that answered its turn or waits on its
   *  background work. A message whose `address` does not reach the agent that
   *  runs now goes to `deliverElsewhere`. */
  async function deliverHeldMessage(input: Parameters<LiveWorkflowControl["deliver"]>[0], decide: Parameters<LiveWorkflowControl["deliver"]>[1], address?: WorkflowDeliveryAddress): Promise<DeliveryOutcome> {
    return Log.runWithSession(sessionId, async () => {
      const queue = createdRuntime ? await readQueue() : undefined
      if (queue?.status === "completed") return { status: "refused" as const, reason: "settled" as const }
      const fromPerson = input.producer?.kind !== "session"
      const reached = address ?? WHOLE_WORKFLOW
      const latest = await cut(reached)
      const interrupted = latest?.kind === "interrupt" || agentInputs.hasPending(reached)
      const state = interrupted ? "interrupted" : agentInputs.stateAt(reached)
      const handsBack = (interrupted || (addressesWholeWorkflow(reached) && runCut.cut !== null)) && (fromPerson || await parentHandsBack(input.producer, reached))
      if (address && !addressReachesStartedAgent(queue, address)) return deliverElsewhere(input, decide, address, interrupted, handsBack)
      const refusal = handsBack ? await handBackRefusal() : undefined
      const outcome = decide(refusal ? "interrupted" : handsBack ? "running" : state)
      if (outcome.status === "refused") return outcome
      if (refusal) {
        // The message keeps its address, so the agents it reaches show it
        // with why it waits.
        const held = agentInputs.reached(reached)
        showQueuedMessage(input, held)
        for (const attemptId of held) emitToAgent(attemptId)("agent.system_message.recorded", { sessionId, data: { message: heldMessageNotice(refusal) } })
        return outcome
      }
      // An admitted hand-back hands every message of the person that waits
      // first, so the agent reads them in the order they were sent.
      if (handsBack) await handOverHeldMessages(reached, input.dispatchIds)
      const taken = agentInputs.deliver(input, outcome, address)
      // Only a person's message or a Resume ends the park of an interrupted
      // agent, so the parent's hand-back continues the agents with a Resume
      // after its message, which each agent reads first. The Resume joins the
      // message synchronously, before the cut's record yields, so the
      // agent takes both together and none waits for its next park.
      if (handsBack) {
        agentInputs.resume(reached)
        await handBackSaved()
      }
      showQueuedMessage(input, taken)
      // Each agent that took the message shows it in its own view, so the
      // sender's copy is confirmed.
      if (taken.length > 0) return { ...outcome, confirmedSubmissionIds: input.submissionIds }
      return outcome
    })
  }

  /** Takes one message whose address does not reach the agent that runs
   *  now: a message for items or agents that do not run now, or a message to
   *  the whole workflow while no agent runs. It waits in its addressed cell:
   *  the next commit records it, and each agent that its address reaches
   *  reads it when that agent starts, so the agent that runs now never reads
   *  it, and no state of that agent's loop decides a wake. It is still
   *  a message to the workflow, so it hands back the interrupted agent by the
   *  rule that every message follows; with no words for that agent, the
   *  hand-back is a Resume. A workflow has no transcript, so its words show
   *  in the view of each agent that reads it, when that agent starts. */
  async function deliverElsewhere(
    input: Parameters<LiveWorkflowControl["deliver"]>[0],
    decide: Parameters<LiveWorkflowControl["deliver"]>[1],
    address: WorkflowDeliveryAddress,
    interrupted: boolean,
    handsBack: boolean,
  ): Promise<DeliveryOutcome> {
    const refusal = handsBack ? await handBackRefusal() : undefined
    const outcome = decide(refusal !== undefined || (interrupted && !handsBack) ? "interrupted" : handsBack ? "running" : "between_steps")
    if (outcome.status === "refused") return outcome
    log.info("a message waits for the agents its address reaches", { sessionId, addressKinds: address.addressedTo.map(({ _tag }) => _tag), held: refusal !== undefined })
    if (handsBack && !refusal) {
      await handOverHeldMessages(address, input.dispatchIds)
      await resume(address)
    }
    return outcome
  }

  /** Whether a message from another session hands back the interrupted
   *  agent: only the workflow's parent's, and only while a person did not
   *  make the latest cut, or the hold that a message to the whole workflow
   *  would end. */
  async function parentHandsBack(producer: Parameters<LiveWorkflowControl["deliver"]>[0]["producer"], address: WorkflowDeliveryAddress): Promise<boolean> {
    if (producer?.kind !== "session" || producer.sessionId !== launch?.parentSessionId) return false
    if (addressesWholeWorkflow(address) && runCut.cut?.by === "person") return false
    const latest = await cut(address)
    return latest === undefined || parentMayContinue(latest)
  }

  /** Shows a message that waits for its reader in the transcript of each
   *  agent in `attemptIds` that took it. */
  function showQueuedMessage(input: Parameters<LiveWorkflowControl["deliver"]>[0], attemptIds: readonly string[]): void {
    const { text, submissionIds, dispatchIds, producer } = input
    const from = messageSenderOf(producer)
    const images = chatInputImages(input)
    for (const attemptId of attemptIds) emitToAgent(attemptId)("agent.message.injected", { sessionId, data: { message: text, origin: "user", pending: true, ...(submissionIds?.length ? { submissionIds } : {}), ...(dispatchIds?.length ? { dispatchIds } : {}), ...(from ? { from } : {}), ...(images.length ? { images } : {}) } })
  }

  function recallQueuedMessage(): Promise<ChatInputLike | null> {
    return Log.runWithSession(sessionId, async () => {
      const recalled = agentInputs.recallLastUserMessage(() => true)
      if (recalled === null) return null
      // The words go back into the editor, which is not durable state, so
      // the cells retire first: a later agent must not read what the person
      // took back. A message to the workflow waits in an addressed cell, and
      // a recovery's retained input in a queued one.
      const keys = recalled.dispatchIds ?? []
      await Promise.all([
        retireAddressedWorkflowMessages(eventWriter, sessionId, keys),
        ...keys.map((key) => dropQueuedUserInput(eventWriter, sessionId, key)),
      ])
      const { dispatchIds: _retired, ...bare } = recalled
      return bare
    })
  }

  async function compact(): Promise<boolean> {
    if (!createdRuntime) return false
    return agentInputs.compact()
  }

  /** Saves each accepted interrupt that no loop saved before the run ended,
   *  or before it starts again: the agent had no loop yet, its loop had
   *  already parked on the exit's cut, or the process ended first. Without
   *  it, the next start continues the agent (PI-INTERACTION-102). No loop
   *  holds an agent then, so nothing else writes. */
  async function saveInterrupts(): Promise<void> {
    const reader = opts.projectionReader
    const ports = { reader, writer: eventWriter, manager: opts.manager }
    for (const { agent, attemptId, conversationId } of await readStartedWorkflowAgents(reader, sessionId)) {
      const live = agentInputs.evidence(attemptId)
      const by = (live === undefined ? agentInputs.effective(agent) : live.cut)?.by
      if (by === undefined || isRuntimeInterruption(by)) continue
      const member = await workflowMembershipReader(reader).conversation(sessionId, conversationId)
      if (member === null) throw new Error(`Workflow attempt ${attemptId} has no committed session for ${conversationId}`)
      const saved = await readPendingTurnEnd(reader, conversationId)
      if (saved?.reason === "paused" && saved.pausedBy === by) {
        // The supervisor cuts children first, so the agent's live interrupt
        // can save its own turn end but no longer reach those children.
        await pauseOwedChildren(ports, member.sessionId)
        continue
      }
      await endOwedTurn(ports, { by, kind: "workflow-agent", sessionId: member.sessionId, conversationId })
      log.info("the run saved an interrupt that the agent had not saved", { sessionId, attemptId, by })
    }
  }

  function dispose(): Promise<void> {
    disposePromise ??= Log.runWithSession(sessionId, async () => {
      const hostDisposal = await createdRuntime?.host.dispose()
      completionAcknowledged.resolve()
      await runSettled
      if (exiting) await saveInterrupts()
      createdRuntime = null
      hostEnded.resolve()
      await settleRunCut()
      // The parent's next reconciliation delivers it, which who canceled the run starts after this teardown.
      if (launch && cancel.unlanded.length > 0) await holdQueuedBackgroundNotification(eventWriter, launch.parentSessionId, launch.conversationId, canceledWorkText(sessionId, cancel.unlanded), `workflow-unlanded:${sessionId}`)
      if (hostDisposal?.kind === "failed") throw new Error(hostDisposal.failure.message)
    })
    return disposePromise
  }

  return {
    handBack,
    continueHeldMessages,
    run,
    // A workflow has no transcript that a projection event could change:
    // each agent's view reads that agent's conversation.
    applyProjectionEvent: () => {},
    abort,
    interrupt,
    interruption,
    cut,
    interruptForExit,
    stepModuleRuntimes,
    stepBackgroundTasks: (conversationId) => running ? createdRuntime?.workerBackgroundTasks(conversationId) : undefined,
    resume,
    continueCapacity,
    releaseForegroundBash: (toolUseId) => createdRuntime?.releaseForegroundBash(toolUseId) ?? false,
    transferForegroundForReplacement: async () => { await createdRuntime?.transferForegroundForReplacement() },
    terminateBackgroundWork,
    recallQueuedMessage,
    compact,
    sessionId,
    prepare,
    dispose,
  }
}

/** What an agent shows when it keeps a person's message behind a module that
 *  is off: the refusal a Resume reads, then what happens to the message. */
function heldMessageNotice({ reason, missing }: Extract<CapabilityAdmission, { ok: false }>): string {
  return `${reason.replace(/\.$/, "")}. Your message waits, and the agent continues with it once ${missing.length === 1 ? "that module is" : "those modules are"} on.`
}

function workflowResult(
  result: Awaited<ReturnType<WorkflowVmHost["run"]>>,
  cost: number,
  tokens: number,
): WorkflowResult {
  if (result.kind === "completed") {
    return { completed: true, attemptsCompleted: result.attemptsCompleted, attemptsTotal: result.attemptsTotal, cost, tokens }
  }
  if (result.kind === "paused") {
    return { completed: false, attemptsCompleted: result.attemptsCompleted, attemptsTotal: result.attemptsTotal, reason: result.reason, cost, tokens }
  }
  return {
    completed: false,
    attemptsCompleted: result.view?.attempts.filter(({ status }) => status === "completed").length ?? 0,
    attemptsTotal: result.view?.attempts.length ?? 0,
    reason: result.failure.message,
    cost,
    tokens,
  }
}
