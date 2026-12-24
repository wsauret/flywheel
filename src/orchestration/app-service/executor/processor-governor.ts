import { availableParallelism } from "node:os"
import { containerProcessor, type ContainerProcessor, type ProcessorReading } from "../../../infra/process/container/container-processor.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import type { ContainerRef } from "../../../infra/process/container/process-container.js"
import { admit, type AdmissionDecision, type ProcessorClaim } from "../../../infra/process/processor-admission.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import type { ProjectExecutorCommand, ProjectExecutorEvent } from "./project-executor-protocol.js"

/** One executor generation's complete set of shell containers. */
type ProcessorClaims = Extract<ProjectExecutorEvent, { kind: "processor_claims" }>["claims"]
/** One executor generation's complete set of held containers. */
type ProcessorHolds = Extract<ProjectExecutorCommand, { kind: "processor_holds" }>["held"]

/** Short enough that a burst of new heavy work is held within about a second. */
const TICK_MS = 1_000
/** Ready threads are read at one instant and processor time over one tick,
 *  so a container's load is smoothed over the last few readings: a reading
 *  counts for this share, the earlier load for the rest. */
const LOAD_WEIGHT = 0.5
/** A hold that keeps failing on one container records once in this window. */
const HOLD_FAILURE_WINDOW_MS = 60_000

// Captured at module load, as the other samplers do, so a test that replaces
// the global timers or clock cannot drive the production governor.
const scheduleInterval = setInterval
const cancelInterval = clearInterval
const monotonicNow = performance.now.bind(performance)

/** The clock of the governor: a time in milliseconds that only moves
 *  forward, and a repeating timer that returns the function that cancels
 *  it. */
export interface ProcessorGovernorClock {
  readonly now: () => number
  readonly every: (run: () => void, ms: number) => () => void
}

/** What one executor generation holds in the governor. */
interface ProcessorAdmissionMember {
  /** The generation's complete current claim set. A container that left
   *  the set is continued if it was held and no other generation claims it. */
  claim(claims: ProcessorClaims): void
  /** Sends the generation the complete held set it was last sent, as its
   *  lifecycle channel asks after a reattach. */
  resend(): void
  /** The generation ended: every container it claimed is continued and
   *  forgotten, and later claims are ignored. */
  leave(): void
}

/** The account's processor admission as an executor generation sees it. */
export interface ProcessorAdmission {
  /** `send` receives the generation's complete held set each time it
   *  changes. */
  join(executor: { readonly projectId: string; readonly generation: number; readonly send: (held: ProcessorHolds) => void }): ProcessorAdmissionMember
}

export interface ProcessorGovernor extends ProcessorAdmission {
  /** Stops the timer and continues every held container. */
  dispose(): void
}

interface Member {
  readonly projectId: string
  readonly generation: number
  readonly send: (held: ProcessorHolds) => void
  claims: ReadonlyMap<string, ProcessorClaims[number]>
  sent: ProcessorHolds
  left: boolean
}

/** The smoothed load of one container: its demand in runnable threads, and
 *  the processor time it really used in cores. */
type Load = Pick<ProcessorClaim, "cores" | "used">

interface Measure {
  /** The container's processor time at its last reading, and when that
   *  reading was taken. */
  readonly seconds: number
  readonly at: number
  /** Absent until one full interval between two readings has passed since
   *  the container was first read, or since its last release. Until then the
   *  container counts nothing, so a short `rg` caught at one tick is never
   *  held, and neither is a command before it has used processor time. */
  readonly load: Load | undefined
}

interface Hold {
  readonly ref: ContainerRef
  readonly order: number
}

type ReleaseReason = "budget" | "claim_ended" | "executor_closed" | "service_stopped"

/** The account's one processor admission (ARCH-TOOLS-051, ARCH-RUNTIME-046).
 *
 *  It serves every project and every executor generation of the account, and
 *  it stops and continues containers itself, so a container that one
 *  generation registered is never left stopped by that generation's end. The
 *  timer runs only while some generation claims a container. */
