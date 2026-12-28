import type { CliRenderer } from "@opentui/core"
import { createSignal, onCleanup, untrack, type Accessor } from "solid-js"

const OPEN_MS = 150
const CLOSE_MS = 100
const FRAME_MS = 1000 / 60
/** A longer gap between two moved frames does not read as motion, so the drawer then takes its place at once. */
const LONGEST_GAP_MS = 80
/** How long a terminal that was late in two slides one after the other gets no slide. */
const STILL_AFTER_LATE_MS = 60_000
const LATE_SLIDES = 2

const easeOut = (part: number): number => 1 - (1 - part) ** 3
const easeIn = (part: number): number => part ** 2

export interface DrawerSlide {
  /** How many columns of the drawer show. */
  readonly shown: Accessor<number>
  /** Moves the drawer to its place, one step for each frame. A turn on the way takes the part of the time that is left. */
  readonly slide: (to: number, columns: number) => void
  /** Puts the drawer in its place at once. */
  readonly put: (to: number) => void
}

/** The motion of the drawer (PI-INTERACTION-284). It asks the renderer for
 *  frames only while the drawer moves. */
export function createDrawerSlide(renderer: Pick<CliRenderer, "setFrameCallback" | "removeFrameCallback" | "requestLive" | "dropLive">, now: () => number = () => performance.now()): DrawerSlide {
  const [shown, setShown] = createSignal(0)
  let stop: (() => void) | undefined
  let lateSlides = 0
  let stillUntil = Number.NEGATIVE_INFINITY
  onCleanup(() => stop?.())

  function put(to: number): void {
    stop?.()
    setShown(to)
  }

  /** Counts slides that came late one after the other, and pauses the motion after the second. */
  function ended(late: boolean): void {
    lateSlides = late ? lateSlides + 1 : 0
    if (lateSlides < LATE_SLIDES) return
    lateSlides = 0
    stillUntil = now() + STILL_AFTER_LATE_MS
  }

  function slide(to: number, columns: number): void {
    stop?.()
    const from = untrack(shown)
    if (from === to || now() < stillUntil) { put(to); return }
    const opens = to > from
    const duration = (opens ? OPEN_MS : CLOSE_MS) * Math.abs(to - from) / columns
    const ease = opens ? easeOut : easeIn
    let start: number | undefined
    let last: number | undefined
    const step = async (): Promise<void> => {
      const at = now()
      // The clock starts at the first frame, after the work of mounting, and that frame already moves.
      start ??= at - FRAME_MS
      const late = last !== undefined && at - last > LONGEST_GAP_MS
      last = at
      const part = late ? 1 : Math.min(1, (at - start) / duration)
      if (part === 1) {
        ended(late)
        put(to)
      } else setShown(Math.round(from + (to - from) * ease(part)))
    }
    stop = () => {
      stop = undefined
      renderer.removeFrameCallback(step)
      renderer.dropLive()
    }
    renderer.setFrameCallback(step)
    renderer.requestLive()
  }

  return { shown, slide, put }
}
