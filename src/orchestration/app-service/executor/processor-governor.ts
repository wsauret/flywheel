import { availableParallelism, totalmem } from "node:os"
import { measureCommandMemory } from "../../../infra/process/container/container-memory.js"
import { waitForStopHolds, type StopHold } from "../../../infra/process/container/stop-hold.js"
import type { MemoryStop } from "../../../infra/supervision/launch/owned-subprocess.js"
import { stopForMemory } from "../../../infra/supervision/launch/command-memory-stop.js"
import { containerProcessor, type ContainerProcessor, type ProcessorReading } from "../../../infra/process/container/container-processor.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import type { ContainerRef } from "../../../infra/process/container/process-container.js"
import { admit, HOLD_BOUND_MS, READING_MS, type AdmissionDecision, type ProcessorClaim } from "../../../infra/process/processor-admission.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import type { ProjectExecutorCommand, ProjectExecutorEvent } from "./project-executor-protocol.js"

/** One executor generation's complete set of shell containers. */
type ProcessorClaims = Extract<ProjectExecutorEvent, { kind: "processor_claims" }>["claims"]
/** One executor generation's complete set of containers that take turns. */
type ProcessorTurns = Extract<ProjectExecutorCommand, { kind: "processor_turns" }>["turns"]

/** Ready threads are read at one instant and processor time over one tick,
 *  so a container's load is smoothed over the last few readings: a reading
 *  counts for this share, the earlier load for the rest. */
const LOAD_WEIGHT = 0.5
/** An overload ends after this many readings in a row at which no container
 *  had to wait, which takes as long as the longest hold. Bursty commands near
 *  the budget exceed it every few seconds, and that is one overload: its
 *  records, and what a person reads of it, do not go off and on. */
const CALM_READINGS = HOLD_BOUND_MS / READING_MS
/** A hold that keeps failing on one container records once in this window. */
const HOLD_FAILURE_WINDOW_MS = 60_000

// Captured at module load, as the other samplers do, so a test that replaces
// the global timers or clock cannot drive the production governor.
const scheduleInterval = setInterval
const cancelInterval = clearInterval
const monotonicNow = performance.now.bind(performance)

/** The clock of the governor: a time in epoch milliseconds that only moves
 *  forward, and a repeating timer that returns the function that cancels
 *  it. */
export interface ProcessorGovernorClock {
  readonly now: () => number
  readonly every: (run: () => void, ms: number) => () => void
}

/** What one executor generation holds in the governor. */
interface ProcessorAdmissionMember {
  /** The generation's complete current claim set. A container that left
   *  the set is continued if it was held and no other generation claims it.
   *  Every report is answered with the generation's complete set of turns as
   *  it is now, so a generation that reports again after a reattach learns
   *  what it missed. */
  claim(claims: ProcessorClaims): void
  /** The generation ended: every container it claimed is continued and
   *  forgotten, and later claims are ignored. */
  leave(): void
}

/** The account's processor admission as an executor generation sees it. */
export interface ProcessorAdmission {
  /** `send` receives the generation's complete set of containers that take
   *  turns or were held, after each claim report and each time a container's
   *  turns change. A set that cannot be sent may be dropped: the next report
   *  of the generation is answered again. */
  join(executor: { readonly projectId: string; readonly generation: number; readonly send: (turns: ProcessorTurns) => void }): ProcessorAdmissionMember
}

export interface ProcessorGovernor extends ProcessorAdmission {
  /** Stops both timers and continues every held container. */
  dispose(): void
}

interface Member {
  readonly projectId: string
  readonly generation: number
  readonly send: (turns: ProcessorTurns) => void
  claims: ReadonlyMap<string, Claimed>
  /** Retain each final answer until the executor drops the token, including
   *  across a lost answer and reattach. Never admit an exited pid again. */
  settling: ReadonlyMap<string, MemoryStop | null>
  sent: ProcessorTurns
  left: boolean
}

