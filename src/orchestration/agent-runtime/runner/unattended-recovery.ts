/**
 * The recovery policy of one run that continues without a person: an agent
 * of a workflow, a subagent child, or a headless task, which runs with no
 * person at the keyboard, and a chat's turn, which only waits for model
 * capacity (PI-MODEL-039). It is the `recover` hook of the run's turns
 * (`runWithResilience`) and decides, after each run that failed, whether the
 * run continues from its recorded conversation. The provider walk owns every
 * retry and failover inside one request; this policy owns only that decision.
 * A chat lets every other failure stand, as before: a person decides there
 * whether to send again. Every agent of an unattended Agent Client Protocol
 * run, its chat and every agent that the chat starts, has no person who can
 * end a wait and no deadline of its own. It lets a spent usage limit, quota,
 * or credit stand as its failure, whether the provider stated its reset or
 * not, and waits only for a hold that clears by itself: a rate limit or
 * Flywheel's own recheck of an outage. When one candidate's limit is spent
 * and another's hold clears by itself, it waits for that hold, and only when
 * every candidate's limit is spent does its failure stand (PI-AGENT-128,
 * PI-AGENT-118).
 *
 * - A fault that needs a person ends the run: a request the provider
 *   rejected, a refused credential or grant, a model that the profile does
 *   not configure, a content refusal that the run could not repair, a context
 *   overflow.
 * - A failure that a limit of the run ended stands: an output overflow ends
 *   only after the agent loop spent its continuation limit, and a run again
 *   would grant that limit again (PI-AGENT-023).
 * - A wait for the run's own model is not an attempt. The run never moves to
 *   another model (ARCH-RUNTIME-082). When the walk found no candidate and
 *   every candidate that waiting can help states when it serves again, or the
 *   model has no admitted route and is checked again after the safe recheck
 *   interval, the run waits until then, judged by the wall clock, so a machine
 *   that slept through the time continues when it wakes. A sign-in, a key, an
 *   account, or a model setting change rechecks the executor's capacity
 *   ledger, which ends the wait at once when the setting changed or the
 *   model can serve now, and the run continues (PI-MODEL-039). As it starts to
 *   wait, a run that a project executor serves arms its durable capacity
 *   wait (`capacity-wait.ts`), so the wait survives the process; a headless
 *   task's wait lives and ends with its own process. When the time comes, the run that continues keeps
 *   the wait armed until it ends (`settle`), so an exit during its first
 *   request leaves the wait owed; a run that finds the routes still spent
 *   arms it again at the next time. A person's message, an ordinary interrupt, and
 *   the run's cancellation withdraw it at once. A planned cut leaves the deadline owed. When the model's access is pending, the
 *   run waits until the profile's access audit settles, and then takes the
 *   counted rule below.
 * - Any other fault can clear. The run continues after a pause of 5 s, 10 s,
 *   20 s, 40 s, 80 s, and 160 s, and the seventh fault in a row ends it. A run
 *   that served a model request starts the count over, so only six fresh
 *   attempts in a row with no served request end the run. A walk whose routes
 *   that can serve now lost their connection, stalled, or blocked the request
 *   without a reason is such a fault, also when the model's other routes are
 *   spent. When a spent route of the model then exists, the seventh fault does
 *   not end the run: the run waits for capacity and checks again as
 *   PI-MODEL-039 states (PI-AGENT-118).
 *
 * A wait shows as one status notice that names the agent and when it
 * continues, and a capacity wait also names the model and why it cannot
 * serve (PI-MODEL-063). Only the end of that wait removes it. It has no action: the
 * agent needs nothing from the person. An interrupt ends the wait without
 * starting another run for model capacity or access.
 * The run's cancellation ends the wait, and the turn ends aborted.
 */

import { abortableSleep, mergeAbortSignals } from "../../../infra/timing/abort.js"
import type { TurnParkState } from "../../../infra/substrate/events/agent-loop-events.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { CapacityReset, ProviderRecovery } from "../../../infra/providers/llm/errors/provider-error-copy.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { SessionNotice, SessionNoticeOperation } from "../../../infra/substrate/events/session-notice.js"
import { sleepUntil } from "../../../infra/timing/wall-clock-sleep.js"
import { capacityWaitNotice, type CapacityWaitAuthority, type CapacityWaitWithdrawal } from "../../session/control/capacity-wait.js"
import type { TurnInterruption } from "../../session/conversation/turn-end-record.js"
import type { DeliveryOutcome } from "../../session/message-disposition.js"
import { CONTINUATION_MESSAGES } from "../../session/conversation/turn-end-record.js"
import type { AgentFailureReason, AgentRunResult } from "../types.js"

