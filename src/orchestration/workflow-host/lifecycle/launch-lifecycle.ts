import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../infra/diagnostics/operation-log.js"
import { readTerminalHandoff, readWorkflowCompletionEvidence, workflowCompletionContent, workflowStopContent } from "../../../workflows/vm/recovery/workflow-completion.js"
import type { BackgroundWorkTracking } from "../../session/control/background-work/background-work.js"
import { childRunSummary, type BackgroundKillSource, type BackgroundWorkResult, type ChildInterruption } from "../../session/control/background-work/background-work-types.js"
import { parentHost } from "../../chat/children/parent-host.js"
import { textField } from "../../../infra/substrate/output/tools/json-field.js"
import { readToolExecution } from "../../session/runtime-facts/tool-execution-projection.js"
import { workflowCallSource, workflowSourceLabel } from "../../../infra/substrate/output/tools/workflow-call-source.js"
import type { StoppedBy } from "../../../protocol/runtime/app-service-types.js"
import { readChildStop } from "../../session/control/chat-session-run-evidence.js"
import { recordChildWorkflowStartFailure, recordChildWorkflowStop } from "../../session/control/children/child-workflow-result.js"
import { observeSessionChanged } from "../../session/control/messaging/reply-waits.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import type { ChatRunner } from "../../chat/runner-types.js"
import type { SessionStore } from "../../session-store/types.js"
import type { ChildSessionReconciliation } from "../../session/control/children/child-session-reconciliation.js"
import type { SessionManager } from "../../session/manager.js"
import type { SessionLifecycleState } from "../../session/metadata/types.js"
import type { WorkflowHosts } from "../host-collection.js"
import type { WorkflowCompletionAcknowledgement, WorkflowResult } from "../runner-types.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import { endRunWork } from "../attempt/kept-work.js"

const log = Log.create({ service: "workflow-controller" })

interface WorkflowOrigin {
  workflowName: string
  resolve: (result: BackgroundWorkResult) => void
  tracking: WorkflowRunTracking
  /** Ends the run's wait for the proof of its end, unproven, when a Resume
   *  retires the run or the origin leaves (`forget`): nothing that the
   *  proof settles is left then. */
  release: PromiseWithResolvers<UnprovenEnd>
  retired: boolean
}

interface UnprovenEnd {
  readonly durable: false
}

interface WorkflowRunTracking {
  readonly done: Promise<BackgroundWorkResult>
  readonly terminate: (source: BackgroundKillSource) => Promise<void>
  readonly interruption: ChildInterruption
}

export interface WorkflowLaunchLifecycle {
  restoreLaunchTracking(id: string, tasks: BackgroundWorkTracking): Promise<void>
  /** Registers a run with its original parent. A `new` run, a launch or a
   *  Resume that starts a runner, gets its own tracking and replaces the
   *  parent's observer of an earlier run, so a late notice of that run
   *  retires only that run. A `continued` run keeps the tracking it has. */
  track(id: string, workflowName: string, run: "new" | "continued"): Promise<WorkflowRunTracking>
  /** Whether a person or the parent agent interrupted the launched child
   *  now, read from its runner, for the parent's background work. */
  interruption(id: string): ChildInterruption
  /** The runner's report that who made its interrupt changed. */
  notifyInterruption(id: string): void
  stopLaunch(id: string, stoppedBy: StoppedBy): Promise<void>
  /** A Resume retires the ended run whose runner it replaces, so the
   *  runner no longer waits for the proof that its end is durable: the
   *  proof can wait on the parent's
   *  turn, and that turn can be the one that asked for the Resume. The
   *  report continues behind the retirement and settles only the tracking
   *  of the retired run, so it never ends the run that replaces it, and a
   *  failure notice that the parent has not received yet is superseded by
   *  the end of the next run (ARCH-WORKFLOWS-035). */
  retire(id: string): void
  notifyOriginCoreCompleted(id: string, result: WorkflowResult): Promise<WorkflowCompletionAcknowledgement>
  handleRunnerDone(id: string, result: WorkflowResult): Promise<void>
  handleRunnerError(id: string, err: unknown): Promise<void>
  handleStartFailure(id: string, err: unknown): Promise<void>
}

