/** Which end of the rows the browser measures the scroll offset from. */
type ScrollOrigin = "start" | "end"

/** How long a touch goes without a scroll event before it counts as over, where
 *  no `scrollend` says so: after a tap, and in an iOS before 26.2. A busy phone
 *  leaves up to half a second between two scroll events of one momentum. */
const QUIET_MS = 1000

/** The transcript's scroller as its other owners see it. The offsets read as
 *  those of a scroller do, except that only a difference between two of them
 *  has a meaning: the first row starts at `scrollStart`, not at zero. */
export interface HeldViewport {
  readonly scrollTop: number
  readonly scrollStart: number
  readonly scrollHeight: number
  readonly clientHeight: number
  getBoundingClientRect(): Pick<DOMRect, "top">
  /** Keeps the reader's row in place by moving the viewport to `top`. */
  scrollTo(options: ScrollToOptions): void
  /** Puts the reader at `top`, a place that they or a restore asked for. */
  land(top: number): void
  landAtEnd(): void
}

interface HeldViewportOptions {
  readonly scroller: () => HTMLElement | undefined
  readonly content: () => HTMLElement
  /** The origin to measure from once nothing scrolls, or nothing to keep the
   *  one that is in use. */
  readonly origin: () => ScrollOrigin | undefined
}

/** Owns the transcript's scroll offset.
 *
 *  A finger, its momentum, and its bounce own the offset on iOS. They paint
 *  their own next offset over one that a script writes, so the reader sees
 *  other rows. Nothing short of `scrollend` proves that they are over: a busy
 *  frame passes without a scroll event, and a finger that catches a momentum
 *  can send no touch event. So nothing here writes the offset to hold a row
 *  before that. Two things hold the row until then:
 *
 *  - Rows that arrive on the far side from the origin move nothing on screen.
 *    Older pages arrive above, so a reader of older rows is measured from the
 *    end.
 *  - A change on the near side goes into a margin beside the origin, which
 *    becomes scroll offset when the scroll ends. */
export function createHeldViewport({ scroller, content, origin: wanted }: HeldViewportOptions): HeldViewport & {
  /** Takes the wanted origin, unless something scrolls. The rows stay. */
  measure(): void
  /** The scroller reported a scroll. */
  scrolled(): void
  /** Watches the touches that scroll `target`, until the answer is called.
   *  `onTouch` hears each of them. */
  watch(target: HTMLElement, onTouch: (event: TouchEvent) => void): () => void
} {
  let origin: ScrollOrigin = "start"
  // Keeps `scrollTop` the same number through a change of origin.
  let base = 0
  let margin = 0
  let touching = false
  // A touch began a scroll that can still run, also after the finger lifts.
  let scrolling = false
  let quiet: ReturnType<typeof setTimeout> | undefined
  let frame: number | undefined

  const offset = () => scroller()?.scrollTop ?? 0
  const clientHeight = () => scroller()?.clientHeight ?? 0
  const range = () => (scroller()?.scrollHeight ?? 0) - clientHeight()
  // The margin adds its height between the origin and the rows.
  const sign = () => origin === "start" ? 1 : -1
  const scrollTop = () => base + offset() - sign() * margin
  const scrollStart = () => origin === "start" ? base : base - range() + margin
  const scrollEnd = () => origin === "start" ? base + range() - margin : base
  const write = (top: number) => { scroller()?.scrollTo({ top, behavior: "instant" }) }
  const setMargin = (next: number) => {
    if (next === margin) return
    margin = next
    content().style.setProperty(origin === "start" ? "margin-top" : "margin-bottom", `${next}px`)
  }
  const land = (top: number) => {
    setMargin(0)
    write(top - base)
  }
  const measure = () => {
    const next = wanted()
    const target = scroller()
    if (scrolling || !target || next === undefined || next === origin || clientHeight() === 0) return
    const before = scrollTop()
    const room = range()
    const from = target.scrollTop
    origin = next
    target.classList.toggle("from-end", next === "end")
    write(next === "end" ? from - room : from + room)
    base = before - offset()
  }
  const cancelQuiet = () => {
    clearTimeout(quiet)
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }
  const rest = () => {
    cancelQuiet()
    if (touching) return
    scrolling = false
    if (margin !== 0) land(scrollTop())
    measure()
  }
  const awaitQuiet = () => {
    cancelQuiet()
    // A page that was busy for the whole time hears of the scroll at the next frame.
    quiet = setTimeout(() => { frame = requestAnimationFrame(rest) }, QUIET_MS)
  }
  return {
    get scrollTop() { return scrollTop() },
    get scrollStart() { return scrollStart() },
    get scrollHeight() { return scrollEnd() + clientHeight() },
    get clientHeight() { return clientHeight() },
    getBoundingClientRect: () => ({ top: scroller()?.getBoundingClientRect().top ?? 0 }),
    scrollTo({ top = 0 }) {
      if (!scrolling) { land(top); return }
      // The browser bounds an offset, but not a margin.
      const by = Math.min(top, Math.max(scrollEnd(), scrollTop())) - scrollTop()
      if (by !== 0) setMargin(margin - sign() * by)
    },
    land,
    landAtEnd() {
      setMargin(0)
      write(origin === "start" ? scroller()?.scrollHeight ?? 0 : 0)
    },
    measure,
    scrolled() {
      const target = scroller()
      if (!scrolling || !target) return
      // A finger that rests on a momentum it caught is as quiet as an ended scroll.
      if ("onscrollend" in target) cancelQuiet()
      else awaitQuiet()
    },
    watch(target, onTouch) {
      const touch = (event: TouchEvent) => {
        touching = event.touches.length > 0
        scrolling = true
        awaitQuiet()
        onTouch(event)
      }
      const touches = ["touchstart", "touchmove", "touchend", "touchcancel"] as const
      for (const type of touches) target.addEventListener(type, touch, { passive: true })
      target.addEventListener("scrollend", rest)
      return () => {
        cancelQuiet()
        for (const type of touches) target.removeEventListener(type, touch)
        target.removeEventListener("scrollend", rest)
      }
    },
  }
}