/** How many fresh attempts in a row with no served request a run makes
 *  before its failure stands. */
const UNATTENDED_ATTEMPT_LIMIT = 6

/** The pause before the first fresh attempt. Each later pause doubles it. */
const FIRST_PAUSE_MS = 5_000

/** The longest that a wait for the model's access audit lasts before the
 *  run asks the providers again. */
const WAIT_LIMIT_MS = 6 * 60 * 60 * 1000

const log = Log.create({ service: "unattended-recovery" })

interface UnattendedRecoveryDeps {
  readonly sessionId: string
  /** The notice scope and diagnostic id: the attempt id, the child run id, or
   *  the headless conversation id. */
  readonly runId: string
  readonly caller: "workflow-agent" | "subagent" | "headless" | "chat"
  /** Set for every agent of an unattended Agent Client Protocol run, which
   *  the run's capability boundary marks (`CapabilityAccess.unattended`). */
  readonly unattendedRun?: boolean
  /** The agent's name, which the wait notice states. */
  readonly agentName: string
  readonly onNotice: (operation: SessionNoticeOperation) => void
  /** Resolves when the profile's model discovery, its access audit included,
   *  has settled; rejects when it fails or its signal aborts. Absent for a
   *  chat, whose recovery waits only for capacity. */
  readonly awaitAccessSettled?: (signal: AbortSignal) => Promise<void>
  /** Holds the caller's own liveness watchdog open for the length of a wait,
   *  and returns its release. */
  readonly holdAlive?: () => () => void
  /** The durable authority of the run's capacity waits. Absent where no
   *  executor serves the project: the wait then lives in memory only. */
  readonly capacity?: CapacityWaitAuthority
  readonly now?: () => number
  /** Resolves after `ms`, or at once when `signal` aborts. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

type NextRun = { readonly requestContext?: string }

interface UnattendedRecovery {
  /** The `recover` hook of the run's turns: the request context of the next
   *  run, or null when the failure stands. `servedRequests` is the progress of
   *  the run that failed, and `signal` the run's effective cancellation, which
   *  ends every wait. */
  recover(failure: AgentFailureReason, servedRequests: number, signal: AbortSignal): Promise<NextRun | null>
  /** Ends the wait that runs now, for an interrupt by `by`. False when no
   *  wait runs. */
  cutWait(by: TurnInterruption): boolean
  /** Ends the capacity wait that runs now for a person's message, and the
   *  run continues at once with it. False when no capacity wait runs. */
  continueNow(): boolean
  /** Ends the pause or the capacity wait that runs now, for a person's
   *  interrupt whose message the next run reads. A wait for the model's
   *  access goes on, because no run can start before it ends. */
  endPause(): void
  /** Whether a wait for model capacity or a recheck runs now. */
  waiting(): boolean
  /** The interrupt that ended the last wait, once, for its turn owner to record. */
  takeCutInterrupt(): TurnInterruption | undefined
  /** The run's turns ended with `result`: the capacity wait that the run
   *  continued from, in this process or an earlier one, is withdrawn. */
  settle(result: Pick<AgentRunResult, "terminal">): Promise<void>
  /** A chat's turn parked as `park`: a chat's runner outlives its turns, so
   *  its park, not the run's end, ends the turn that continued from a
   *  capacity wait, and that wait is withdrawn. */
  parked(park: TurnParkState): Promise<void>
}

/** How a wait ended: at its time or end event, at the interrupt of
 *  `cutWait`, at the run's cancellation, at a rejected end event, at a
 *  person's message (`continueNow`), or at a recheck of the
 *  executor's capacity ledger. */
type WaitEnd = "ended" | "cut" | "exit" | "aborted" | "rejected" | "message" | "recheck"

/** What one wait does besides waiting for its time. */
interface WaitPlan {
  /** States the wait while it runs. */
  readonly notice?: (nextAttemptAt: number, delayMs: number) => SessionNotice
  /** An event that ends the wait before its time. */
  readonly until?: (signal: AbortSignal) => Promise<void>
  /** Reads the wall clock, so a machine that slept through the time
   *  continues when it wakes; a pause runs one timer. */
  readonly wallClock?: boolean
  /** The capacity that a capacity wait waits for, which its records name. */
  readonly reset?: CapacityReset
}