/** One generation's claim. During a handover the old and the new generation
 *  can both claim one container, and both then name the same one here. */
interface Claimed {
  readonly claim: ProcessorClaims[number]
  readonly container: Container
  /** How long the container had been held when this generation claimed it,
   *  which no clock of this generation counts. */
  readonly heldBeforeMs: number
}

/** What the governor knows of one claimed container. */
interface Container {
  readonly ref: ContainerRef
  readonly stopHold?: StopHold
  stopping?: boolean
  memoryStop?: MemoryStop
  /** Its place in the queue: when it last gave way, else its launch time. */
  place: number
  /** Its position among those that gave way at that same time. */
  rank: number
  /** Its processor time at the last reading, and when that was taken. */
  last: { readonly seconds: number; readonly at: number } | undefined
  /** Its smoothed load: its demand in runnable threads, and the processor
   *  time it really used in cores. Absent until one full interval between two
   *  readings has passed since the container was first read. Until then the
   *  container counts nothing, so a short `rg` caught at one tick is never
   *  held, and neither is a command before it has used processor time. A
   *  hold leaves it as it is, and it counts from the continue on: uncounted,
   *  the container would let every other one run beside it. */
  load: Pick<ProcessorClaim, "cores" | "used"> | undefined
  /** Its ready threads at the last reading while it ran. */
  ready: number
  /** Whether the last decision classed it as heavy. A heavy container stays
   *  heavy until it uses clearly less than what made it heavy. */
  heavy: boolean
  /** Since when it is held, or nothing while it runs. */
  heldSince: number | undefined
  /** How long its holds that ended lasted, over every overload. */
  heldMs: number
  /** Its turns, from its first hold of an overload until that overload ends,
   *  it leaves the queue, or its last claim ends. */
  turns: Turns | undefined
}

/** What the holds of one container in one overload were. */
interface Turns {
  holds: number
  heldMs: number
  longestHoldMs: number
  /** The holds that only their bound ended, past the budget. */
  forced: number
}

type ReleaseReason = "overload_ended" | "light" | "exempt" | "claim_ended" | "executor_closed" | "service_stopped"
/** The demand that filled the budget at the decision of a tick. */
type Filled = Pick<AdmissionDecision, "admitted" | "admittedCores" | "exempt" | "exemptCores">

/** The account's one processor admission (ARCH-TOOLS-051, ARCH-RUNTIME-046).
 *
 *  It serves every project and every executor generation of the account, and
 *  it stops and continues containers itself, so a container that one
 *  generation registered is never left stopped by that generation's end. The
 *  timers run only while some generation claims a container. The same
 *  claims govern memory, including held and processor-exempt commands. */
