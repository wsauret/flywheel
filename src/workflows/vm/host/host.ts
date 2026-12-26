import { Array as Arr, Effect } from "effect"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { CorruptEventRowError, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { WorkflowView } from "../../view/types.js"
import { resolveWorkflowAgents } from "../../definitions/agent-resolution.js"
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import { attemptConversations } from "./attempt-conversations.js"
import type { AttemptRunOutcome } from "./attempt-runner.js"
import type { AttemptExecutionInput, WorkflowMutation, WorkflowTransitionResult } from "../control/commands.js"
import type { BudgetLimitKind, CommittedWorkflowControl } from "../../control-facts/committed-control.js"
import type { WorkflowProposalEvent } from "../../control-facts/events.js"
import { resumesFailedAgents, resumesLiveFailedAgents } from "../recovery/fact-fold.js"
import {
  WorkflowAttemptRefusedError,
  WorkflowHostInterruptionError,
  WorkflowHostWorkerError,
  WorkflowMalformedStateError,
  type WorkflowVmHost,
  type WorkflowVmHostDeps,
  type WorkflowVmHostDisposeResult,
  type WorkflowVmHostFailure,
  type WorkflowVmHostRunResult,
} from "./host-types.js"
import { validateWorkflowBootstrap } from "../recovery/bootstrap-validation.js"
import { createWorkflowHostChildController, type WorkflowHostChildSettlement } from "./host-child-controller.js"
import { continuesAgent, runningAttemptCount, waitingAttemptCount } from "../graph/frontier.js"
import { createWorkflowHostCommitController } from "./host-commit-controller.js"
import { failureResult, lifecycleError, publicFailureCause, terminalResult, toPublicFailure } from "./host-failures.js"
import { disposeWorkflowHostLifecycle } from "./host-lifecycle.js"
import { createWorkflowRuntimePublisher } from "./host-publication.js"
import { continueWorkflowReplay } from "./replay.js"
import { parseWorkflowSessionFact } from "../facts/session-facts.js"
import { workflowAggregateId } from "../../run/run-facts.js"
import { agentFailureText } from "../../../protocol/client/work/workflow/workflow-progress.js"
import { admissionCommand, nextWorkflowCommand, transitionDecodedWorkflow } from "../control/transition.js"

const COMMAND_QUANTUM = 8
const log = Log.create({ service: "workflow-vm-host" })

/** The one control the host queues from outside: the runtime teardown's
 *  ABORT. PAUSE reaches the machine only from the pre-attempt policy. */
type HostInput = Extract<WorkflowProposalEvent, {
  type: "ABORT"
}>

interface DrivenTransition {
  readonly event: WorkflowProposalEvent
  readonly result: WorkflowTransitionResult
}



/** The workflow's facts, of which none may be corrupt. */
function storedFacts(facts: readonly (StoredFact | CorruptEventRowError)[]): readonly StoredFact[] {
  return facts.map((fact) => {
    if (fact instanceof CorruptEventRowError) throw fact
    return fact
  })
}


/** Execute the pure workflow protocol while keeping durable facts as the only publication boundary. */
export function createWorkflowVmHost(deps: WorkflowVmHostDeps): WorkflowVmHost {
  const aggregateId = workflowAggregateId(deps.sessionId)
  const { workflow } = deps
  const resolvedAgents = resolveWorkflowAgents(workflow)
  // What each agent record reads and passes on, from the definitions the
  // run is pinned to, so a Resume reruns the finished readers of work that
  // runs again.
  const readers = Object.fromEntries([...resolvedAgents].map(([id, agent]) => [id, {
    reads: agent.reads.map(({ nodeId }) => nodeId),
    transient: agent.writes.some(({ lifetime }) => lifetime === "transient"),
  }]))
  const resumeEvent = (turnBudget: TurnBudget | undefined, liftBudget: readonly BudgetLimitKind[] = []): WorkflowProposalEvent =>
    ({ type: "RESUME", readers, ...(turnBudget === undefined ? {} : { turnBudget }), ...(liftBudget.length > 0 ? { liftBudget } : {}) })
  const liftedOf = (control: CommittedWorkflowControl): ReadonlySet<BudgetLimitKind> => new Set(control.liftedBudgetLimits)

  /** Why `attempt` may not start now, or null when it may: the host's
   *  policy, then the workflow budget, whose refusal is a budget pause. */
  async function admissionRefusal(attempt: AttemptExecutionInput, lifted: ReadonlySet<BudgetLimitKind>): Promise<{ readonly reason: string; readonly budget?: true } | null> {
    const reason = await deps.preAttemptPolicy(attempt)
    if (reason) return { reason }
    const budget = await deps.budgetGate?.(lifted)
    return budget?.refusal ? { reason: budget.refusal, budget: true } : null
  }
  const children = createWorkflowHostChildController<AttemptRunOutcome, WorkflowHostWorkerError>()
  const inputs: HostInput[] = []
  let current: DrivenTransition | null = null
  let activeRun: Promise<WorkflowVmHostRunResult> | null = null
  let disposePromise: Promise<WorkflowVmHostDisposeResult> | null = null
  let acceptingInputs = true
  let stopping = false
  let abortState: "idle" | "accepted" | "committed" = "idle"
  let lastPauseReason = "Workflow paused"
  const interruptedAttempts = new Map<string, { readonly attemptId: string; readonly agentName: string; readonly reason: string }>()
  // The proposals that pause the run, held in arrival order until no other
  // attempt runs. While one is held, admission starts nothing, and every
  // attempt in flight finishes and commits its result, so a pause loses no
  // settled work. Only an abort or a host
  // failure interrupts an attempt in flight.
  const stops: WorkflowProposalEvent[] = []
  // The attempts that the current admission decision started.
  let admitted = 0
  // A person's Resume of the failed agents while other agents run, which
  // the loop proposes at its next turn, and the wait that it wakes.
  let liveResume: (PromiseWithResolvers<boolean> & { readonly turnBudget: TurnBudget | undefined }) | null = null
  // The budgets that explicit Resumes gave agents they handed back, which
  // the loop records at its next turn, as it proposes a live Resume.
  const budgetSets: Extract<WorkflowProposalEvent, { type: "TURN_BUDGET_SET" }>[] = []
  let wake = Promise.withResolvers<void>()
  // Whether the hold on new starts changed since admission last answered.
  let admissionStale = false
  // The next end of a child, taken from the queue once and kept while a
  // Resume wakes the loop, so no end is lost.
  let childEnd: Promise<WorkflowHostChildSettlement<AttemptRunOutcome, WorkflowHostWorkerError>> | null = null

  async function queue(): Promise<WorkflowView> {
    const value = await deps.queueStore.loadQueue()
    if (!value) throw lifecycleError("preflight", "Workflow queue projection requires queue.created")
    return value
  }

  async function applyStoredFacts(events: readonly StoredFact[]): Promise<void> {
    await deps.queueStore.applyStoredFact(events)
    await deps.contextStore.applyStoredFact(events)
  }

  const publisher = createWorkflowRuntimePublisher({
    emit: deps.emit,
    queue,
    setPauseReason: (reason) => { lastPauseReason = reason },
  })
  const commits = createWorkflowHostCommitController({ host: deps, resolvedAgents, publisher, queue, applyStoredFacts })

  async function commitTransition(transition: DrivenTransition): Promise<DrivenTransition> {
    const committed = await commits.commit(transition)
    if (transition.event.type === "ABORT" && committed.result.command.kind !== "commit") abortState = "committed"
    return committed
  }

  async function performPreflight(): Promise<void> {
    if (current) return
    const { facts } = await deps.reader.readSlice({ aggregateId }, true)
    const plan = validateWorkflowBootstrap(facts)
    if (!plan.executable) throw new WorkflowMalformedStateError({
      sessionId: deps.sessionId,
      message: `Workflow session ${deps.sessionId} has non-executable durable state: ${plan.reasons.map(({ kind }) => kind).join(", ")}`,
    })
    const replayed = plan.control
    // An explicit Resume of a budget pause lifts every limit that is spent
    // now, and the lift commits with the Resume (PI-AGENT-041).
    const liftBudget = deps.explicitResume && replayed.budgetPaused ? (await deps.budgetGate?.(liftedOf(replayed)))?.spent : undefined
    let event: WorkflowProposalEvent = deps.startMode === "launch" ? { type: "START" } : resumeEvent(deps.explicitResume?.turnBudget, liftBudget)
    if (deps.startMode === "operator_resume" && replayed.status !== "paused" && !resumesFailedAgents(storedFacts(facts), replayed)) {
      // RESUME is legal from a paused lifecycle and from a run that ended on
      // the failure of an agent. Every other replayed status resumes as
      // RECOVER: a crashed run replays into a state that accepts it,
      // completed control ignores it, and other failed control settles as a
      // terminal run.
      event = await recoverEvent(storedFacts(facts), replayed, deps.servedConversations)
    }
    const result = await continueWorkflowReplay(replayed, event, deps)
    if (deps.startMode === "operator_resume") {
      const command = nextWorkflowCommand(result)
      if (command.kind === "prepare_attempt") {
        const refusal = await admissionRefusal(command.attempt, new Set([...liftedOf(replayed), ...(event.type === "RESUME" ? event.liftBudget ?? [] : [])]))
        if (refusal) throw new WorkflowAttemptRefusedError({ attemptId: command.attempt.attemptId, message: refusal.reason })
      }
      if (event.type === "RESUME" && event.liftBudget) log.info("workflow budget lifted by explicit resume", { sessionId: deps.sessionId, limits: event.liftBudget })
    }
    await queue()
    try {
      await deps.onPostPreflight()
    } catch (error) {
      if (error instanceof WorkflowMalformedStateError) throw error
      throw lifecycleError("post_preflight", errorMessage(error))
    }
    current = { event, result }
    await publisher.emitInitialized()
  }


  async function prepareAttempt(transition: DrivenTransition): Promise<DrivenTransition> {
    const command = transition.result.command
    if (command.kind !== "prepare_attempt") throw lifecycleError("protocol", "Expected prepare_attempt command")
    const refusal = await admissionRefusal(command.attempt, liftedOf(transition.result.state.context.committed))
    if (refusal) {
      // The refusal stops admission; the attempts in flight still finish.
      stops.push({ type: "PAUSE", ...refusal })
      return { event: transition.event, result: { state: transition.result.state, command: { kind: "none" } } }
    }
    // An Interrupt can land while the policy and the budget are read.
    if (startHeld(command)) return transition
    const conversationId = command.attempt.conversationId ?? deps.conversationId(command.attempt)
    // The start records the budget that the attempt runs with, unless the
    // attempt already holds its own (ARCH-RUNTIME-003).
    const turnBudget = command.attempt.turnBudget === undefined ? deps.attemptTurnBudget?.(command.attempt) : undefined
    return drive(transition.result, {
      type: "ATTEMPT_STARTED",
      attemptId: command.attempt.attemptId,
      conversationId,
      ...(turnBudget === undefined ? {} : { turnBudget }),
    })
  }

  /** Fork the attempt that the last commit started, then ask admission for
   *  the next one, so every attempt that waits on no other starts before the
   *  host waits for any result. */
  function startAttempt(transition: DrivenTransition): DrivenTransition {
    const command = transition.result.command
    if (command.kind !== "run_attempts" || command.attempts.length !== 1) {
      throw lifecycleError("protocol", "Workflow host requires one started attempt per commit")
    }
    const input = command.attempts[0]
    if (!input) throw lifecycleError("protocol", "Workflow host received an empty attempt batch")
    const conversationId = requireConversationId(input)
    children.fork(
      input.attemptId,
      (signal) => deps.attemptRunner.run(input, {
        conversationId,
        signal,
        committedControl: () => {
          if (!current) throw lifecycleError("protocol", "Workflow host lost committed control during an attempt")
          return current.result.state.context.committed
        },
        conversationsOf: async (attemptId) => {
          if (!current) throw lifecycleError("protocol", "Workflow host lost committed control during an attempt")
          return attemptConversations(deps.reader, deps.sessionId, current.result.state.context.committed, attemptId)
        },
      }),
      (error) => error instanceof WorkflowHostWorkerError ? error : new WorkflowHostWorkerError({ attemptId: input.attemptId, message: errorMessage(error) }),
    )
    admitted += 1
    return { event: transition.event, result: { state: transition.result.state, command: admissionCommand(transition.result.state) } }
  }

  /** Whether an Interrupt of the whole run keeps `command` from the first
   *  start of an agent. An agent that ran before reopens, so it can park and
   *  take its own Resume. */
  function startHeld(command: WorkflowMutation): boolean {
    return command.kind === "prepare_attempt" && !continuesAgent(command.attempt) && deps.admissionHeld?.() === true
  }

  /** The command to act on now. A held start gives way to an agent that ran
   *  before, or to none, so the loop still serves a Resume and a budget. Once
   *  the hold changed, a loop that starts nothing asks admission again. */
  function admittedCommand({ state, command }: WorkflowTransitionResult): WorkflowMutation {
    const asksAgain = admissionStale && command.kind === "none" && stops.length === 0
    return startHeld(command) || asksAgain ? admissionCommand(state, deps.admissionHeld?.() === true) : command
  }

  /** One record per admission decision, once admission starts no more. */
  function recordAdmission(): void {
    if (admitted === 0 || !current) return
    const control = current.result.state.context.committed
    DebugLog.record({
      type: "workflow.attempts.admitted",
      sessionId: deps.sessionId,
      payload: {
        admitted,
        running: runningAttemptCount(control),
        waiting: waitingAttemptCount(control),
        cap: control.guardrails.maxParallel ?? null,
      },
    })
    admitted = 0
  }

  /** Interrupt every child whose attempt committed control no longer runs:
   *  the siblings of an attempt whose result failed the run, and every
   *  attempt that an abort stopped. Their ends are discarded, and a Resume
   *  starts each again in its conversation. A pause never stops a child,
   *  because the host commits a pause only when no other child runs. */
  function interruptStoppedChildren(): void {
    if (!current) return
    const running = new Set(current.result.state.context.committed.attempts.flatMap(({ id, state }) => state._tag === "running" ? [id] : []))
    for (const attemptId of children.inFlight()) {
      if (!running.has(attemptId)) children.interrupt(attemptId)
    }
  }

  /** The transition that one child's end proposes, or null when the end
   *  changes nothing now: the host stops, an abort interrupted the attempt,
   *  committed control stopped the attempt before it ended, or the end
   *  pauses the run while other children run, so it waits in `stops`. */
  async function settleChild(end: WorkflowHostChildSettlement<AttemptRunOutcome, WorkflowHostWorkerError>): Promise<DrivenTransition | null> {
    if (stopping || !current) return null
    const attempt = current.result.state.context.committed.attempts.find(({ id }) => id === end.attemptId)
    if (end.kind !== "value") {
      if (abortState !== "idle") {
        const row = (await queue()).attempts.find(({ id }) => id === end.attemptId)
        if (!row) throw lifecycleError("projection", `Workflow view has no interrupted attempt "${end.attemptId}"`)
        interruptedAttempts.set(row.id, { attemptId: row.id, agentName: row.name, reason: lastPauseReason })
        return null
      }
      if (attempt?.state._tag !== "running") return null
      throw end.kind === "error" ? end.error : new WorkflowHostWorkerError({ attemptId: end.attemptId, message: "The attempt was interrupted" })
    }
    if (attempt?.state._tag !== "running") return null
    const outcome = end.value
    if (outcome.kind === "success") {
      return drive(current.result, {
        type: "ATTEMPT_SUCCEEDED",
        outcome: {
          attemptId: outcome.attemptId,
          conversationId: outcome.conversationId,
          handoff: outcome.handoff,
          reassessment: outcome.reassessment,
          ...(outcome.issues === undefined ? {} : { issues: outcome.issues }),
          ...(outcome.toolUses === undefined ? {} : { toolUses: outcome.toolUses }),
        },
      })
    }
    const failure: WorkflowProposalEvent = { type: "ATTEMPT_FAILED", failure: outcome }
    const proposed = drive(current.result, failure)
    if (children.inFlight().size > 0 && proposed.result.state.context.pending?.proposedCommitted.status === "paused") {
      stops.push(failure)
      return null
    }
    lastPauseReason = outcome.reason
    return proposed
  }

  /** The first held stop, proposed once no child runs. The first stop that
   *  commits pauses the run, which puts the attempt of every later held
   *  failure back to pending with its conversation, as an abort does, so a
   *  Resume runs each of them again. */
  function proposeHeldStop(transition: DrivenTransition): DrivenTransition {
    const stop = stops.shift()
    const { lifecycle } = transition.result.state
    if (!stop || (lifecycle !== "executing" && lifecycle !== "ready")) {
      stops.length = 0
      return transition
    }
    lastPauseReason = stop.type === "PAUSE" ? stop.reason : stop.type === "ATTEMPT_FAILED" ? agentFailureText(stop.failure) : lastPauseReason
    return drive(transition.result, stop)
  }

  async function loop(): Promise<WorkflowVmHostRunResult> {
    try {
      const preflightFailure = await preflight()
      if (preflightFailure) return failureResult(preflightFailure)
      let commandsSinceYield = 0
      while (current) {
        if (stopping) throw new WorkflowHostInterruptionError({ operation: "host", message: "Workflow host disposed" })
        const command = admittedCommand(current.result)
        if (command !== current.result.command) {
          admissionStale = false
          current = { event: current.event, result: { state: current.result.state, command } }
        }
        if (command.kind !== "commit") {
          const input = inputs.shift()
          if (input) {
            current = drive(current.result, input)
            // The machine refuses an abort that reaches settled control: a
            // run that completed while the abort waited for its turn.
            if (current.result.command.kind !== "commit") refuseAbort()
            continue
          }
          // A Resume waits for a turn that starts nothing, so it never
          // drops an attempt that a commit started and the host has not forked.
          if (liveResume && command.kind === "none") {
            const request = liveResume
            liveResume = null
            const admits = abortState === "idle" && resumesLiveFailedAgents(current.result.state.context.committed)
            if (admits) current = drive(current.result, resumeEvent(request.turnBudget))
            request.resolve(admits)
            continue
          }
          const budgetSet = command.kind === "none" ? budgetSets.shift() : undefined
          if (budgetSet) {
            const { committed } = current.result.state.context
            const running = budgetSet.attemptIds.filter((id) => committed.attempts.some((attempt) => attempt.id === id && attempt.state._tag === "running"))
            if (abortState === "idle" && current.result.state.lifecycle === "executing" && Arr.isReadonlyArrayNonEmpty(running)) {
              current = drive(current.result, { ...budgetSet, attemptIds: running })
            }
            continue
          }
        }

        const action = runnableAction(command)
        if (action === "commit") {
          current = await commitTransition(current)
          interruptStoppedChildren()
        } else if (action === "prepare") current = await prepareAttempt(current)
        else if (action === "start") current = startAttempt(current)
        else if (children.inFlight().size > 0 || childEnd) {
          // Every attempt that can start runs; wait for the first to end, or
          // for a Resume of the failed agents.
          recordAdmission()
          if (deps.admissionHeld?.() === true) deps.onAdmissionHeld?.()
          childEnd ??= children.next()
          const end = await Promise.race([childEnd, wake.promise.then(() => null)])
          if (end === null) {
            wake = Promise.withResolvers()
            continue
          }
          childEnd = null
          const next = await settleChild(end)
          if (next) current = next
          continue
        } else if (stops.length > 0) {
          current = proposeHeldStop(current)
          continue
        } else if (startHeld(admissionCommand(current.result.state))) {
          // Every agent that ran has ended, and the hold keeps the others.
          recordAdmission()
          deps.onAdmissionHeld?.()
          await wake.promise
          wake = Promise.withResolvers()
          continue
        } else {
          recordAdmission()
          return terminalResult(current.result, await queue(), lastPauseReason)
        }

        commandsSinceYield += 1
        if (command.kind === "commit" || commandsSinceYield >= COMMAND_QUANTUM) {
          commandsSinceYield = 0
          await Effect.runPromise(Effect.yieldNow)
        }
      }
      throw lifecycleError("protocol", "Workflow host lost its machine transition")
    } catch (error) {
      // No result of an attempt in flight can commit any more, so none of
      // them may keep calling a provider or editing the project.
      children.interrupt()
      stops.length = 0
      return failureResult(toPublicFailure(error))
    } finally {
      liveResume?.resolve(false)
      liveResume = null
    }
  }

  async function preflight(): Promise<WorkflowVmHostFailure | null> {
    try {
      await performPreflight()
      return null
    } catch (error) {
      return toPublicFailure(error)
    }
  }

  function run(): Promise<WorkflowVmHostRunResult> {
    if (activeRun) return activeRun
    if (disposePromise) return Promise.resolve(failureResult({
      kind: "lifecycle",
      operation: "run",
      message: "Workflow host is disposed",
      failures: [],
    }))
    const promise = loop().finally(() => {
      if (activeRun === promise) activeRun = null
    })
    activeRun = promise
    return promise
  }

  async function drainAcceptedControls(): Promise<WorkflowVmHostRunResult> {
    let result = await (activeRun ?? run())
    if (abortState === "accepted" && result.kind !== "failed") result = await run()
    return result
  }

  /** Records that an abort found settled control and leaves the host as if
   *  no abort arrived. Completed control is final (PI-INTERACTION-022), so
   *  the abort only ends the runner's wait for the parent. */
  function refuseAbort(): false {
    abortState = "idle"
    log.info("workflow refused abort of settled control", { sessionId: deps.sessionId, lifecycle: current?.result.state.lifecycle })
    return false
  }

  async function abort(reason: string): Promise<boolean> {
    if (!acceptingInputs || abortState !== "idle") return false
    // Parent reconciliation can keep the runner live after the VM failed.
    const lifecycle = current?.result.state.lifecycle
    if (lifecycle === "completed" || (!activeRun && lifecycle === "failed")) return refuseAbort()
    lastPauseReason = reason
    abortState = "accepted"
    inputs.push({ type: "ABORT", reason })
    children.interrupt()
    wake.resolve()
    const result = await drainAcceptedControls()
    if (result.kind === "failed") throw publicFailureCause(result.failure)
    // A run that completed before the abort could commit refused it.
    if (result.kind === "completed") return false
    if (abortState === "accepted") throw lifecycleError("abort", "Abort settled as paused before its commit")
    return true
  }

  /** A person's Resume of the failed agents while other agents of the run
   *  still run: the loop proposes RESUME at its next turn, which reopens
   *  each failed agent in a continuation of its conversation, and its
   *  dependents run once it completes. An interrupt that holds the agents
   *  that have not started keeps holding them. False when the run has no work
   *  left, an abort is under way, or control holds no failed agent to run
   *  again; a run that already ended takes the Resume of a failed run. */
  function resumeFailedAgents(turnBudget?: TurnBudget): Promise<boolean> {
    if (!acceptingInputs || abortState !== "idle" || !activeRun || !current || !resumesLiveFailedAgents(current.result.state.context.committed)) return Promise.resolve(false)
    liveResume ??= { ...Promise.withResolvers<boolean>(), turnBudget }
    wake.resolve()
    return liveResume.promise
  }

  /** Records `turnBudget` for the running attempts `attemptIds`, the agents
   *  that an explicit Resume handed back with its own budget, at the loop's
   *  next turn. An attempt that ended meanwhile keeps its record. */
  function replaceTurnBudget(attemptIds: readonly string[], turnBudget: TurnBudget): void {
    if (!acceptingInputs || !activeRun || !Arr.isReadonlyArrayNonEmpty(attemptIds)) return
    budgetSets.push({ type: "TURN_BUDGET_SET", attemptIds, turnBudget })
    wake.resolve()
  }

  function admissionChanged(): void {
    admissionStale = true
    wake.resolve()
  }

  async function disposeHost(): Promise<WorkflowVmHostDisposeResult> {
    acceptingInputs = false
    if (abortState === "accepted") {
      children.interrupt()
      await drainAcceptedControls()
    }
    stopping = true
    children.interrupt()
    wake.resolve()
    const result = await disposeWorkflowHostLifecycle(
      deps.lifecycle,
      async () => {
        await children.settle()
        for (const interrupted of interruptedAttempts.values()) await deps.emit({ type: "workflow.attempt.interrupted", data: interrupted })
        interruptedAttempts.clear()
      },
      async () => { await activeRun },
    )
    await children.close()
    inputs.length = 0
    return result
  }

  function dispose(): Promise<WorkflowVmHostDisposeResult> {
    disposePromise ??= disposeHost()
    return disposePromise
  }

  /** The action the host takes on its own for `command`, or undefined when it
   *  can only wait for an attempt in flight, a held stop, or an input. */
  function runnableAction(command: DrivenTransition["result"]["command"]): "commit" | "prepare" | "start" | undefined {
    if (command.kind === "commit") return "commit"
    if (command.kind === "prepare_attempt") return stops.length === 0 ? "prepare" : undefined
    if (command.kind === "run_attempts") return "start"
    return undefined
  }

  function hasRunnableWork(): boolean {
    if (stopping) return false
    if (!current) return true
    const command = admittedCommand(current.result)
    // A worker starts inside `children.fork`, before `current` leaves the start command it was forked from.
    if (command.kind === "run_attempts") return command.attempts.some(({ attemptId }) => !children.inFlight().has(attemptId))
    return runnableAction(command) !== undefined
  }

  return { preflight, run, abort, resumeFailedAgents, replaceTurnBudget, admissionChanged, dispose, hasRunnableWork }
}

/** The RECOVER of a crashed run. It names each attempt in flight whose
 *  conversation recorded a served response after the attempt's latest
 *  start. Every recovery restarts each attempt in flight, so that start is
 *  also later than the run's previous recovery. */
async function recoverEvent(
  facts: readonly StoredFact[],
  control: CommittedWorkflowControl,
  servedConversations: WorkflowVmHostDeps["servedConversations"],
): Promise<WorkflowProposalEvent> {
  const startedAt = new Map<string, number>()
  for (const stored of facts) {
    if (stored.type !== "attempt.started") continue
    const fact = parseProjectionFact(stored, parseWorkflowSessionFact)
    if (fact.type === "attempt.started") startedAt.set(fact.payload.attemptId, stored.position)
  }
  const inFlight = control.attempts.flatMap(({ id, state, conversationId }) => state._tag === "running" && conversationId !== null ? [{ id, conversationId }] : [])
  const served = await servedConversations(new Map(inFlight.map(({ id, conversationId }) => [conversationId, startedAt.get(id) ?? 0])))
  return { type: "RECOVER", progressed: inFlight.filter(({ conversationId }) => served.has(conversationId)).map(({ id }) => id) }
}

// The state came from the machine one transition earlier and the event is
// built typed in this module, so both are already inside the strict boundary
// that replay parsed. Re-parsing here would violate the parse-at-
// replay contract transition.ts documents.
function drive(result: WorkflowTransitionResult, event: WorkflowProposalEvent): DrivenTransition {
  return { event, result: transitionDecodedWorkflow(result.state, event) }
}

function requireConversationId(input: { readonly conversationId: string | null; readonly attemptId: string }): string {
  if (input.conversationId) return input.conversationId
  throw lifecycleError("protocol", `Running attempt "${input.attemptId}" has no committed conversation id`)
}

