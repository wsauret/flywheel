/** Brings one agent a machine that answers: the request, the wait until it opens, and one replacement
 *  (PI-CLOUD-018, ARCH-RUNTIME-101). */

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { abortableSleep, awaitWithAbortSignal, mergeAbortSignals } from "../../../../../infra/timing/abort.js"
import type { AwsClient } from "../../aws/aws-client.js"
import { AwsError } from "../../aws/aws-error.js"
import { getMachine, hasEnded, type RunningMachine } from "../../aws/machines.js"
import type { MachineEnds } from "./machine-ends.js"
import { runHeld, type MachineHold, type MachineHolds } from "./machine-holds.js"

const log = Log.create({ service: "cloud-agents" })

/** The first machine, and one replacement. */
const ATTEMPTS = 2
/** How often AWS is asked for a machine that did not open yet. A machine that AWS ends does so within some seconds. */
const LOOK_MS = 1_000
/** The longest that a machine can take from AWS's answer until it opens. The slowest of 60 that started together took
 *  5 s, so one that takes this long does not come. */
const OPEN_MS = 90_000
/** The longest that a replacement waits until AWS ended the machine before it. The owner of the ends can ask three times in
 *  it, because its waits and those of the client's own repeats take at most 80 s together. */
const END_MS = 90_000
/** The wait between two requests that AWS throttles, after the client's own shorter ones. */
const THROTTLED_MS = 15_000

/** No machine started for an agent. The message is for a person and holds the reason that AWS gave. */
export class MachineNotStarted extends Error {
  constructor(cause: unknown) { super(`No cloud machine could start: ${errorMessage(cause)}`, { cause }) }
}

/** Whether AWS refuses the identity of this computer, or a right that the setup gave it. Another machine would fail for the
 *  same cause, and a new setup repairs it (PI-CLOUD-017). */
export const refusesIdentity = (error: unknown): error is AwsError =>
  error instanceof AwsError && ["identity-refused", "identity-missing", "permission-missing"].includes(error.failure.kind)

/** Whether AWS answered that it did not take a request, so no machine came of it. */
const isRefused = (error: unknown): boolean => refusesIdentity(error) || (error instanceof AwsError && (error.failure.kind === "refused" || error.failure.kind === "quota-exceeded"))

export interface RequestedMachine<Opened> {
  readonly hold: MachineHold & { readonly machineId: string }
  readonly machine: RunningMachine
  readonly opened: Opened
}

export interface MachineRequestInput<Opened> {
  readonly aws: AwsClient
  readonly holds: Pick<MachineHolds, "write" | "name" | "drop">
  readonly ends: Pick<MachineEnds, "end" | "confirmed">
  readonly sessionId: string
  readonly image: { readonly arn: string; readonly version: string }
  /** The request that an earlier runtime left for this image, which the first attempt repeats. */
  readonly held?: MachineHold | undefined
  /** Connects to the machine and settles once its tool host answers. It lets go of the machine when `signal` aborts. */
  readonly open: (machine: RunningMachine, signal: AbortSignal) => Promise<Opened>
  /** Brings what the agent needs to a machine that opened. A failure counts as a machine that did not start. It has no
   *  bound here, because the project's setup script can run. */
  readonly prepare?: (requested: RequestedMachine<Opened>) => Promise<void>
  readonly signal?: AbortSignal
  /** Hears that AWS throttles the request, and with false that it goes on. */
  readonly onThrottled?: (waits: boolean) => void
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Requests the replacement only after AWS ended the first machine. Rejects with `MachineNotStarted` after the replacement
 *  failed too or when that end takes too long, with AWS's refusal of the identity, also for that end, and promptly with the
 *  abort. Each machine that it asked for and does not answer is then on its way to its end. */
export async function requestMachine<Opened>(input: MachineRequestInput<Opened>): Promise<RequestedMachine<Opened>> {
  const { sessionId, holds, image, signal } = input
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted()
    const hold = attempt === 1 && input.held ? input.held : await holds.write({ sessionId, imageArn: image.arn, imageVersion: image.version })
    try {
      const requested = await startHeld(input, hold)
      try { await awaitWithAbortSignal(input.prepare?.(requested) ?? Promise.resolve(), signal) } catch (error) {
        await input.ends.end(requested.hold, "not-started")
        throw error
      }
      return requested
    } catch (error) {
      signal?.throwIfAborted()
      if (refusesIdentity(error)) throw error
      const reason = errorMessage(error)
      log.warn("cloud machine did not start", { sessionId, attempt, reason })
      if (attempt === ATTEMPTS || !await endsInTime(input, hold)) throw new MachineNotStarted(error)
    }
  }
}

