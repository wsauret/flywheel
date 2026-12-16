import { createComputed, on, onCleanup, onMount, untrack, type Accessor } from "solid-js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import type { ClientViewState } from "../../../client/session/view-state.js"

/** The window the transcript shows: its blocks, the absolute index of the
 *  first, and whether older history exists before it. */
export interface PresentedWindow {
  readonly blocks: ClientViewState["blocks"]
  readonly start: number | null
  readonly hasBefore: boolean
}

function wholeWindow(frame: ClientViewState): PresentedWindow {
  return { blocks: frame.blocks, start: frame.startBlockIndex, hasBefore: frame.hasBefore }
}

/** Publish live changes immediately and let a prepend land on a still frame.
 * The caller reports each scroll. The component lifetime owns the pending frame. */
export function createTranscriptFrames({ state, shown, sessionId, scroller, presentFrame, onTouch }: {
  readonly state: Accessor<ClientViewState>
  readonly shown: Accessor<PresentedWindow>
  readonly sessionId: Accessor<string>
  readonly scroller: Accessor<HTMLDivElement | undefined>
  readonly presentFrame: (frame: ClientViewState, window: PresentedWindow) => void
  readonly onTouch: (event: TouchEvent) => void
}) {
  // An older page that lands while iOS scrolls the transcript, by a finger,
  // by momentum, or by the bounce past its top, cannot be held in place: the
  // scrolling owns the position and paints its next frame over the
  // compensating scroll, so the reader sees the oldest rows for a frame. The
  // rows such a page prepends wait for an animation frame that no scroll event
  // and no touch preceded, and land inside it, so the rows and the
  // compensation paint together. The rows already on screen keep updating
  // while they wait.
  let touching = false
  let scrolled = false
  let settling: number | undefined
  const landWhenStill = () => {
    scrolled = false
    settling = requestAnimationFrame(() => {
      settling = undefined
      if (touching || scrolled || (scroller()?.scrollTop ?? 0) < 0) landWhenStill()
      else {
        const frame = untrack(state)
        presentFrame(frame, wholeWindow(frame))
      }
    })
  }
  /** The window a store frame shows now: all of it, or without the rows an
   *  older page prepends while those wait for a still frame. */
  const admit = (frame: ClientViewState): PresentedWindow => {
    const whole = wholeWindow(frame)
    const current = untrack(shown)
    // A rebase changes coordinates, not the identity of the held edge.
    const first = current.blocks[0]
    const offset = first === undefined ? -1 : frame.blocks.findIndex(block => blockIdentity(block) === blockIdentity(first))
    if (frame.sessionId !== untrack(sessionId) || !scroller() || whole.start === null || offset <= 0) {
      if (settling !== undefined) cancelAnimationFrame(settling)
      settling = undefined
      return whole
    }
    if (settling === undefined) landWhenStill()
    return { blocks: frame.blocks.slice(offset), start: whole.start + offset, hasBefore: true }
  }
  createComputed(on(state, (frame) => presentFrame(frame, admit(frame))))
  onCleanup(() => { if (settling !== undefined) cancelAnimationFrame(settling) })
  onMount(() => {
    const target = scroller()
    if (!target) return
    const touch = (event: TouchEvent) => {
      touching = event.touches.length > 0
      onTouch(event)
    }
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) {
      target.addEventListener(type, touch, { passive: true })
      onCleanup(() => target.removeEventListener(type, touch))
    }
  })
  return { onScroll() { scrolled = true } }
}