export function createProcessorGovernor(options: {
  readonly processor?: ContainerProcessor
  readonly memory?: { readonly measure: typeof measureCommandMemory; readonly stop: typeof stopForMemory; readonly limitBytes: number }
  readonly clock?: ProcessorGovernorClock
  readonly budget?: number
} = {}): ProcessorGovernor {
  const processor = options.processor ?? containerProcessor()
  const memory = options.memory ?? { measure: measureCommandMemory, stop: stopForMemory, limitBytes: Math.floor(totalmem() / 2) }
  const clock = options.clock ?? systemClock
  const budget = options.budget ?? availableParallelism()
  const members = new Set<Member>()
  const containers = new Map<string, Container>()
  /** How many heavy containers the last overloaded decision queued: those
   *  that take turns with each other until the overload ends. */
  let queued = 0
  /** How many decisions in a row since then made no container wait. */
  let calm = 0
  /** How many containers are held now. */
  let waiting = 0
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

  /** Every live claim by token. During a handover either generation serves. */
  const claimed = (): Map<string, Claimed & { readonly member: Member }> => {
    const all = new Map<string, Claimed & { readonly member: Member }>()
    for (const member of members) for (const [token, entry] of member.claims) if (!all.has(token)) all.set(token, { ...entry, member })
    return all
  }

  const record = (
    type: "runtime.processor_admission.held" | "runtime.processor_admission.released",
    member: Member | undefined,
    { ref: { token }, load }: Container,
    fields: Partial<Filled & Turns & { readonly reason: ReleaseReason }>,
  ): void => {
    DebugLog.record({
      type,
      payload: {
        ...(member === undefined ? {} : { projectId: member.projectId, generation: member.generation }),
        token, cores: rounded(load?.cores ?? 0), used: rounded(load?.used ?? 0), budget, waiting, ...fields,
      },
    })
  }

  /** Continues a container if it is held. Its turns go on. */
  const release = (container: Container, now: number): void => {
    const { turns, heldSince } = container
    if (turns === undefined || heldSince === undefined) return
    processor.release(container.ref)
    waiting -= 1
    container.heldMs = heldTotal(container, now)
    const heldMs = Math.round(now - heldSince)
    turns.holds += 1
    turns.heldMs += heldMs
    turns.longestHoldMs = Math.max(turns.longestHoldMs, heldMs)
    container.heldSince = undefined
    // Its processor time counts from this instant on, also when the kernel
    // did not answer for it at this tick.
    if (container.last !== undefined) container.last = { ...container.last, at: now }
  }

  /** Ends the turns of a container if it takes them: it runs on, and one
   *  record states what its turns were. */
  const endTurns = (container: Container, member: Member | undefined, reason: ReleaseReason, filled?: Filled): void => {
    release(container, clock.now())
    const { turns } = container
    if (turns === undefined) return
    container.turns = undefined
    failures.end(container.ref.token)
    record("runtime.processor_admission.released", member, container, { ...filled, reason, ...turns })
  }

  /** Drops what the governor knew of a container whose last claim is gone. */
  const forget = (container: Container, member: Member, reason: ReleaseReason): void => {
    const { token } = container.ref
    for (const other of members) if (other.claims.has(token)) return
    endTurns(container, member, reason)
    failures.end(token)
    containers.delete(token)
  }

  /** The container of a claim. A governor that ended without releasing, such
   *  as a service that crashed, can have left a container stopped that an
   *  executor now claims again. Continuing a running container does nothing,
   *  so every container new to this governor is continued once. */
  const containerOf = ({ token, pid, order, stopHold }: ProcessorClaims[number]): Container => {
    const known = containers.get(token)
    if (known !== undefined) return known
    const container: Container = { ref: { token, pid }, ...(stopHold ? { stopHold } : {}), place: order, rank: 0, last: undefined, load: undefined, ready: 0, heavy: false, heldSince: undefined, heldMs: 0, turns: undefined }
    containers.set(token, container)
    processor.release(container.ref)
    return container
  }

  /** Sends each generation whose containers' turns changed, and `reporter` in
   *  any case, its complete set as it is now. A container takes turns with
   *  those of every project. */
  const publish = (reporter?: Member): void => {
    const now = clock.now()
    const others = queued - 1
    for (const member of members) {
      const next = [...member.claims].flatMap(([token, { container, heldBeforeMs }]): ProcessorTurns => {
        const heldMs = Math.round(heldTotal(container, now) - heldBeforeMs)
        if (container.turns === undefined) return heldMs === 0 ? [] : [{ token, held: false, heldMs }]
        return [{ token, others, held: container.heldSince !== undefined, heldMs }]
      })
      if (member !== reporter && sameTurns(member.sent, next)) continue
      member.sent = next
      member.send(member.settling.size === 0 ? next : [
        ...next,
        ...Array.from(member.settling, ([token, memoryStop]) => ({ token, held: false, heldMs: 0, memoryStop })),
      ])
    }
  }

  // Stop at most one command per sample. Do not charge its bytes against
  // another while the executor collects its exit or a stop hold delays it.
  const sampleMemory = (): void => {
    const active = [...containers.values()].filter((entry) => !entry.stopping)
    if (active.length === 0) return
    const { bytes, critical } = memory.measure(active.map(({ ref }) => ref))
    let combinedBytes = 0
    let largest: Container | undefined
    let peak = 0
    for (const entry of active) {
      const used = bytes.get(entry.ref.token) ?? 0
      combinedBytes += used
      if (used > peak) {
        peak = used
        largest = entry
      }
    }
    const { limitBytes } = memory
    if (!largest || (peak <= limitBytes && (!critical || combinedBytes <= limitBytes))) return
    const victim = largest
    const { ref, stopHold } = victim
    victim.stopping = true
    const stop = (): void => {
      if (containers.get(ref.token) !== victim) return
      const figures = { bytes: peak, limitBytes, ...(peak <= limitBytes ? { combinedBytes } : {}) }
      victim.stopping = memory.stop(ref, figures)
      if (victim.stopping) victim.memoryStop = figures
    }
    if (!stopHold) stop()
    else void waitForStopHolds([{ stopHold, populated: () => containers.get(ref.token) === victim }], 20, Bun.sleep).then(stop)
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
    const readings = processor.measure([...claims.values()].map(({ container }) => container.ref))
    // Read after the listing of processes, which can take long: every
    // continue and stop of this tick follows at once.
    const now = clock.now()
    for (const [token, { container }] of claims) {
      const reading = readings.get(token)
      if (reading !== undefined) read(container, reading, now)
    }
    const decision = admit([...claims].map(([id, { claim, container }]) => ({
      id, place: container.place, rank: container.rank, exempt: claim.exempt,
      cores: container.load?.cores ?? 0, used: container.load?.used ?? 0, ready: container.ready, heavy: container.heavy,
      heldMs: container.heldSince === undefined ? undefined : now - container.heldSince,
    })), budget)
    if (decision.held.size > 0 || decision.forced.size > 0) {
      queued = decision.heavy.size
      calm = 0
    } else calm += 1
    const ranks = new Map([...decision.gaveWay].map((token, rank) => [token, rank]))
    const starting: (Claimed & { readonly member: Member })[] = []
    // Whoever runs next is continued before anyone is stopped: a hold lists
    // the processes again, and that time would shorten each of these turns.
    for (const [token, entry] of claims) {
      const { container } = entry
      container.heavy = decision.heavy.has(token)
      const rank = ranks.get(token)
      if (rank !== undefined) {
        container.place = now
        container.rank = rank
      }
      if (decision.held.has(token)) {
        if (container.heldSince === undefined) starting.push(entry)
        continue
      }
      release(container, now)
      if (container.turns !== undefined && decision.forced.has(token)) container.turns.forced += 1
    }
    // One call holds every container that begins to wait, because one listing
    // of processes can serve them all.
    const held = processor.hold(starting.map(({ container }) => container.ref))
    const begun = new Set<Container>()
    for (const { container, member } of starting) {
      if (!held.has(container.ref.token)) {
        failures.observe(container.ref.token, { member, cores: container.load?.cores ?? 0 })
        continue
      }
      waiting += 1
      container.heldSince = now
      if (container.turns === undefined) begun.add(container)
      container.turns ??= { holds: 0, heldMs: 0, longestHoldMs: 0, forced: 0 }
    }
    // Recorded once every decision of the tick is made, so each record
    // states how many containers wait after it.
    const filled = { admitted: decision.admitted, admittedCores: rounded(decision.admittedCores), exempt: decision.exempt, exemptCores: rounded(decision.exemptCores) }
    for (const { claim, container, member } of claims.values()) {
      if (begun.has(container)) record("runtime.processor_admission.held", member, container, filled)
      if (!container.heavy) endTurns(container, member, claim.exempt ? "exempt" : "light", filled)
      else if (calm >= CALM_READINGS) endTurns(container, member, "overload_ended", filled)
    }
    publish()
  }

  return {
    join(executor) {
      const member: Member = { projectId: executor.projectId, generation: executor.generation, send: executor.send, claims: new Map(), settling: new Map(), sent: [], left: false }
      members.add(member)
      return {
        claim(claims) {
          if (member.left) return
          const previous = member.claims
          const now = clock.now()
          const active = new Map<string, Claimed>()
          const settling = new Map<string, MemoryStop | null>()
          for (const claim of claims) {
            const { token } = claim
            if (claim.settling) {
              settling.set(token, member.settling.get(token) ?? containers.get(token)?.memoryStop ?? null)
              continue
            }
            const container = containerOf(claim)
            active.set(token, { claim, container, heldBeforeMs: previous.get(token)?.heldBeforeMs ?? heldTotal(container, now) })
          }
          member.claims = active
          member.settling = settling
          for (const [token, { container }] of previous) if (!member.claims.has(token)) forget(container, member, "claim_ended")
          if (containers.size === 0) stopTicking()
          else if (cancelTick === undefined) {
            const cancelMemory = clock.every(sampleMemory, 250)
            const cancelProcessor = clock.every(tick, READING_MS)
            cancelTick = () => { cancelMemory(); cancelProcessor() }
          }
          publish(member)
        },
        leave() {
          if (member.left) return
          member.left = true
          members.delete(member)
          for (const { container } of member.claims.values()) forget(container, member, "executor_closed")
          publish()
          if (claimed().size === 0) stopTicking()
        },
      }
    },
    dispose() {
      stopTicking()
      const now = clock.now()
      for (const container of containers.values()) release(container, now)
      for (const container of containers.values()) endTurns(container, undefined, "service_stopped")
      failures.end()
      containers.clear()
      for (const member of members) member.left = true
      members.clear()
    },
  }
}