/** A continuing run keeps the row armed. An exit of the runtime leaves it to the next start. */
function withdrawalOf(end: WaitEnd): CapacityWaitWithdrawal | undefined {
  switch (end) {
    case "ended":
    case "exit":
    case "rejected":
    case "recheck": return undefined
    case "message": return "message"
    case "cut": return "interrupted"
    case "aborted": return "withdrawn"
  }
}

/** The capacity that a failed run waits for: the time that the walk stated
 *  when it found no candidate that serves now, unless the routes that can
 *  serve now failed by a request fault. Undefined for every other failure,
 *  which no wait for capacity can clear. */
export function heldCapacity(failure: AgentFailureReason): Extract<ProviderRecovery, { kind: "at" }> | undefined {
  return failure.kind === "api_error" && failure.recovery.kind === "at" && failure.requestFault === undefined ? failure.recovery : undefined
}

/** The reset that an unattended run waits for: a spent usage limit fails at
 *  once unless part of the hold clears by itself, and every other hold waits
 *  for its stated time (PI-AGENT-128). */
export function unattendedReset(recovery: Extract<ProviderRecovery, { kind: "at" }>): CapacityReset | undefined {
  return recovery.hold.kind === "usage_limit" ? recovery.selfClearing : recovery
}

export function createUnattendedRecovery(deps: UnattendedRecoveryDeps): UnattendedRecovery {
  const now = deps.now ?? Date.now
  // The person's own session, whose notices name no agent.
  const own = deps.caller === "chat" || deps.caller === "headless"
  // The wait ends early when its signal aborts, which is the expected end of
  // a cut wait, so that rejection is the wait's end and not a failure.
  const sleep = deps.sleep ?? ((ms: number, signal: AbortSignal) => abortableSleep(ms, signal).catch(() => undefined))
  // Live notice state only: each run has a scope of its own, which only the
  // end of its wait resolves, because one session holds the notices of many
  // agents and each healthy request resolves the whole provider scope.
  const scope = `unattended:wait:${deps.runId}`
  let streak = 0
  let served = 0
  interface Wait { readonly controller: AbortController; cutBy: TurnInterruption | undefined; message: boolean; recheck: boolean; readonly needsAccess: boolean }
  let waiting: Wait | null = null
  let capacityWaiting = false
  let cutInterrupt: TurnInterruption | undefined
  // The arms whose answer from the account is outstanding. The ledger
  // applies a withdrawal after the arm before it, so while one is
  // outstanding a withdrawal is issued in order and not awaited: the run
  // never waits for the account's answer.
  let armsOutstanding = 0
  const awaitWithdrawal = async (withdrawn: Promise<void> | undefined): Promise<void> => {
    if (armsOutstanding === 0) await withdrawn
  }

  // One INFO record per decision, with ids, kinds, and counts only. A
  // decision on capacity that returns at a known time adds what holds it,
  // and the reset when a provider stated it.
  const record = (decision: "wait" | "interrupted" | "recheck" | "restart" | "fail", failure: AgentFailureReason, delayMs?: number, reset?: CapacityReset): void => {
    const stated = reset?.hold.kind === "rate_limit" || (reset?.hold.kind === "usage_limit" && reset.hold.stated)
    DebugLog.record({
      type: "agent.unattended.recovery",
      sessionId: deps.sessionId,
      payload: {
        caller: deps.caller, runId: deps.runId, decision, failure: failure.kind, streak,
        ...(delayMs === undefined ? {} : { delayMs }),
        ...(reset === undefined ? {} : { hold: reset.hold.kind, ...(stated ? { resetsAtMs: reset.atMs } : {}) }),
        served,
      },
    })
  }

  /** Waits from `startedAt` until `atMs`, or until the plan's `until`
   *  settles first. The caller reads the clock once for both, so a pause
   *  lasts exactly its span. */
  async function wait(failure: AgentFailureReason, signal: AbortSignal, startedAt: number, atMs: number, plan: WaitPlan = {}): Promise<WaitEnd> {
    const { notice, until, wallClock = false, reset } = plan
    const nextAttemptAt = Math.max(startedAt, atMs)
    const delayMs = nextAttemptAt - startedAt
    const current: Wait = { controller: new AbortController(), cutBy: undefined, message: false, recheck: false, needsAccess: until !== undefined }
    const waitSignal = mergeAbortSignals(current.controller.signal, signal)
    waiting = current
    const release = deps.holdAlive?.()
    const shown = notice?.(nextAttemptAt, delayMs)
    if (shown) deps.onNotice({ type: "upsert", notice: shown })
    let end: WaitEnd = "ended"
    try {
      const elapsed = wallClock ? sleepUntil(nextAttemptAt, waitSignal, { now, sleep }) : sleep(delayMs, waitSignal)
      if (until) {
        const settled = until(waitSignal).then((): WaitEnd => "ended", (): WaitEnd => "rejected")
        end = await Promise.race([elapsed.then((): WaitEnd => "ended"), settled])
      } else await elapsed
    } finally {
      waiting = null
      // Ends whichever of the time and the end event is still pending.
      current.controller.abort()
      if (shown) deps.onNotice({ type: "resolve", id: shown.id })
      release?.()
    }
    // A cut decides before the run's cancellation: a chat's interrupt cuts
    // the wait and then cancels the turn, and the turn end names the cut.
    if (current.cutBy !== undefined) {
      cutInterrupt = current.cutBy
      record("interrupted", failure, undefined, reset)
      return current.cutBy === "exit" ? "exit" : "cut"
    }
    if (signal.aborted) return "aborted"
    if (current.message) return "message"
    if (current.recheck) {
      record("recheck", failure, undefined, reset)
      return "recheck"
    }
    return end
  }

  /** Ends the capacity wait that runs now for `cause`. False when none runs. */
  function endCapacityWait(cause: "message" | "recheck"): boolean {
    return capacityWaiting && endWait(cause)
  }

  function endWait(cause: "message" | "recheck"): boolean {
    if (waiting === null || waiting.controller.signal.aborted) return false
    waiting[cause] = true
    waiting.controller.abort()
    return true
  }

  /** Pauses and runs again, until the streak passes its limit: the run then
   *  waits for capacity until `capacityAt` when a spent route exists, or
   *  fails without one. */
  async function freshAttempt(failure: AgentFailureReason, signal: AbortSignal, capacityAt?: Extract<ProviderRecovery, { kind: "at" }>): Promise<NextRun | null> {
    streak += 1
    if (streak > UNATTENDED_ATTEMPT_LIMIT) {
      if (capacityAt !== undefined) return await capacityWait(failure, capacityAt, signal)
      record("fail", failure)
      return null
    }
    const delayMs = FIRST_PAUSE_MS * 2 ** (streak - 1)
    record("restart", failure, delayMs)
    const count = streak
    const startedAt = now()
    await wait(failure, signal, startedAt, startedAt + delayMs, {
      notice: (nextAttemptAt, waitMs) => ({
        id: scope,
        scope,
        presentation: "provider.reconnect_progress",
        severity: "warning",
        title: "Recovering from a provider fault",
        message: `The model request failed. ${own ? "This session" : deps.agentName} tries again by itself.`,
        retry: { count, delayMs: waitMs, nextAttemptAt },
        startedAt: now(),
        updatedAt: now(),
      }),
    })
    const stalled = failure.kind === "stream_stalled" || (failure.kind === "api_error" && failure.requestFault === "stall")
    return stalled ? { requestContext: CONTINUATION_MESSAGES.stream_stalled } : {}
  }

  /** Waits for the capacity the walk stated while its durable authority is
   *  armed, so the wait reaches its time also while the account's answer to
   *  the arm is outstanding. A row that cannot be written leaves the wait in
   *  memory: continuing wins over a refused write. An agent of an unattended
   *  run waits only for a hold that clears by itself, and lets the failure
   *  stand when every candidate's limit is spent. */
  async function capacityWait(failure: AgentFailureReason, recovery: Extract<ProviderRecovery, { kind: "at" }>, signal: AbortSignal): Promise<NextRun | null> {
    const reset = deps.unattendedRun === true ? unattendedReset(recovery) : recovery
    if (reset === undefined) {
      record("fail", failure, undefined, recovery)
      return null
    }
    const { atMs } = reset
    record("wait", failure, Math.max(0, atMs - now()), reset)
    let end: WaitEnd = "aborted"
    const unserved = failure.kind === "api_error" ? failure.unserved : undefined
    if (deps.capacity) {
      armsOutstanding += 1
      void deps.capacity.arm(atMs, unserved).catch((error: unknown) => {
        log.warn("a capacity wait could not be armed; it waits in memory only", { sessionId: deps.sessionId, runId: deps.runId, error: errorMessage(error) })
      }).finally(() => { armsOutstanding -= 1 })
    }
    capacityWaiting = true
    // A sign-in, a key, an account, or a model setting change rechecks the
    // executor's ledger, which ends this wait as its time would once the
    // model can serve or the setting changed.
    const unregister = deps.capacity?.whileWaiting({ ...unserved, recheck: () => { endCapacityWait("recheck") } })
    try {
      end = await wait(failure, signal, now(), atMs, {
        notice: (nextAttemptAt) => capacityWaitNotice({
          sessionId: deps.sessionId, agentName: deps.agentName, own, atMs: nextAttemptAt, now: now(),
          ...(unserved === undefined ? {} : { unserved }),
        }),
        wallClock: true,
        reset,
      })
    } finally {
      unregister?.()
      capacityWaiting = false
      const withdrawal = withdrawalOf(end)
      if (withdrawal !== undefined) await awaitWithdrawal(deps.capacity?.withdraw(withdrawal))
    }
    return end === "cut" || end === "exit" ? null : {}
  }

  async function accessWait(failure: AgentFailureReason, awaitAccessSettled: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<NextRun | null> {
    record("wait", failure)
    const startedAt = now()
    const end = await wait(failure, signal, startedAt, startedAt + WAIT_LIMIT_MS, { until: awaitAccessSettled })
    if (end === "aborted" || end === "cut" || end === "exit") return null
    return await freshAttempt(failure, signal)
  }

  return {
    async recover(failure, servedRequests, signal) {
      served = servedRequests
      if (servedRequests > 0) streak = 0
      if (deps.caller === "chat") return failure.kind === "api_error" && failure.recovery.kind === "at" ? await capacityWait(failure, failure.recovery, signal) : null
      const capacity = heldCapacity(failure)
      if (capacity !== undefined) return await capacityWait(failure, capacity, signal)
      switch (failure.kind) {
        case "api_error":
          switch (failure.recovery.kind) {
            // The routes that can serve now failed by a request fault, so
            // the attempt counts (PI-AGENT-118).
            case "at": return await freshAttempt(failure, signal, failure.heldRoutes ? failure.recovery : undefined)
            case "retry": return await freshAttempt(failure, signal)
            case "none": break
          }
          break
        case "stream_stalled":
        case "transient_disconnect":
        case "api_overloaded":
          return await freshAttempt(failure, signal)
        case "model_unavailable":
          if (failure.missing === "access" && deps.awaitAccessSettled) return await accessWait(failure, deps.awaitAccessSettled, signal)
          break
      }
      record("fail", failure)
      return null
    },
    cutWait(by) {
      if (waiting === null || waiting.controller.signal.aborted) return false
      waiting.cutBy = by
      waiting.controller.abort()
      return true
    },
    continueNow: () => endCapacityWait("message"),
    endPause() { if (waiting?.needsAccess === false) endWait("message") },
    waiting: () => waiting !== null,
    takeCutInterrupt() {
      const by = cutInterrupt
      cutInterrupt = undefined
      return by
    },
    async settle(result) {
      await awaitWithdrawal(deps.capacity?.settle(result.terminal.kind === "aborted" ? "withdrawn" : "continued"))
    },
    async parked(park) {
      await awaitWithdrawal(deps.capacity?.settle(park === "interrupted" ? "interrupted" : "continued"))
    },
  }
}

/** `deliver` that also ends the recovery's capacity wait when it accepts a
 *  person's message, so the turn starts at once with it (PI-MODEL-063). A
 *  message of another session leaves the wait as it is. */
export function endingCapacityWaitOnPersonMessage<M extends { readonly producer?: { readonly kind: string } }, D>(
  recovery: Pick<UnattendedRecovery, "continueNow">,
  deliver: (message: M, decide: D) => Promise<DeliveryOutcome>,
): (message: M, decide: D) => Promise<DeliveryOutcome> {
  return async (message, decide) => {
    const outcome = await deliver(message, decide)
    return outcome.status !== "refused" && message.producer?.kind !== "session" && recovery.continueNow() ? { status: "delivered", startsTurn: true } : outcome
  }
}
