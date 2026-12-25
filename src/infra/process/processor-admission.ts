/** Processor admission for owned command containers (ARCH-TOOLS-051).
 *
 *  A saturated scheduler gives every runnable process a slice, so when many
 *  processor-heavy commands run at once each one slows, and so does the work
 *  that a person waits for. Admission runs only as many heavy containers as
 *  the budget serves and lets them take turns (ARCH-TOOLS-092). A turn is one
 *  reading long, and no hold outlasts `HOLD_BOUND_MS`, because a held
 *  command's own clocks keep running: with a test limit of five seconds, a
 *  test of one second passed after a hold of three seconds and failed after
 *  one of five. Measured on an 11-core Mac with twelve four-process jobs, a
 *  foreground task slowed 2.5 times under turns and 3.2 times with no holds. */

/** The time between two readings, after each of which admission decides. A
 *  container that runs thus runs for at least this long. */
export const READING_MS = 1_000
/** No container is held for longer than this. */
export const HOLD_BOUND_MS = 3_000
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

/** What admission knows about one container at one reading. */
export interface ProcessorClaim {
  /** The container's ownership token. */
  readonly id: string
  /** Its place in the queue: the time at which it last gave way, else its
   *  launch time. A smaller value runs earlier. */
  readonly place: number
  /** Its position among the containers that gave way at that same time, which
   *  keeps their order in the queue. Zero for one that never gave way. */
  readonly rank: number
  /** The container's demand while it runs: its threads that are ready to
   *  run, smoothed over recent readings. A held container keeps the value
   *  measured before its hold, because a held container runs nothing and its
   *  demand is what it would ask for again. */
  readonly cores: number
  /** The processor time the container really used while it ran, in cores,
   *  smoothed over recent readings, and kept across a hold as `cores` is. */
  readonly used: number
  /** Its threads that were ready at the last reading while it ran. */
  readonly ready: number
  /** Whether the decision before this one classed the container as heavy.
   *  A held container keeps the load from before its hold, at which it was
   *  heavy, so it stays heavy, and its next turn is smoothed into that load. */
  readonly heavy: boolean
  /** A container that a chat's own turn started. It is never held, and its
   *  demand counts toward the budget. */
  readonly exempt: boolean
  /** How long the container has been held, or nothing while it runs. */
  readonly heldMs: number | undefined
}

/** One admission decision, with the demand that filled the budget. */
export interface AdmissionDecision {
  /** The containers that are heavy now, which run or must be held. The next
   *  decision takes it as the `heavy` of each claim. An exempt container is
   *  never queued, so it is never one of them. */
  readonly heavy: ReadonlySet<string>
  /** The heavy containers that must be held. */
  readonly held: ReadonlySet<string>
  /** The heavy containers that ran and go behind those that wait, in the
   *  order of the queue: the time of this decision is their new place, and
   *  their position here their new rank. */
  readonly gaveWay: ReadonlySet<string>
  /** The containers that run past the budget because the bound ends their
   *  hold. While there is one, the overload goes on although none waits. */
  readonly forced: ReadonlySet<string>
  /** How many heavy containers run and have demand. */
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
 *  Exempt demand is counted first. Then the heavy containers run from the
 *  front of the queue while demand stays under the budget, so the last one
 *  admitted may pass it by its own demand: stopping short would leave cores
 *  idle whenever jobs are larger than what remains. Once one container waits,
 *  every one behind it waits too, so a small job never passes a large one.
 *  The first heavy container always runs, so work progresses even when exempt
 *  demand alone fills the budget.
 *
 *  When the budget cannot serve every container, each one that ran since the
 *  last reading first goes behind those that already wait. A container whose
 *  hold reached the bound never waits. One with no thread ready never waits
 *  either and fills no budget, whatever its smoothed demand still says: it is
 *  blocked, so a hold of it would free nothing. */
export function admit(claims: readonly ProcessorClaim[], budget: number): AdmissionDecision {
  let exempt = 0
  let exemptCores = 0
  for (const claim of claims) {
    if (!claim.exempt || claim.ready === 0 || claim.cores === 0) continue
    exempt += 1
    exemptCores += claim.cores
  }
  const fill = (queue: readonly ProcessorClaim[]) => {
    const held = new Set<string>()
    const forced = new Set<string>()
    let admitted = 0
    let admittedCores = 0
    for (const claim of queue) {
      if (claim.ready === 0) continue
      if (held.size > 0 || (exemptCores + admittedCores >= budget && admitted > 0)) {
        if (!boundReached(claim)) {
          held.add(claim.id)
          continue
        }
        forced.add(claim.id)
      }
      admittedCores += claim.cores
      admitted += 1
    }
    return { held, forced, admitted, admittedCores }
  }
  const queue = claims
    .filter((claim) => !claim.exempt && (claim.heavy ? claim.used >= LIGHT_USED : claim.cores > HEAVY_CORES && claim.used > HEAVY_USED))
    .sort((a, b) => a.place - b.place || a.rank - b.rank)
  const ran = queue.filter((claim) => claim.heldMs === undefined)
  const stays = fill(queue)
  // A container at the bound waited for this reading as much as a held one.
  const givesWay = stays.held.size > 0 || stays.forced.size > 0
  return {
    heavy: new Set(queue.map((claim) => claim.id)),
    gaveWay: new Set(givesWay ? ran.map((claim) => claim.id) : []),
    ...(givesWay ? fill([...queue.filter((claim) => claim.heldMs !== undefined), ...ran]) : stays),
    exempt,
    exemptCores,
  }
}

/** A timer fires a little early or late, so the reading nearest the bound
 *  ends the hold. */
function boundReached(claim: ProcessorClaim): boolean {
  return claim.heldMs !== undefined && claim.heldMs >= HOLD_BOUND_MS - READING_MS / 2
}