const systemClock: ProcessorGovernorClock = {
  // On the scale of a launch time, because a place in the queue is either.
  now: () => performance.timeOrigin + monotonicNow(),
  every(run, ms) {
    const timer = scheduleInterval(run, ms)
    // Admission never holds the account service open.
    timer.unref()
    return () => cancelInterval(timer)
  },
}

/** Adds one reading to what the governor knows of a container. Processor
 *  time is what the container used between the last reading and this one.
 *  The first interval seeds the load in full: a load that ramped up from
 *  zero would admit too much and then stop commands that already run. Every
 *  later one is smoothed into it, also the first after a hold: under turns a
 *  container runs for only a second or so between two holds, and one idle
 *  second of a bursty command must not make it light. */
function read(container: Container, reading: ProcessorReading, now: number): void {
  const { last, load } = container
  // Two readings at one instant span no interval to measure. The earlier
  // one stays, so the next reading measures the whole time since it.
  if (last !== undefined && now <= last.at) return
  container.last = { seconds: reading.seconds, at: now }
  // A held container runs nothing, so it keeps the load it had before its
  // hold: that is what it would ask for again once continued.
  if (container.heldSince !== undefined) return
  container.ready = reading.threads
  if (last === undefined) return
  // A member that ended and that no other member collected takes its
  // processor time with it, so the container's total can fall.
  const used = Math.max(0, reading.seconds - last.seconds) * 1_000 / (now - last.at)
  container.load = load === undefined
    ? { cores: reading.threads, used }
    : { cores: load.cores * (1 - LOAD_WEIGHT) + reading.threads * LOAD_WEIGHT, used: load.used * (1 - LOAD_WEIGHT) + used * LOAD_WEIGHT }
}

/** How long the container has been held up to `now`, over every overload. */
function heldTotal({ heldMs, heldSince }: Container, now: number): number {
  return heldMs + (heldSince === undefined ? 0 : now - heldSince)
}

function rounded(cores: number): number {
  return Math.round(cores * 100) / 100
}

/** Whether two sets differ at most in how long their containers were held,
 *  which changes all the time and is no reason to send one. */
function sameTurns(a: ProcessorTurns, b: ProcessorTurns): boolean {
  return a.length === b.length && a.every((turn, index) => turn.token === b[index]?.token && turn.others === b[index]?.others && turn.held === b[index]?.held)
}
