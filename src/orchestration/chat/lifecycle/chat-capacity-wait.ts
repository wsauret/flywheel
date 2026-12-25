import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { TurnParkState } from "../../../infra/substrate/events/agent-loop-events.js"
import type { SessionNoticeOperation } from "../../../infra/substrate/events/session-notice.js"
import { createUnattendedRecovery } from "../../agent-runtime/runner/unattended-recovery.js"
import { AllCandidatesExhaustedError } from "../../agent-runtime/llm/errors.js"
import { capacityWaitAuthority } from "../../session/control/capacity-wait.js"
import { readCapacityWait, type CapacityWait } from "../../session/control/capacity-wait-cell.js"

/** A chat's capacity wait (PI-MODEL-039): a turn whose every route is spent
 *  until a stated time waits for it and continues on its own, with its
 *  durable row armed in `eventStore`'s ledger. The chat of an `unattended`
 *  run lets a spent usage limit stand as its failure and waits only for a
 *  rate limit or an outage recheck (PI-AGENT-128). Every other failure stands, as it did:
 *  the person decides whether to send again. `resilience` is the pair of
 *  hooks the turn's runs take. */
export function createChatCapacityWait(input: {
  readonly sessionId: string
  readonly conversationId: string
  readonly unattended: boolean
  readonly eventStore: AsyncEventStateReadSurface
  readonly onNotice: (operation: SessionNoticeOperation) => void
}) {
  const recovery = createUnattendedRecovery({
    sessionId: input.sessionId,
    runId: input.conversationId,
    caller: "chat",
    unattendedRun: input.unattended,
    agentName: "Chat",
    onNotice: input.onNotice,
    capacity: capacityWaitAuthority(input.eventStore, input.sessionId),
  })
  let resumed: CapacityWait | undefined
  return {
    ...recovery,
    resilience: { recover: recovery.recover, settle: recovery.settle },
    /** Resumes, through `start`, a turn whose row owes a wait at a time
     *  ahead, and answers whether it started. A time that has passed is the
     *  executor's continuation's to continue. */
    async resumeWaitAhead(start: () => boolean): Promise<boolean> {
      const owed = await readCapacityWait(input.eventStore, input.sessionId)
      if (owed === undefined || owed.continuesAt <= Date.now()) return false
      resumed = owed
      if (start()) return true
      resumed = undefined
      return false
    },
    /** Refuses the first request of a turn that resumed a wait for a rate
     *  limit or an outage, with the recorded time, so the turn waits again
     *  as it waited before the exit. Nothing shared refuses that request:
     *  such trouble only orders routes (PI-MODEL-111). A spent limit is left
     *  to the request's walk, which reads whether it still stands. */
    refuseResumedWait(): void {
      const wait = resumed
      resumed = undefined
      const { unserved, continuesAt: atMs } = wait ?? {}
      if (atMs === undefined || atMs <= Date.now() || (unserved?.reason !== "rate_limited" && unserved?.reason !== "unavailable")) return
      throw new AllCandidatesExhaustedError({
        message: `The model "${unserved.model}" cannot serve before ${new Date(atMs).toISOString()}.`,
        recovery: { kind: "at", atMs, hold: { kind: unserved.reason === "rate_limited" ? "rate_limit" : "recheck" } },
        unserved,
      })
    },
    /** A person's message ends the wait, also one that the resumed turn has
     *  not reached yet. */
    continueNow(): boolean {
      resumed = undefined
      return recovery.continueNow()
    },
    parked(park: TurnParkState): Promise<void> {
      resumed = undefined
      return recovery.parked(park)
    },
  }
}
