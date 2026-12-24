/** Processor admission for owned command containers (ARCH-TOOLS-051).
 *
 *  A saturated scheduler gives every runnable process a slice, so when many
 *  processor-heavy commands run at once each one slows and none finishes
 *  sooner. Admission turns that into first-in-first-out service: the oldest
 *  heavy containers run at full speed and the newer ones are held until
 *  processor time frees. Measured on an 11-core Mac, twelve four-process jobs
 *  finished in the same total time either way, but held in order their mean
 *  completion fell by a third and a foreground task slowed 1.2 times instead
 *  of 2 to 2.7 times. */

/** A container is heavy when it both asks for processor time and uses it. A
 *  light container is never held and is not counted, so a `grep` or a
 *  command that waits on the network never queues behind heavy work.
 *
 *  Ready threads are the demand, and they cannot class a container alone:
 *  on a saturated machine a thread that rarely has work still reads as ready
 *  while it waits for a processor, and so does every thread of a command
 *  that has not started its work. Processor time proves that a container
 *  works, and it cannot state the demand: on a saturated machine it measures
 *  the container's share, and a command that always has work ready may get a
 *  tenth of a core. So the processor time that makes a container heavy is
 *  small and absolute. It reads the container's own load only, so no other
 *  container can change the class.
 *
 *  Recorded on an 11-core Mac at a load of 15 to 41: commands that rarely
 *  have work ready, a script that works 5 ms in every 100 ms and a loop of
 *  `sed`, `cat`, and `grep`, used at most 0.09 cores in any second, and each
 *  of 24 commands that always have work ready got at least 0.06 cores in any
 *  second. The two ranges overlap, so one value cannot separate them and a
 *  container keeps its class between two: more than `HEAVY_USED` makes it
 *  heavy, which no light reading reached, and less than `LIGHT_USED` makes
 *  it light again, which no busy reading reached. A share that jitters
 *  between the two never flips a container. */

/** Above this many ready threads a container asks for processor time. */
const HEAVY_CORES = 0.5
/** Above this processor time, in cores, a container that asks for it is
 *  heavy. */
const HEAVY_USED = 0.1
/** Below this processor time, in cores, a heavy container is light again. */
const LIGHT_USED = 0.05

/** What admission knows about one container. */
export interface ProcessorClaim {
  /** The container's ownership token. */
  readonly id: string
  /** Launch order: a smaller value launched earlier. */
  readonly order: number
  /** The container's demand while it runs: its threads that are ready to
   *  run, smoothed over recent readings. A held container keeps the value
   *  measured before its hold, because a held container runs nothing and its
   *  demand is what it would ask for again. */
  readonly cores: number
  /** The processor time the container really used while it ran, in cores,
   *  smoothed over recent readings, and kept across a hold as `cores` is. */
  readonly used: number
  /** Whether the decision before this one classed the container as heavy.
   *  A held container keeps the load from before its hold, at which it was
   *  heavy, so it stays heavy until its release. */
  readonly heavy: boolean
  /** A container that a chat's own turn started. It is never held, and its
   *  demand counts toward the budget. */
  readonly exempt: boolean
}

/** One admission decision, with the demand that filled the budget. */
export interface AdmissionDecision {
  /** The containers that are heavy now, which run or must be held. The next
   *  decision takes it as the `heavy` of each claim. An exempt container is
   *  never queued, so it is never one of them. */
  readonly heavy: ReadonlySet<string>
  /** The heavy containers that must be held. */
  readonly held: ReadonlySet<string>
  /** How many heavy containers run. */
  readonly admitted: number
  /** Their demand. */
  readonly admittedCores: number
  /** How many exempt containers have demand. */
  readonly exempt: number
  /** Their demand, which no hold can free. */
  readonly exemptCores: number
}

/** Decides which heavy containers must be held so that Flywheel's processor
 *  demand stays near `budget` runnable threads.
 *
 *  Exempt demand is counted first. Then heavy containers are admitted oldest
 *  first while demand stays under the budget, so the last one admitted may
 *  pass it by its own demand: stopping short would leave cores idle whenever
 *  jobs are larger than what remains. Once one container waits, every newer
 *  one waits too, so a small newer job never passes a held older one. The
 *  oldest heavy container always runs, so work progresses even when exempt
 *  demand alone fills the budget. */
export function admit(claims: readonly ProcessorClaim[], budget: number): AdmissionDecision {
  let exempt = 0
  let exemptCores = 0
  for (const claim of claims) {
    if (!claim.exempt || claim.cores === 0) continue
    exempt += 1
    exemptCores += claim.cores
  }
  const queue = claims
    .filter((claim) => !claim.exempt && (claim.heavy ? claim.used >= LIGHT_USED : claim.cores > HEAVY_CORES && claim.used > HEAVY_USED))
    .sort((a, b) => a.order - b.order)
  const held = new Set<string>()
  let admitted = 0
  let admittedCores = 0
  for (const claim of queue) {
    if (held.size === 0 && (exemptCores + admittedCores < budget || admitted === 0)) {
      admittedCores += claim.cores
      admitted += 1
    } else {
      held.add(claim.id)
    }
  }
  return { heavy: new Set(queue.map((claim) => claim.id)), held, admitted, admittedCores, exempt, exemptCores }
}