export function createProcessorGovernor(options: {
  readonly processor?: ContainerProcessor
  readonly clock?: ProcessorGovernorClock
  readonly budget?: number
} = {}): ProcessorGovernor {
  const processor = options.processor ?? containerProcessor()
  const clock = options.clock ?? systemClock
  const budget = options.budget ?? availableParallelism()
  const members = new Set<Member>()
  const measures = new Map<string, Measure>()
  const held = new Map<string, Hold>()
  /** The containers that the last decision classed as heavy. A heavy
   *  container stays heavy until it uses clearly less than what made it
   *  heavy, so each decision needs the class from the decision before it. */
  let heavy: ReadonlySet<string> = new Set()
  let cancelTick: (() => void) | undefined

  const failures = coalesceRepeats<{ readonly member: Member; readonly cores: number }>({
    windowMs: HOLD_FAILURE_WINDOW_MS,
    first: (token, { member, cores }) => {
      DebugLog.record({ type: "runtime.processor_admission.hold_failed", payload: { projectId: member.projectId, generation: member.generation, token, cores: rounded(cores), budget } })
    },
    repeated: (token, repeats) => {
      DebugLog.record({ type: "runtime.processor_admission.hold_failed", payload: { token, repeats: repeats.count, windowMs: repeats.windowMs, budget } })
    },
  })

  /** Every live claim by token. During a handover the old and the new
   *  generation can both claim one container, and either one serves. */
  const claimed = (): Map<string, { readonly claim: ProcessorClaims[number]; readonly member: Member }> => {
    const all = new Map<string, { readonly claim: ProcessorClaims[number]; readonly member: Member }>()
    for (const member of members) for (const claim of member.claims.values()) if (!all.has(claim.token)) all.set(claim.token, { claim, member })
    return all
  }

  /** `load` is what the decision rested on, which for a release is the load
   *  from before the hold. A decision of a tick adds the demand that filled
   *  the budget. */
  const record = (
    type: "runtime.processor_admission.held" | "runtime.processor_admission.released",
    member: Pick<Member, "projectId" | "generation"> | undefined,
    token: string,
    load: Load | undefined,
    fields: { readonly reason?: ReleaseReason } & Partial<Omit<AdmissionDecision, "heavy" | "held">>,
  ): void => {
    DebugLog.record({
      type,
      payload: {
        ...(member === undefined ? {} : { projectId: member.projectId, generation: member.generation }),
        token, cores: rounded(load?.cores ?? 0), used: rounded(load?.used ?? 0), budget, waiting: held.size, ...fields,
      },
    })
  }

  /** Continues a held container whose last claim is gone and drops what the
   *  governor knew of it. */
  const forget = (token: string, member: Member, reason: ReleaseReason): void => {
    for (const other of members) if (other.claims.has(token)) return
    failures.end(token)
    const hold = held.get(token)
    if (hold !== undefined) {
      processor.release(hold.ref)
      held.delete(token)
      record("runtime.processor_admission.released", member, token, measures.get(token)?.load, { reason })
    }
    measures.delete(token)
  }

  /** Sends each generation whose held set changed its complete new set. A
   *  release changes `ahead` for every newer held container, of every
   *  project. */
  const publish = (): void => {
    const queue = [...held].sort(([, a], [, b]) => a.order - b.order)
    const ahead = new Map(queue.map(([token], index) => [token, index]))
    for (const member of members) {
      const next: ProcessorHolds = [...member.claims.keys()].flatMap((token) => {
        const position = ahead.get(token)
        return position === undefined ? [] : [{ token, ahead: position }]
      }).sort((a, b) => a.ahead - b.ahead)
      if (sameHolds(member.sent, next)) continue
      member.sent = next
      member.send(next)
    }
  }

  const stopTicking = (): void => {
    cancelTick?.()
    cancelTick = undefined
  }

  const tick = (): void => {
    const claims = claimed()
    if (claims.size === 0) {
      stopTicking()
      return
    }
    const now = clock.now()
    const readings = processor.measure([...claims.values()].map(({ claim }) => ({ token: claim.token, pid: claim.pid })))
    for (const [token, reading] of readings) {
      const last = measures.get(token)
      // A held container runs nothing, so it keeps the load it had before
      // its hold: that is what it would ask for again once released.
      measures.set(token, last === undefined || held.has(token) ? { seconds: reading.seconds, at: now, load: last?.load } : measured(last, reading, now))
    }
    const asked = new Map<string, ProcessorClaim>()
    for (const { claim } of claims.values()) {
      const load = measures.get(claim.token)?.load
      asked.set(claim.token, { id: claim.token, order: claim.order, exempt: claim.exempt, heavy: heavy.has(claim.token), cores: load?.cores ?? 0, used: load?.used ?? 0 })
    }
    const decision = admit([...asked.values()], budget)
    heavy = decision.heavy
    const holds: string[] = []
    const releases: string[] = []
    for (const token of decision.held) {
      const entry = claims.get(token)
      if (entry === undefined || held.has(token)) continue
      const ref = { token, pid: entry.claim.pid }
      if (processor.hold(ref)) {
        held.set(token, { ref, order: entry.claim.order })
        holds.push(token)
      } else {
        failures.observe(token, { member: entry.member, cores: asked.get(token)?.cores ?? 0 })
      }
    }
    for (const [token, hold] of held) {
      if (decision.held.has(token)) continue
      processor.release(hold.ref)
      held.delete(token)
      failures.end(token)
      // What a container asked for before its hold does not prove what it
      // asks for now, so its load is measured again from this instant on,
      // also when the kernel did not answer for it at this tick.
      const measure = measures.get(token)
      if (measure !== undefined) measures.set(token, { ...measure, at: now, load: undefined })
      releases.push(token)
    }
    // Recorded once every decision of the tick is made, so each record
    // states how many containers wait after it.
    const filled = { admitted: decision.admitted, admittedCores: rounded(decision.admittedCores), exempt: decision.exempt, exemptCores: rounded(decision.exemptCores) }
    for (const token of holds) record("runtime.processor_admission.held", claims.get(token)?.member, token, asked.get(token), filled)
    for (const token of releases) record("runtime.processor_admission.released", claims.get(token)?.member, token, asked.get(token), { ...filled, reason: "budget" })
    if (holds.length + releases.length > 0) publish()
  }

  return {
    join(executor) {
      const member: Member = { projectId: executor.projectId, generation: executor.generation, send: executor.send, claims: new Map(), sent: [], left: false }
      members.add(member)
      return {
        claim(claims) {
          if (member.left) return
          const previous = member.claims
          const known = claimed()
          member.claims = new Map(claims.map((claim) => [claim.token, claim]))
          // A governor that ended without releasing, such as a service that
          // crashed, can have left a container stopped that an executor now
          // claims again. Continuing a running container does nothing, so
          // every container new to this governor is continued once.
          for (const claim of claims) if (!known.has(claim.token)) processor.release({ token: claim.token, pid: claim.pid })
          for (const token of previous.keys()) if (!member.claims.has(token)) forget(token, member, "claim_ended")
          if (member.claims.size > 0 && cancelTick === undefined) cancelTick = clock.every(tick, TICK_MS)
          publish()
        },
        resend: () => { member.send(member.sent) },
        leave() {
          if (member.left) return
          member.left = true
          members.delete(member)
          const claims = member.claims
          member.claims = new Map()
          for (const token of claims.keys()) forget(token, member, "executor_closed")
          publish()
          if (claimed().size === 0) stopTicking()
        },
      }
    },
    dispose() {
      stopTicking()
      for (const [token, hold] of held) {
        processor.release(hold.ref)
        held.delete(token)
        record("runtime.processor_admission.released", undefined, token, measures.get(token)?.load, { reason: "service_stopped" })
      }
      failures.end()
      measures.clear()
      for (const member of members) member.left = true
      members.clear()
    },
  }
}

