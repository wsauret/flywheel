/** How long after a capture the next one starts while a command runs (ARCH-RUNTIME-100). */
const INTERVAL_MS = 10_000

export interface CaptureTimer {
  /** A call that can write ended. */
  wrote(): void
  /** Whether a command runs now, which can write at any time. */
  commandRuns(running: boolean): void
  stop(): void
}

/** Decides when an agent's files are captured: after each call that can write, and in intervals while a command runs. One
 *  capture runs at a time. A call that ends during one is followed by one more, which holds what the call wrote. `capture`
 *  handles its own failure, and the next occasion is the retry. */
export function createCaptureTimer(capture: () => Promise<void>, intervalMs = INTERVAL_MS): CaptureTimer {
  let running = false
  let isDue = false
  let hasCommand = false
  let isStopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const next = (): void => {
    if (isStopped || running) return
    clearTimeout(timer)
    timer = undefined
    if (isDue) {
      isDue = false
      running = true
      void capture().finally(() => {
        running = false
        next()
      })
    } else if (hasCommand) timer = setTimeout(() => {
      isDue = true
      next()
    }, intervalMs)
  }

  return {
    wrote() {
      isDue = true
      next()
    },
    commandRuns(value) {
      if (hasCommand === value) return
      hasCommand = value
      next()
    },
    stop() {
      isStopped = true
      clearTimeout(timer)
    },
  }
}