/** Waits until AWS confirmed the end that is under way for an earlier machine of the agent, because no second one may run
 *  beside it (ARCH-RUNTIME-099). False when that takes too long: its end is asked for without a limit, and the agent must
 *  not wait so long for the reason of its failure. Rejects with AWS's refusal of the identity and with the abort. */
export async function endsInTime({ ends, sessionId, signal, sleep = abortableSleep }: Pick<MachineRequestInput<unknown>, "ends" | "sessionId" | "signal" | "sleep">, hold: MachineHold): Promise<boolean> {
  const stop = new AbortController()
  try {
    const ended = await Promise.race([ends.confirmed(hold, refusesIdentity).then(() => true), sleep(END_MS, mergeAbortSignals(signal, stop.signal)).then(() => false)])
    if (!ended) log.warn("an agent gets no other cloud machine, because aws did not confirm the end of the one before", { sessionId, waitedMs: END_MS })
    return ended
  } finally {
    stop.abort()
  }
}

/** Requests the machine of a hold, also of one from before a crash, and waits until it opens. */
export async function startHeld<Opened>(input: MachineRequestInput<Opened>, hold: MachineHold): Promise<RequestedMachine<Opened>> {
  const { aws, holds, ends, open, sleep = abortableSleep } = input
  const stop = new AbortController()
  const signal = mergeAbortSignals(input.signal, stop.signal)
  let current = hold
  try {
    const machine = await requestThrottled(input, hold, sleep, signal)
    const { microvmId } = machine
    const named = { ...await holds.name(hold, microvmId), machineId: microvmId }
    current = named
    const opened = await Promise.race([awaitWithAbortSignal(open(machine, signal), signal), endOf(aws, microvmId, sleep, signal), tooLate(sleep, signal)])
    return { hold: named, machine, opened }
  } catch (error) {
    if (current.machineId === undefined && isRefused(error)) await holds.drop(current)
    else await ends.end(current, "not-started")
    throw error
  } finally {
    stop.abort()
  }
}

type Sleep = NonNullable<MachineRequestInput<unknown>["sleep"]>

/** Throttling says that AWS is busy and not that a machine cannot start, so it waits as long as the agent does. */
async function requestThrottled({ aws, sessionId, onThrottled }: Pick<MachineRequestInput<unknown>, "aws" | "sessionId" | "onThrottled">, hold: MachineHold, sleep: Sleep, signal: AbortSignal): Promise<RunningMachine> {
  for (let waits = 0; ; waits += 1) {
    try {
      const machine = await awaitWithAbortSignal(runHeld(aws, hold), signal)
      if (waits > 0) {
        log.info("aws takes requests for cloud machines again", { sessionId, waits })
        onThrottled?.(false)
      }
      return machine
    } catch (error) {
      if (!(error instanceof AwsError) || error.failure.kind !== "throttled") throw error
      if (waits === 0) {
        log.info("aws throttles the request for a cloud machine, which waits", { sessionId })
        onThrottled?.(true)
      }
      await sleep(THROTTLED_MS, signal)
    }
  }
}

/** Rejects once AWS says that the machine ended, with its reason, or that it refuses the identity, without which no socket
 *  opens. Any other failed question says nothing about the machine. */
async function endOf(aws: AwsClient, machineId: string, sleep: Sleep, signal: AbortSignal): Promise<never> {
  for (;;) {
    await sleep(LOOK_MS, signal)
    let machine: RunningMachine | undefined
    try {
      machine = await getMachine(aws, machineId)
    } catch (error) {
      if (refusesIdentity(error)) throw error
      continue
    }
    if (machine === undefined || hasEnded(machine)) throw new Error(machine?.stateReason ?? "AWS ended the machine and gave no reason.")
  }
}

async function tooLate(sleep: Sleep, signal: AbortSignal): Promise<never> {
  await sleep(OPEN_MS, signal)
  throw new Error(`The machine did not answer within ${OPEN_MS / 1_000} seconds.`)
}