const systemClock: ProcessorGovernorClock = {
  now: monotonicNow,
  every(run, ms) {
    const timer = scheduleInterval(run, ms)
    // Admission never holds the account service open.
    timer.unref()
    return () => cancelInterval(timer)
  },
}

/** The measure of a running container after one more reading. Processor
 *  time is what the container used between the last reading and this one.
 *  The first interval seeds the load in full: a load that ramped up from
 *  zero would admit too much and then stop commands that already run. */
function measured(last: Measure, reading: ProcessorReading, now: number): Measure {
  const elapsed = now - last.at
  // Two readings at one instant span no interval to measure. The earlier
  // one stays, so the next reading measures the whole time since it.
  if (elapsed <= 0) return last
  // A member that ended and that no other member collected takes its
  // processor time with it, so the container's total can fall.
  const used = Math.max(0, reading.seconds - last.seconds) * 1_000 / elapsed
  const load = last.load === undefined
    ? { cores: reading.threads, used }
    : { cores: last.load.cores * (1 - LOAD_WEIGHT) + reading.threads * LOAD_WEIGHT, used: last.load.used * (1 - LOAD_WEIGHT) + used * LOAD_WEIGHT }
  return { seconds: reading.seconds, at: now, load }
}

function rounded(cores: number): number {
  return Math.round(cores * 100) / 100
}

function sameHolds(a: ProcessorHolds, b: ProcessorHolds): boolean {
  return a.length === b.length && a.every((hold, index) => hold.token === b[index]?.token && hold.ahead === b[index]?.ahead)
}
