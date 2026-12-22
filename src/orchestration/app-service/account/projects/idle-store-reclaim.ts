import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { ReplacementBlocker } from "../../executor/replacement-blockers.js"

const log = Log.create({ service: "idle-store-reclaim" })

/** The least time between the starts of two idle reclaim runs of one
 *  project that no deletion asked for. Turns end many times an hour, and the
 *  space one turn frees is small, so one run an hour keeps the store close to
 *  its live size without a run after every turn. */
export const IDLE_RECLAIM_INTERVAL_MS = 60 * 60_000

/** How long after a check that found work the owner checks again by itself.
 *  The executor reports changes of its work only while a replacement is
 *  held, so this is how a project that becomes idle later gets its run. One
 *  read of the executor's blockers each time. */
export const IDLE_RECLAIM_RECHECK_MS = 5 * 60_000

/** How long after the last deletion its run is due. The call that deletes is
 *  itself running work until it returns, and a person or automatic deletion
 *  often deletes several chats in a row, which one run then covers. */
export const IDLE_RECLAIM_DELETION_SETTLE_MS = 5_000

/** How long no client may have asked for an action before the older store of
 *  an idle project is rebuilt, which closes the project (ARCH-RUNTIME-091). */
export const AUTOMATIC_CONVERSION_QUIET_MS = 10 * 60_000

/** One admitted idle reclaim run, as the maintenance queue hands it back. */
interface IdleReclaimRun {
  /** Resolves when nothing of the run remains: true when it did all its
   *  work, false when it was withdrawn or failed. */
  readonly settled: Promise<boolean>
  withdraw(): Promise<void>
}

interface IdleStoreReclaimOptions {
  /** What runs in the project now; empty means idle. */
  readonly blockers: () => Promise<readonly ReplacementBlocker[]>
  /** When a client last asked for an action, or the project opened. */
  readonly lastClientAction: () => number
  /** Starts the store's automatic conversion when the store needs one;
   *  answers whether it started. Asked at most once. A started conversion
   *  closes the project, so the owner starts nothing more. */
  readonly convert: () => boolean
  /** Queues one idle reclaim run. */
  readonly start: () => IdleReclaimRun
  readonly now?: () => number
  /** Arms the owner's one later check; answers its cancel. */
  readonly setTimer?: (fire: () => void, delayMs: number) => () => void
}

export interface IdleStoreReclaim {
  /** Reads whether the project is idle now: starts a run when it is and one
   *  is due, and withdraws the running one when work started. Checks run one
   *  at a time, and a check asked for while one runs runs once after it. Once
   *  asked, the owner keeps checking by itself: again after the recheck time
   *  while work runs, and when the next run or the conversion is due, so the
   *  order in which the project becomes ready and idle does not decide
   *  whether a run starts. Once a run has finished, an idle check that also
   *  finds no recent client action offers the store's conversion. */
  check(): void
  /** The project stored facts. Work stores facts as it starts, so while a run
   *  runs this checks, which withdraws it; otherwise it does nothing. */
  factsStored(): void
  /** A deletion of a session or a workflow is stored: a run is due as soon as
   *  the deletions settle, whenever the last one started. */
  deletionStored(): void
  /** Admits no run from now on and joins the one that runs. */
  dispose(): Promise<void>
}

/** Owns when one project's idle reclaim runs (ARCH-RUNTIME-083). It reads the
 *  project's own report of its running work, the blockers its executors
 *  publish, and keeps no state of its own about that work. */
export function createIdleStoreReclaim(options: IdleStoreReclaimOptions): IdleStoreReclaim {
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((fire: () => void, delayMs: number) => {
    const timer = setTimeout(fire, delayMs)
    timer.unref?.()
    return () => { clearTimeout(timer) }
  })
  let runDueAt = 0
  /** A deletion that no run covers yet asked for the next run. */
  let deletionWaits = false
  /** A deletion arrived since the current check read the blockers. */
  let deletedDuringCheck = false
  let running: IdleReclaimRun | undefined
  /** Work withdrew the running run. */
  let cut = false
  let conversion: "after-a-run" | "due" | "offered" = "after-a-run"
  let checking: Promise<void> | undefined
  let again = false
  let disposed = false
  let converting = false
  let cancelLater: (() => void) | undefined

  const later = (delayMs: number): void => {
    cancelLater?.()
    cancelLater = disposed ? undefined : setTimer(() => {
      cancelLater = undefined
      check()
    }, delayMs)
  }
  const conversionDueAt = (): number => conversion === "due" ? options.lastClientAction() + AUTOMATIC_CONVERSION_QUIET_MS : Infinity
  const untilNext = (): number => Math.max(0, Math.min(runDueAt, conversionDueAt()) - now())

  function start(): void {
    const forDeletion = deletionWaits
    deletionWaits = false
    cut = false
    runDueAt = now() + IDLE_RECLAIM_INTERVAL_MS
    const run = options.start()
    running = run
    void run.settled.then((finished) => {
      running = undefined
      if (finished && conversion === "after-a-run") conversion = "due"
      // The rest of an erase that a deletion asked for does not wait out the
      // interval. A newer deletion already set when the next run is due.
      if (cut && forDeletion && !deletionWaits) {
        deletionWaits = true
        runDueAt = now()
      }
      later(untilNext())
    })
  }

  async function decide(): Promise<void> {
    deletedDuringCheck = false
    const blockers = await options.blockers()
    if (disposed) return
    if (blockers.length > 0) {
      if (running !== undefined) {
        cut = true
        void running.withdraw()
        return
      }
      // The call that stored a deletion during this check can be all that
      // blocks, so the settle time of that deletion decides.
      later(deletedDuringCheck ? untilNext() : Math.max(IDLE_RECLAIM_RECHECK_MS, untilNext()))
      return
    }
    // A run's end arms the next check.
    if (running !== undefined) return
    if (now() >= runDueAt) {
      start()
      return
    }
    // Called in the same task as the blockers' answer, so nothing in this
    // loop starts work between the idle answer and the close.
    if (now() >= conversionDueAt()) {
      conversion = "offered"
      converting = options.convert()
      if (converting) return
    }
    later(untilNext())
  }

  function check(): void {
    if (disposed || converting) return
    if (checking) {
      again = true
      return
    }
    checking = decide().catch((error: unknown) => {
      log.warn("idle store reclaim check failed", { error: errorMessage(error) })
    }).finally(() => {
      checking = undefined
      if (again) {
        again = false
        check()
      }
    })
  }

  return {
    check,
    factsStored() {
      if (running !== undefined && !cut) check()
    },
    deletionStored() {
      if (disposed || converting) return
      deletionWaits = true
      deletedDuringCheck = true
      runDueAt = now() + IDLE_RECLAIM_DELETION_SETTLE_MS
      // The end of a run and the answer of a check each arm the next check.
      if (running === undefined && checking === undefined) later(untilNext())
    },
    async dispose() {
      disposed = true
      cancelLater?.()
      cancelLater = undefined
      await checking
      await running?.withdraw()
    },
  }
}
