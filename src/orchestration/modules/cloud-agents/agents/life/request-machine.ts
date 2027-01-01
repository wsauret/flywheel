/** Brings one agent a machine that answers: the request, the wait until it opens, and one replacement
 *  (PI-CLOUD-018, ARCH-RUNTIME-101). */

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { abortableSleep, awaitWithAbortSignal, mergeAbortSignals } from "../../../../../infra/timing/abort.js"
import type { AwsClient } from "../../aws/aws-client.js"
import { AwsError, isUnreachable } from "../../aws/aws-error.js"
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
/** How often AWS can answer without ending a machine before its replacement is given up. */
const END_ANSWERS = 3
/** The wait between two requests that AWS throttles or does not answer, after the client's own shorter ones. */
const BUSY_MS = 15_000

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
  /** Aborts when this runtime leaves the agent to the next one, which repeats the request, so its machine stays. */
  readonly leaving?: AbortSignal
  /** Hears that the agent waits because AWS is busy or does not answer, and with false that it goes on. */
  readonly onAwsWait?: (waits: boolean) => void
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
        if (!input.leaving?.aborted) await input.ends.end(requested.hold, "not-started")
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
 *  beside it (ARCH-RUNTIME-099). False once AWS answered too often without ending it. While AWS does not answer, nothing
 *  counts. Rejects with AWS's refusal of the identity and with the abort. */
export async function endsInTime({ ends, sessionId, signal, onAwsWait }: Pick<MachineRequestInput<unknown>, "ends" | "sessionId" | "signal" | "onAwsWait">, hold: MachineHold): Promise<boolean> {
  let answers = 0
  let waits = false
  const givesUp = (error: unknown): boolean => {
    if (!isUnreachable(error)) return refusesIdentity(error) || ++answers >= END_ANSWERS
    if (!waits) onAwsWait?.(true)
    waits = true
    return false
  }
  try {
    await awaitWithAbortSignal(ends.confirmed(hold, givesUp), signal)
    return true
  } catch (error) {
    signal?.throwIfAborted()
    if (refusesIdentity(error)) throw error
    log.warn("an agent gets no other cloud machine, because aws did not end the one before", { sessionId, answers, reason: errorMessage(error) })
    return false
  } finally {
    if (waits) onAwsWait?.(false)
  }
}

/** Requests the machine of a hold, also of one from before a crash, and waits until it opens. */
export async function startHeld<Opened>(input: MachineRequestInput<Opened>, hold: MachineHold): Promise<RequestedMachine<Opened>> {
  const { aws, holds, ends, open, sleep = abortableSleep } = input
  const stop = new AbortController()
  const signal = mergeAbortSignals(input.signal, stop.signal)
  let current = hold
  try {
    const machine = await requestWaiting(input, hold, sleep, signal)
    const { microvmId } = machine
    const named = { ...await holds.name(hold, microvmId), machineId: microvmId }
    current = named
    const opened = await Promise.race([awaitWithAbortSignal(open(machine, signal), signal), neverOpens(aws, microvmId, sleep, signal)])
    return { hold: named, machine, opened }
  } catch (error) {
    if (input.leaving?.aborted) throw error
    if (current.machineId === undefined && isRefused(error)) await holds.drop(current)
    else await ends.end(current, "not-started")
    throw error
  } finally {
    stop.abort()
  }
}

type Sleep = NonNullable<MachineRequestInput<unknown>["sleep"]>

/** Throttling and silence do not say that a machine cannot start, so the request waits as long as the agent does. */
async function requestWaiting({ aws, sessionId, onAwsWait }: Pick<MachineRequestInput<unknown>, "aws" | "sessionId" | "onAwsWait">, hold: MachineHold, sleep: Sleep, signal: AbortSignal): Promise<RunningMachine> {
  for (let waits = 0; ; waits += 1) {
    try {
      const machine = await awaitWithAbortSignal(runHeld(aws, hold), signal)
      if (waits > 0) {
        log.info("aws takes requests for cloud machines again", { sessionId, waits })
        onAwsWait?.(false)
      }
      return machine
    } catch (error) {
      if (!(error instanceof AwsError) || (error.failure.kind !== "throttled" && !isUnreachable(error))) throw error
      if (waits === 0) {
        log.info("the request for a cloud machine waits for aws", { sessionId, kind: error.failure.kind })
        onAwsWait?.(true)
      }
      await sleep(BUSY_MS, signal)
    }
  }
}

/** Rejects once AWS says that the machine ended, with its reason, or that it refuses the identity, without which no socket
 *  opens, and when the machine runs too long without opening. While AWS does not answer, no time counts. */
async function neverOpens(aws: AwsClient, machineId: string, sleep: Sleep, signal: AbortSignal): Promise<never> {
  for (let waited = 0; waited < OPEN_MS; waited += LOOK_MS) {
    await sleep(LOOK_MS, signal)
    let machine: RunningMachine | undefined
    try {
      machine = await getMachine(aws, machineId)
    } catch (error) {
      if (refusesIdentity(error)) throw error
      if (isUnreachable(error)) waited = 0
      continue
    }
    if (machine === undefined || hasEnded(machine)) throw new Error(machine?.stateReason ?? "AWS ended the machine and gave no reason.")
  }
  throw new Error(`The machine did not answer within ${OPEN_MS / 1_000} seconds.`)
}
