import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { startRefusalOf } from "../../../../protocol/runtime/serve-handshake.js"
import { ProjectFolderGoneError, type ProjectId } from "../../../../infra/projects/project-records.js"
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { sleepUntil, systemWallClock, type WallClock } from "../../../../infra/timing/wall-clock-sleep.js"
import { recordCapacityWait } from "../../../session/control/capacity-wait.js"
import type { CapacityWakeStore } from "../account-project-registry.js"
import { restartBackoffMs } from "../../executor/project-executor-generations.js"

const log = Log.create({ service: "project-wakes" })

/** What one wake of a project left: whether work is still owed by a
 *  continuation that could not start, the project's earliest owed capacity
 *  time, which the account store keeps, and the earliest time of a capacity
 *  wait that the continuation left for later. */
export interface ProjectWakeResult {
  readonly owed: boolean
  readonly at: number | null
  readonly next: number | null
}

export interface ProjectWakesOptions {
  readonly lane: ServeLane
  readonly store: CapacityWakeStore
  /** Opens the project if needed and repairs an ended executor. Asks for
   *  execution if there is saved work or `capacityAt` is due. A wake that
   *  rejects or leaves work owed is tried again unless the folder is gone
   *  or the lane released it. Its next open wakes the project itself. */
  readonly wake: (project: ProjectId, capacityAt: number | null) => Promise<ProjectWakeResult>
  readonly clock?: WallClock
  /** The wait before the next attempt after `failures` failed wakes in a
   *  row. Defaults to the executor restart backoff. */
  readonly retryDelayMs?: (failures: number) => number
}

export interface ProjectWakes {
  /** Arms a wake for every capacity time an earlier service left, at once
   *  for each one that is due, judged by the wall clock. */
  start(): void
  /** Wakes the project now: it opened, an earlier service left it open, or
   *  its executor or its close ended with work to continue. A wake that runs
   *  already is followed by another one, after the backoff when it failed or
   *  left work owed. */
  wake(project: ProjectId): void
  /** Records the project's capacity time as its executor reported it, or
   *  retires it for null, and arms it. Resolves once the account store holds
   *  it, which the executor awaits before it writes the row of a wait;
   *  rejects when the store refused it, and then nothing is armed. */
  report(project: ProjectId, at: number | null): Promise<void>
  /** Arms the project's recorded capacity time again, at once when it is
   *  due: the executor that held its waits live has ended. */
  rearm(project: ProjectId): void
  /** Ends every armed wake. What each project owes stays in its store and
   *  in the account's for the next service. */
  dispose(): void
}

interface ProjectWake {
  /** When the next capacity wait is due, or null. */
  at: number | null
  /** When owed work is asked for next, or null while none is known. */
  retryAt: number | null
  failures: number
  waking: boolean
  /** A report received while this wake was in flight supersedes its snapshot. */
  reported: boolean
  sleep: AbortController
}

/** The account's one owner of the work that its projects continue with no
 *  person's action: work that an exit cut, commands that an earlier build
 *  handed over, and capacity waits (PI-MODEL-039, ARCH-SESSIONS-039). The
 *  account opens the project when none serves it, and its executor continues
 *  the work there. A wake that fails, or that leaves work owed, tries again
 *  on the restart backoff, with no limit. The capacity time that the
 *  executor reported outlives the service in the account store. It stays the
 *  earliest owed one, also while a continued run holds it, so a restart of
 *  the service or an end of the executor continues that run again at once.
 *  The first failure of a project's wake is a warning, and its repeats are
 *  one count reported when it succeeds. */