/** What the launch lifecycle reads of the workflow host's composition. */
export interface WorkflowLaunchLifecycleDeps {
  workflowHosts: WorkflowHosts
  sessionStore: SessionStore
  manager: SessionManager
  readonly projectRoot: string
  /** Attaches a launched child's parent chat without starting a turn. */
  openChatRunner?: (sessionId: string) => Promise<ChatRunner | undefined>
  onRunnerDone?: (id: string, lifecycleState: SessionLifecycleState, result: WorkflowResult) => void
  onRunnerError?: (id: string, errorMessage: string) => void | Promise<void>
  eventReader: AsyncEventStateReadSurface
  projectionReader: AsyncEventStateReadSurface
  eventWriter: AsyncEventWriter
  /** Admits a child workflow's completion delivery through its parent chat's actor. */
  reconcileChildSessionCompletions?: (parentSessionId: string) => Promise<ChildSessionReconciliation>
}

/** Owns live launch promises while durable reconciliation remains the settlement authority. */
export function createWorkflowLaunchLifecycle(deps: WorkflowLaunchLifecycleDeps): WorkflowLaunchLifecycle {
  const { workflowHosts, projectionReader } = deps
  const runs = workflowRunReader(projectionReader)
  const origins = new Map<string, WorkflowOrigin>()
  // The parent's background work that observes each launched child's
  // interrupt. The interrupt itself lives only in the child's runner, the
  // one that a later run of the child also reports from.
  const interruptionListeners = new Map<string, Set<() => void>>()

  async function track(id: string, workflowName: string, run: "new" | "continued"): Promise<WorkflowRunTracking> {
    const binding = (await runs.read(id))?.launchedFrom
    const host = binding?.toolUseId
      ? await parentHost(deps, binding.parentSessionId, binding.conversationId)
      : undefined
    if (binding?.toolUseId && deps.openChatRunner && !host?.backgroundTasks) throw new Error(`Resume parent '${binding.parentSessionId}' first: the child's parent host is not running.`)
    const tasks = host?.backgroundTasks
    const existing = origins.get(id)
    let tracked = existing?.tracking
    if (!tracked || run === "new") {
      // The earlier run ended without its parent's acknowledgement, so
      // nothing settles its tracking: the parent stops observing it here.
      if (existing) {
        tasks?.detach(id)
        forget(id, existing)
      }
      const completion = Promise.withResolvers<BackgroundWorkResult>()
      // Only a person or the parent agent cancels a child. A runtime stop
      // interrupts it, and a later Resume continues it (PI-INTERACTION-115).
      const terminate = (source: BackgroundKillSource) => source === "agent" || source === "user" ? stopLaunch(id, source === "agent" ? "agent" : "person") : workflowHosts.remove(id, "runtime")
      tracked = { done: completion.promise, terminate, interruption: interruption(id) }
      origins.set(id, { workflowName, resolve: completion.resolve, tracking: tracked, release: Promise.withResolvers<UnprovenEnd>(), retired: false })
    }
    if (binding?.toolUseId && tasks) await observe(id, workflowName, tracked, { parentSessionId: binding.parentSessionId, toolUseId: binding.toolUseId }, tasks)
    return tracked
  }

  async function restoreLaunchTracking(id: string, tasks: BackgroundWorkTracking): Promise<void> {
    const origin = origins.get(id)
    if (!origin) return
    const binding = (await runs.read(id))?.launchedFrom
    if (binding?.toolUseId) await observe(id, origin.workflowName, origin.tracking, { parentSessionId: binding.parentSessionId, toolUseId: binding.toolUseId }, tasks)
  }

  async function observe(id: string, workflowName: string, tracked: WorkflowRunTracking, binding: { parentSessionId: string; toolUseId: string }, tasks: BackgroundWorkTracking): Promise<void> {
    const tool = await readToolExecution(projectionReader, binding.parentSessionId, binding.toolUseId)
    // Completion can settle the run while its parent's call is read.
    if (origins.get(id)?.tracking !== tracked) return
    const record = tasks.processRecord(id)
    if (record?.status === "running" || record?.status === "stopping") return
    const source = workflowCallSource(tool?.input)
    const label = source ? workflowSourceLabel(source) : workflowName
    const description = tool?.input ? textField(tool.input, "summary") ?? label : label
    tasks.track({
      done: tracked.done,
      kill: { run: tracked.terminate },
      interruption: tracked.interruption,
      hostClose: "detach",
      meta: {
        id, type: "workflow", description, toolUseId: binding.toolUseId,
        ...childRunSummary("workflow", description, workflowName),
      },
    })
  }

  function interruption(id: string): ChildInterruption {
    return {
      interruptedBy() {
        return workflowHosts.get(id)?.interruption()
      },
      observe(listener) {
        const listeners = interruptionListeners.get(id) ?? new Set<() => void>()
        interruptionListeners.set(id, listeners)
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) interruptionListeners.delete(id)
        }
      },
    }
  }

  function notifyInterruption(id: string): void {
    const listeners = interruptionListeners.get(id)
    if (!listeners) return
    log.info("workflow interruption reported to its parent", { sessionId: id })
    for (const listener of listeners) listener()
  }

  /** The parent's call that launched a bound child, or nothing for an
   *  unbound one. */
  async function launchCall(id: string): Promise<{ readonly parentSessionId: string; readonly toolUseId: string } | undefined> {
    const session = await runs.read(id)
    if (!session?.launchedFrom?.toolUseId) return undefined
    return { parentSessionId: session.launchedFrom.parentSessionId, toolUseId: session.launchedFrom.toolUseId }
  }

  /** Answers a model's waiting call, if one still waits, from the Stop its
   *  parent's call records. */
  async function answerStop(id: string, stoppedBy: StoppedBy): Promise<void> {
    const origin = origins.get(id)
    if (!origin) return
    const handoff = await readTerminalHandoff(projectionReader, id)
    // Another end, or the tracking of a later run, can take the origin
    // during the read.
    if (origins.get(id) !== origin) return
    forget(id, origin)
    origin.resolve({ status: stoppedBy === "person" ? "stopped" : "cancelled", content: workflowStopContent({ label: origin.workflowName, sessionId: id, stoppedBy, handoff }) })
  }

  /** How the end of a child's run stands for its parent's call, as the
   *  child's runner reports that end. The parent's reconciliation proves
   *  the end durable, and the runner waits for it. A call that holds a Stop
   *  is settled already, and the Stop asked the parent to reconcile, so the
   *  runner of a stopped child does not wait: that reconciliation runs
   *  behind the parent's running turn, and that turn can wait for the
   *  teardown the Stop started. An unbound child has no call, so its end
   *  stands at once. */
  async function reportEnd(id: string): Promise<{ readonly durable: boolean; readonly stoppedBy?: StoppedBy }> {
    const call = await launchCall(id)
    if (!call) return { durable: true }
    const stoppedBy = await readChildStop(projectionReader, call)
    if (stoppedBy) return { durable: true, stoppedBy }
    const reconciliation = await deps.reconcileChildSessionCompletions?.(call.parentSessionId)
    if (!reconciliation?.durableTerminalChildSessionIds?.includes(id)) return { durable: false }
    // A Stop that lands while the parent reconciles is the call's result.
    const lateStop = origins.has(id) ? await readChildStop(projectionReader, call) : undefined
    return lateStop ? { durable: true, stoppedBy: lateStop } : { durable: true }
  }

  /** The end report of the run that `origin` tracks, which ends at once,
   *  unproven, when the origin is released. */
  function reportRunEnd(id: string, origin: WorkflowOrigin | undefined): Promise<{ readonly durable: boolean; readonly stoppedBy?: StoppedBy }> {
    return origin ? Promise.race([reportEnd(id), origin.release.promise]) : reportEnd(id)
  }

  /** The origin leaves, and so does every wait of its runner on the proof
   *  of its end. The Stop that took it is the call's result, and its
   *  teardown must not wait on the parent's turn (`stopLaunch`). */
  function forget(id: string, origin: WorkflowOrigin): void {
    if (origins.get(id) === origin) origins.delete(id)
    origin.release.resolve({ durable: false })
  }

  function retire(id: string): void {
    const origin = origins.get(id)
    if (!origin || origin.retired) return
    origin.retired = true
    origin.release.resolve({ durable: false })
    log.info("workflow run retired by a resume", { sessionId: id })
  }

  function notifyOriginCoreCompleted(id: string, result: WorkflowResult): Promise<WorkflowCompletionAcknowledgement> {
    return reportOriginEnd(id, result, origins.get(id))
  }

  /** Reports the end of the run that `origin` tracks. A retired run's report
   *  waits for its proof behind the retirement. */
  async function reportOriginEnd(id: string, result: WorkflowResult, origin: WorkflowOrigin | undefined): Promise<WorkflowCompletionAcknowledgement> {
    const end = await reportRunEnd(id, origin?.retired ? undefined : origin)
    if (!end.durable) return end
    if (end.stoppedBy) {
      await answerStop(id, end.stoppedBy)
      return end
    }
    // A Stop, or the tracking of the run that replaced this one, can take
    // the origin during each read.
    if (!origin || origins.get(id) !== origin) return end
    const evidence = await readWorkflowCompletionEvidence(projectionReader, id)
    if (origins.get(id) !== origin) return end
    forget(id, origin)
    origin.resolve({
      status: result.completed ? "completed" : "failed",
      content: workflowCompletionContent({
        status: result.completed ? "completed" : "failed",
        label: origin.workflowName,
        sessionId: id,
        ...(result.reason ? { reason: result.reason } : {}),
        ...evidence,
      }),
      usage: { totalTokens: result.tokens, toolUses: result.attemptsCompleted, durationMs: 0 },
    })
    return end
  }

  /** The one Cancel of a launched workflow (`WorkflowLaunchHost.stopLaunch`),
   *  which makes it final (PI-INTERACTION-115). The Cancel is the result of
   *  the parent's launching call, so the child's row, its resume, and the
   *  parent's transcript all read it from one fact. The fact lands before
   *  the teardown, because the teardown takes the child idle and every
   *  client re-reads the child's admitted actions on that edge. A call that
   *  holds an earlier result, such as a failed run's or a start failure's,
   *  is corrected through the workflow correction fact, leaving the earlier
   *  fact intact. A completed workflow is final already, so its Cancel
   *  records nothing.
   *
   *  The Stop is complete once the fact is durable. It answers a model's
   *  waiting call from the fact at once, then asks the parent to reconcile
   *  and the session store to tear the child down, and it waits for
   *  neither. The parent's reconciliation delivers the notification the
   *  parent reads, behind the parent's running turn, and that turn can wait
   *  on the answer. The teardown reports the child's end from the fact, so
   *  it does not wait for the parent (`reportEnd`). A runner that began to
   *  report an earlier end before the Stop landed stops waiting for that
   *  report when the Stop answers the call (`forget`). A host that
   *  still prepares is torn down too, and its run also pauses before its
   *  first attempt, where the workflow host reads the Stop. The session
   *  store owns the teardown, and its disposal awaits it. The teardown lands
   *  the agents' work, also of a run that no host runs (`endRunWork`), and
   *  the parent reconciles once more after it only when work did not land.
   *  A failure of any of them is logged, and the parent's next activation
   *  reconciles again. */
  async function stopLaunch(id: string, stoppedBy: StoppedBy): Promise<void> {
    const child = await runs.read(id)
    const binding = child?.launchedFrom
    if (!child || !binding?.toolUseId) {
      log.info("workflow stop decision", { sessionId: id, stoppedBy, decision: "unbound" })
      return
    }
    const { parentSessionId } = binding
    // A host that still prepares a run is torn down too; it is tracked only
    // once prepared. A host whose run ended only waits for its parent.
    const hosted = origins.has(id) || (workflowHosts.allIds().includes(id) && !workflowHosts.isRunning(id))
    const stopped = await recordChildWorkflowStop({ reader: deps.eventReader, projectionReader, writer: deps.eventWriter, parentSessionId, toolUseId: binding.toolUseId, childSessionId: id, workflowDefinitionId: child.workflowDefinitionId, stoppedBy })
    log.info("workflow stop decision", { sessionId: id, parentSessionId, stoppedBy, hosted, decision: stopped ? "stopped" : "already-final" })
    if (!stopped) {
      // The call holds a current Cancel already, or the workflow completed:
      // a host that still holds the run is the teardown of that end, which
      // this Cancel joins.
      if (hosted) tearDown(id, parentSessionId, workflowHosts.abort(id, stoppedBy))
      return
    }
    await answerStop(id, stoppedBy)
    // An interrupted child has no live run to report its end, so each wait
    // on it learns of the Stop here (PI-INTERACTION-136).
    void observeSessionChanged(projectionReader, id).catch((error: unknown) => {
      log.warn("workflow stop could not end the waits on the child", { sessionId: id, error: errorMessage(error) })
    })
    void deps.reconcileChildSessionCompletions?.(parentSessionId).catch((error: unknown) => {
      log.warn("workflow stop reconciliation failed", { sessionId: id, parentSessionId, error: errorMessage(error) })
    })
    tearDown(id, parentSessionId, endRunWork(
      { reader: deps.eventReader, projectionReader, writer: deps.eventWriter, projectRoot: deps.projectRoot, workflowId: id, run: child },
      () => workflowHosts.abort(id, stoppedBy),
    ).then(async (notices) => { if (notices.length > 0) await deps.reconcileChildSessionCompletions?.(parentSessionId) }))
  }

  /** Records a failure of a teardown that no caller waits for. */
  function tearDown(id: string, parentSessionId: string, teardown: Promise<unknown>): void {
    void teardown.catch((error: unknown) => {
      log.warn("workflow stop teardown failed", { sessionId: id, parentSessionId, error: errorMessage(error) })
    })
  }

  async function handleRunnerDone(id: string, result: WorkflowResult): Promise<void> {
    const origin = origins.get(id)
    if (origin?.retired) {
      void reportOriginEnd(id, result, origin).catch((error: unknown) => {
        recordBackgroundFailure(log, "report the end of a retired workflow run", { sessionId: id }, error)
      })
    } else if (origin) await reportOriginEnd(id, result, origin)
    deps.onRunnerDone?.(id, "inactive", result)
  }

  /** A published child whose runtime could not start (ARCH-SESSIONS-021). Its parent's
   *  call records the failure as its result, never as a Stop, and the child
   *  then fails through the runner-error path: it stays published, paused,
   *  and resumable, and its launch settles failed through reconciliation. */
  async function handleStartFailure(id: string, err: unknown): Promise<void> {
    const child = await runs.read(id)
    if (child?.launchedFrom?.toolUseId) {
      await recordChildWorkflowStartFailure({
        reader: deps.eventReader,
        projectionReader,
        writer: deps.eventWriter,
        parentSessionId: child.launchedFrom.parentSessionId,
        toolUseId: child.launchedFrom.toolUseId,
        childSessionId: id,
        workflowDefinitionId: child.workflowDefinitionId,
      })
    }
    await handleRunnerError(id, err)
  }

  async function handleRunnerError(id: string, err: unknown): Promise<void> {
    const message = errorMessage(err)
    const reporting = origins.get(id)
    const end = await reportRunEnd(id, reporting)
    if (end.stoppedBy) await answerStop(id, end.stoppedBy)
    const origin = end.durable && reporting !== undefined && origins.get(id) === reporting ? reporting : undefined
    if (origin) forget(id, origin)
    try {
      await deps.onRunnerError?.(id, message)
    } finally {
      origin?.resolve({ status: "failed", content: `Workflow "${origin.workflowName}" failed: ${message}` })
    }
  }

  return {
    restoreLaunchTracking,
    track,
    interruption,
    notifyInterruption,
    stopLaunch,
    retire,
    notifyOriginCoreCompleted,
    handleRunnerDone,
    handleRunnerError,
    handleStartFailure,
  }
}
