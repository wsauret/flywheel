/** Ends the machines that no agent uses any more. It is the one owner of an end, whatever its cause (ARCH-RUNTIME-101). */

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { abortableSleep } from "../../../../../infra/timing/abort.js"
import { computeBackoffMs } from "../../../../../infra/timing/backoff.js"
import type { AwsClient } from "../../aws/aws-client.js"
import { isUnreachable } from "../../aws/aws-error.js"
import { terminateMachine } from "../../aws/machines.js"
import { runHeld, type MachineHold, type MachineHolds } from "./machine-holds.js"

const log = Log.create({ service: "cloud-agents" })

/** The wait before AWS is asked again to end a machine, which grows. The client repeats a short fault itself. */
const RETRY = { baseMs: 10_000, maxMs: 5 * 60_000, factor: 2 }

/** Why a machine ends. `settled`: its agent ended. `not-started`: it did not open. `replaced`: another machine continues
 *  its agent. `silent`: it runs and does not answer. `abandoned`: no runtime ended it when its agent did. */
type EndCause = "settled" | "not-started" | "replaced" | "silent" | "abandoned"

/** An end that AWS did not confirm yet. */
interface RunningEnd {
  /** Settles with AWS's confirmation. Rejects when the owner leaves first. */
  readonly done: Promise<void>
  /** Settles as `done` does, or rejects with a failure since the last `askAgain` that `givesUp` accepts. */
  confirmed(givesUp: (error: unknown) => boolean): Promise<void>
  /** Asks AWS at once instead of after the wait, because a person can have repaired the cause meanwhile. */
  askAgain(): void
}

export interface MachineEnds {
  /** Settles once the hold says durably that the machine must end, so a later runtime ends it when this one stops. The end
   *  itself goes on in the background until AWS confirms it. For an end that is under way already, it asks AWS again. */
  end(hold: MachineHold, cause: EndCause): Promise<void>
  /** Settles once AWS confirmed the end that is under way for a hold, however long AWS does not answer. Rejects with a
   *  failed attempt since the last `end` of the hold after which the caller `givesUp`, and when the owner's signal aborted.
   *  The machine can still run then, and its end stays under way. */
  confirmed(hold: MachineHold, givesUp: (error: unknown) => boolean): Promise<void>
  /** Settles when no end is under way, or when the owner's signal aborted. */
  settled(): Promise<void>
}

export function createMachineEnds({ awsOf, holds, signal, sleep = abortableSleep }: {
  /** The client for the account and region of a hold. */
  readonly awsOf: (hold: Pick<MachineHold, "imageArn">) => AwsClient
  readonly holds: Pick<MachineHolds, "ending" | "drop">
  /** Stops the repeated attempts, because the runtime leaves. The holds stay for the next one. */
  readonly signal: AbortSignal
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): MachineEnds {
  const running = new Map<string, RunningEnd>()

  const begin = (hold: MachineHold, cause: EndCause): RunningEnd => {
    const { sessionId } = hold
    const waiting = new Set<(error: unknown) => void>()
    /** The newest failed attempt since the last `askAgain`. */
    let failed: { readonly error: unknown } | undefined
    let wait = new AbortController()

    const finish = async (): Promise<void> => {
      for (let failures = 0; ; failures += 1) {
        try {
          const aws = awsOf(hold)
          // Nobody knows whether AWS took a request without an answer. The same request names its machine.
          const machine = hold.machineId ?? (await runHeld(aws, hold)).microvmId
          await terminateMachine(aws, machine)
          await holds.drop(hold)
          log.info("cloud machine ended", { sessionId, machine, cause, ...(failures > 0 ? { failures } : {}) })
          return
        } catch (error) {
          signal.throwIfAborted()
          if (failures === 0) log.warn("cloud machine could not be ended; it is tried again", { sessionId, cause, error: errorMessage(error) })
          failed = { error }
          for (const hear of waiting) hear(error)
          // A network that returns is no load on AWS, so an unanswered question waits the shortest time.
          await sleep(computeBackoffMs(isUnreachable(error) ? 0 : failures, RETRY), AbortSignal.any([signal, wait.signal])).catch(() => {})
          signal.throwIfAborted()
        }
      }
    }
    const done = finish()
    // Most ends have nobody who waits for them.
    done.catch(() => {})
    return {
      done,
      async confirmed(givesUp) {
        const { promise, reject } = Promise.withResolvers<never>()
        const hear = (error: unknown): void => { if (givesUp(error)) reject(error) }
        waiting.add(hear)
        if (failed) hear(failed.error)
        try { await Promise.race([done, promise]) } finally { waiting.delete(hear) }
      },
      askAgain() {
        failed = undefined
        wait.abort()
        wait = new AbortController()
      },
    }
  }

  return {
    async end(hold, cause) {
      const { clientToken } = hold
      const marked = hold.ending || running.has(clientToken) ? hold : await holds.ending(hold)
      const known = running.get(clientToken)
      if (known) {
        known.askAgain()
        return
      }
      const own = begin(marked, cause)
      running.set(clientToken, own)
      void own.done.catch(() => {}).then(() => { running.delete(clientToken) })
    },
    confirmed: async ({ clientToken }, givesUp) => { await running.get(clientToken)?.confirmed(givesUp) },
    settled: async () => { await Promise.allSettled([...running.values()].map(({ done }) => done)) },
  }
}