export function createProjectWakes(options: ProjectWakesOptions): ProjectWakes {
  const { lane, store } = options
  const clock = options.clock ?? systemWallClock
  const retryDelayMs = options.retryDelayMs ?? restartBackoffMs
  const disposal = new AbortController()
  const wakes = new Map<ProjectId, ProjectWake>()
  const recorded = new Map<ProjectId, number>()
  // Row writes are one at a time, in the order the reports arrived.
  const writes = createOrderedLane()

  /** Changes when the project wakes next. A wake that runs reads the change
   *  as it ends. */
  const arm = (project: ProjectId, change: Partial<Pick<ProjectWake, "at" | "retryAt">>): void => {
    const wake = wakes.get(project) ?? { at: null, retryAt: null, failures: 0, waking: false, reported: false, sleep: new AbortController() }
    wakes.set(project, wake)
    Object.assign(wake, change)
    if (!wake.waking) schedule(project, wake)
  }

  const schedule = (project: ProjectId, wake: ProjectWake): void => {
    wake.sleep.abort()
    wake.sleep = new AbortController()
    const signal = AbortSignal.any([wake.sleep.signal, disposal.signal])
    const due = earliest(wake.at, wake.retryAt)
    if (due === null) {
      wakes.delete(project)
      return
    }
    void sleepUntil(due, signal, clock).then(async () => {
      if (signal.aborted) return
      await attempt(project, wake)
      if (!disposal.signal.aborted) schedule(project, wake)
    })
  }

  const attempt = async (project: ProjectId, wake: ProjectWake): Promise<void> => {
    if (wake.at !== null && wake.at <= clock.now()) {
      if (wake.failures === 0) recordCapacityWait("fired", { projectId: project, continuesAt: wake.at })
      wake.at = null
    }
    wake.retryAt = null
    wake.waking = true
    wake.reported = false
    let left: ProjectWakeResult | undefined
    try {
      const answer = await options.wake(project, recorded.get(project) ?? null)
      await writes.run(async () => {
        if (!wake.reported) await record(project, answer.at)
      })
      left = answer
    } catch (error) {
      if (error instanceof ProjectFolderGoneError || startRefusalOf(error)?.kind === "project-released") {
        log.info("a project's saved work waits until it opens again", { projectId: project, reason: error instanceof ProjectFolderGoneError ? "missing" : "released" })
        wake.waking = false
        wake.failures = 0
        return
      }
      if (wake.failures === 0 && !disposal.signal.aborted) log.warn("a project's saved work could not be continued; it is tried again", { projectId: project, error: errorMessage(error) })
    }
    wake.waking = false
    if (left && !wake.reported) wake.at = earliest(wake.at, left.next)
    if (left === undefined || left.owed) {
      wake.failures += 1
      wake.retryAt = clock.now() + retryDelayMs(wake.failures)
      return
    }
    if (wake.failures > 1) log.info("a project's saved work continued after attempts that failed", { projectId: project, failedAttempts: wake.failures })
    wake.failures = 0
  }

  /** Stores the project's capacity time, and answers whether it changed. */
  const record = async (project: ProjectId, at: number | null): Promise<boolean> => {
    if ((recorded.get(project) ?? null) === at) return false
    try {
      await store.recordCapacityWake(lane, project, at)
    } catch (error) {
      log.warn("a project's capacity time could not be recorded", { projectId: project, error: errorMessage(error) })
      throw error
    }
    if (at === null) recorded.delete(project)
    else recorded.set(project, at)
    return true
  }

  return {
    start() {
      // In turn with the reports, so a report that arrives meanwhile stands.
      void writes.run(async () => {
        for (const { project, at } of await store.capacityWakes(lane)) {
          recorded.set(project, at)
          recordCapacityWait("rearmed", { projectId: project, continuesAt: at })
          if (!disposal.signal.aborted) arm(project, { at })
        }
      }).catch((error: unknown) => { log.warn("the recorded capacity times could not be read; each project's next open continues its waits", { error: errorMessage(error) }) })
    },
    wake(project) { arm(project, { retryAt: clock.now() }) },
    async report(project, at) {
      await writes.run(async () => {
        const changed = await record(project, at)
        const wake = wakes.get(project)
        if (wake?.waking) wake.reported = true
        if (changed || wake?.waking) arm(project, { at })
      })
    },
    rearm(project) {
      const at = recorded.get(project)
      if (at === undefined) return
      recordCapacityWait("rearmed", { projectId: project, continuesAt: at })
      arm(project, { at })
    },
    dispose() { disposal.abort() },
  }
}

function earliest(left: number | null, right: number | null): number | null {
  if (left === null || right === null) return left ?? right
  return Math.min(left, right)
}
