/** The time that this machine was suspended, which no timeout of a command counts (ARCH-TOOLS-033).
 *
 *  A suspended machine runs nothing, so a timer that should fire each second finds a gap. The gap is measured on the wall
 *  clock, against which a deadline is held. So the answer is right whether the clock of the resumed machine continues
 *  where it stopped, jumps at once, or is corrected later. */

import type { ProcessorTime } from "../../../agent-runtime/tools/bash/execution/processor-claims.js"

const TICK_MS = 1_000
/** A gap of less than this can be an event loop that a loaded machine did not serve, so it counts as running time. */
const LEAST_SUSPENSION_MS = 10_000

export interface SuspendedTime {
  /** The suspensions of a command that starts now, in the form in which a command reads its holds. */
  ofCommand(): ProcessorTime
  /** Looks at the clock. A timer calls it each second. */
  observe(): void
  stop(): void
}

export function createSuspendedTime(now: () => number = Date.now): SuspendedTime {
  const suspensions: { readonly fromMs: number; readonly toMs: number }[] = []
  let seenMs = now()
  const observe = (): void => {
    const nowMs = now()
    if (nowMs - seenMs >= LEAST_SUSPENSION_MS) suspensions.push({ fromMs: seenMs + TICK_MS, toMs: nowMs })
    seenMs = nowMs
  }
  const timer = setInterval(observe, TICK_MS)
  timer.unref()
  return {
    observe,
    stop: () => { clearInterval(timer) },
    ofCommand() {
      observe()
      const startedAtMs = seenMs
      return {
        heldMs(untilMs = now()) {
          observe()
          return suspensions.reduce((sum, { fromMs, toMs }) => sum + Math.max(0, Math.min(untilMs, toMs) - Math.max(startedAtMs, fromMs)), 0)
        },
        // A suspended machine asks nothing, so whoever asks finds the command running.
        hold: () => undefined,
        wait: () => undefined,
        others: () => 0,
      }
    },
  }
}
