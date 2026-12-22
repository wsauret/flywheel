import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"

/** What one continuation of a project's saved work left: how much is still
 *  owed by a continuation that could not start, the project's earliest owed
 *  capacity time (`at`), which the account store holds, so a restart of the
 *  account or an end of this executor continues every wait, and the earliest
 *  time of a capacity wait that was left for later (`next`), which the
 *  account wakes the project at. */
export interface SavedWorkResult {
  readonly pending: number
  readonly at: number | null
  readonly next: number | null
}

/** The executor's continuation of everything that the project saved: the
 *  commands that an earlier build handed over, the work that an exit cut,
 *  and the capacity waits that are due. The account asks for it once the
 *  executor is ready, and again at each capacity time. */
export interface SavedWorkContinuation {
  /** Continues the saved work after an earlier call has finished, so it finds
   *  what that one started running. Rejects if adoption fails or shutdown
   *  leaves the sweep unfinished. */
  run(): Promise<SavedWorkResult>
  /** Whether a call runs now, which holds the project open. */
  running(): boolean
  /** The executor stops: what is not continued yet is left to the next start. */
  stop(): void
}

export function createSavedWorkContinuation(steps: {
  readonly adoptCommands: (signal: AbortSignal) => Promise<void>
  /** Answers how much work that an exit cut could not be continued. */
  readonly continueCutWork: (stopped: () => boolean) => Promise<number>
  readonly continueCapacityWaits: (signal: AbortSignal) => Promise<{ readonly pending: number; readonly next: number | null }>
  readonly capacityTime: () => Promise<number | null>
}): SavedWorkContinuation {
  const lane = createOrderedLane()
  const stop = new AbortController()
  const { signal } = stop
  let calls = 0
  return {
    run() {
      calls += 1
      return lane.run(async () => {
        signal.throwIfAborted()
        await steps.adoptCommands(signal)
        signal.throwIfAborted()
        const cut = await steps.continueCutWork(() => signal.aborted)
        signal.throwIfAborted()
        const { pending, next } = await steps.continueCapacityWaits(signal)
        signal.throwIfAborted()
        return { pending: cut + pending, at: await steps.capacityTime(), next }
      }).finally(() => { calls -= 1 })
    },
    running: () => calls > 0,
    stop() { stop.abort(new Error("The executor stopped admitting saved work")) },
  }
}
