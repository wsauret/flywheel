/** The time as a stop measures it. A test replaces it. */
export interface StopClock {
  now(): number
  /** Runs `run` after `ms`, unless the returned function cancels it first. */
  after(ms: number, run: () => void): () => void
}

export const HOST_CLOCK: StopClock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    // The end of the process waits for no deadline.
    timer.unref()
    return () => { clearTimeout(timer) }
  },
}

/** The waits of a stop before the state is written: the state of a running script, the calls that can still end, and the
 *  join of the calls that it cuts. The write has what they leave, so none of them takes more than its part. */
const PARTS = 4

/** The one deadline of all script work in a planned stop, which every script shares (PI-REMOTE-020). */
export interface StopDeadline {
  /** Aborts when the time is over. */
  readonly signal: AbortSignal
  /** Settles with `work`, or without it after its part of the time or at the deadline. */
  wait(work: Promise<unknown>): Promise<void>
}

export function startStopDeadline(graceMs: number, clock: StopClock): StopDeadline {
  const over = new AbortController()
  const endsAt = clock.now() + graceMs
  clock.after(graceMs, () => { over.abort(new Error("Flywheel had no more time for it")) })
  return {
    signal: over.signal,
    async wait(work) {
      const { promise, resolve } = Promise.withResolvers<void>()
      const cancel = clock.after(Math.max(0, Math.min(graceMs / PARTS, endsAt - clock.now())), resolve)
      await Promise.race([work, promise]).finally(cancel)
    },
  }
}
