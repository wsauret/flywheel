import { CARD_HOLD_MS, cardPressMoved } from "../../work/card-press.js"
import { swipeAbandoned, swipeRecognized } from "../../screens/screen-swipe.js"

/** The arithmetic of a swipe that slides a session row aside to show the
 *  actions behind it, kept apart from the touch events that feed it so the
 *  decisions have tests. A row opens leftward, the way a mail row does: the
 *  finger drags the row's face across, the tray behind it comes into view by
 *  the same amount, and lifting either settles the tray fully open or lets the
 *  row spring back. Recognising the gesture, and telling it from a scroll,
 *  reuses the screen swipe's rule so the two never disagree about what a
 *  sideways move is. */

/** Travel past the tray's edge moves at this fraction, so the row resists
 *  rather than stops dead. */
const OVERSHOOT_FRACTION = 0.3

/** The speed at which a short flick settles the tray, in pixels per
 *  millisecond of leftward travel. */
const FLICK_PX_PER_MS = 0.3

/** How far the row's face sits aside, in pixels, for a finger that has moved
 *  `dx` from where it landed on a row already revealed by `rest` pixels. */
export function rowReveal(dx: number, rest: number, trayWidth: number): number {
  const wanted = rest - dx
  if (wanted <= 0) return 0
  if (wanted <= trayWidth) return wanted
  return trayWidth + (wanted - trayWidth) * OVERSHOOT_FRACTION
}

/** True when a horizontal move is the row's to take: leftward opens a row, and
 *  only an open row answers a rightward move, by closing. A rightward move on
 *  a closed row is left to whatever else wants it. */
export function rowSwipeOwns(dx: number, rest: number): boolean {
  return dx < 0 || rest > 0
}

/** Whether lifting the finger leaves the tray open. `velocity` is leftward
 *  travel per millisecond over the last movement, so a quick flick settles the
 *  tray either way and a slow drag settles by where it stopped. */
export function rowSettlesOpen(reveal: number, trayWidth: number, velocity: number): boolean {
  if (velocity >= FLICK_PX_PER_MS) return true
  if (velocity <= -FLICK_PX_PER_MS) return false
  return reveal >= trayWidth / 2
}

/** The one row whose tray is showing, and by how much. `dragging` while a
 *  finger holds it, so the face follows without easing. */
export interface Tray {
  readonly id: string
  readonly reveal: number
  readonly dragging: boolean
}

/** Binds the row swipe to the list. One listener set for every row, found
 *  from the touch's target, so a list of hundreds of rows pays for none. The
 *  page is listened to only from the time that a tray rests open, so a touch
 *  outside the list closes it and still does what it does there. */
export function bindRowSwipe(root: HTMLElement, tray: () => Tray | undefined, setTray: (next: Tray | undefined) => void, preview: (id: string, projectId?: string) => void): () => void {
  interface Gesture {
    readonly id: string
    readonly row: HTMLElement
    readonly startX: number
    readonly startY: number
    /** How far the row was already revealed when the finger landed. */
    readonly rest: number
    trayWidth: number
    /** True once the swipe has been recognised as this row's. */
    owned: boolean
    lastX: number
    lastTime: number
    velocity: number
  }
  // Read at each use: a ref runs while the list is still in its template's document.
  const page = () => root.ownerDocument
  let gesture: Gesture | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let held = false
  const cancelHold = () => {
    clearTimeout(timer)
    timer = undefined
    page().removeEventListener("scroll", cancelHold, true)
  }

  const settle = (next: Tray | undefined) => {
    setTray(next)
    if (next) page().addEventListener("touchstart", touchOutside, { capture: true, passive: true })
    else page().removeEventListener("touchstart", touchOutside, true)
  }
  /** The tray that a touch elsewhere in the list closed. It ends with that touch, because the list files its rows again
   *  then, and a row that moved during the touch would take the tap of another. */
  let closing: Tray | undefined
  const releaseClosed = () => {
    const closed = closing
    closing = undefined
    // The page acts on the tap later in this same event.
    if (closed) setTimeout(() => { if (tray() === closed) settle(undefined) }, 0)
  }
  // On capture, because a control outside the list can stop its own touch.
  const touchOutside = (event: TouchEvent) => {
    if (event.target instanceof Element && !root.contains(event.target)) settle(undefined)
  }

  const rowUnder = (target: EventTarget | null): HTMLElement | null =>
    target instanceof Element ? target.closest<HTMLElement>(".session-row") : null

  const contextMenu = (event: MouseEvent) => {
    const row = rowUnder(event.target)
    const id = row?.dataset.rowKey ?? row?.dataset.session
    if (!row || !id || row.closest(".session-row-unreadable")) return
    event.preventDefault()
    if (held || gesture?.owned) return
    held = gesture !== undefined
    cancelHold()
    gesture = undefined
    preview(row.dataset.session!, row.dataset.projectId)
  }

  const touchStart = (event: TouchEvent) => {
    cancelHold()
    held = false
    if (event.touches.length !== 1) { gesture = undefined; return }
    const touch = event.touches[0]!
    const row = rowUnder(event.target)
    const id = row?.dataset.rowKey ?? row?.dataset.session
    const open = tray()
    // A touch anywhere but the open row closes it. A tap that follows on
    // another row still selects that row.
    if (open !== undefined && open.id !== id) {
      closing = { id: open.id, reveal: 0, dragging: false }
      setTray(closing)
    }
    if (row === null || id === undefined) return
    gesture = { id, row, startX: touch.clientX, startY: touch.clientY, rest: open?.id === id ? open.reveal : 0, trayWidth: 0, owned: false, lastX: touch.clientX, lastTime: event.timeStamp, velocity: 0 }
    if (event.target instanceof Element && event.target.closest(".session-row-body") && !row.closest(".session-row-unreadable")) {
      page().addEventListener("scroll", cancelHold, true)
      timer = setTimeout(() => {
        cancelHold()
        gesture = undefined
        held = true
        preview(row.dataset.session!, row.dataset.projectId)
      }, CARD_HOLD_MS)
    }
  }
  const touchMove = (event: TouchEvent) => {
    if (held) { event.stopPropagation(); return }
    if (gesture === undefined) return
    const touch = event.touches[0]!
    const dx = touch.clientX - gesture.startX
    const dy = touch.clientY - gesture.startY
    if (!gesture.owned) {
      if (timer && cardPressMoved({ x: gesture.startX, y: gesture.startY }, { x: touch.clientX, y: touch.clientY })) cancelHold()
      if (swipeAbandoned(dx, dy)) { cancelHold(); gesture = undefined; return }
      if (!swipeRecognized(dx, dy)) return
      cancelHold()
      if (!rowSwipeOwns(dx, gesture.rest)) { gesture = undefined; return }
      // Read once the swipe is the row's: the tray's width is a layout read,
      // and paying it on every touch start would make the list wait for
      // layout before it could scroll.
      gesture.trayWidth = gesture.row.querySelector<HTMLElement>(".session-row-actions")?.offsetWidth ?? 0
      if (gesture.trayWidth === 0) { gesture = undefined; return }
      gesture.owned = true
    }
    // The screen stack listens above this list for the swipe that brings a
    // chat forward. A row that owns the touch keeps the move from it, so the
    // row and the screen never slide together.
    event.stopPropagation()
    const elapsed = event.timeStamp - gesture.lastTime
    if (elapsed > 0) gesture.velocity = (gesture.lastX - touch.clientX) / elapsed
    gesture.lastX = touch.clientX
    gesture.lastTime = event.timeStamp
    setTray({ id: gesture.id, reveal: rowReveal(dx, gesture.rest, gesture.trayWidth), dragging: true })
  }
  const touchEnd = (event: TouchEvent) => {
    cancelHold()
    releaseClosed()
    // The finger that opened the sheet now rests over its scrim.
    if (held) { held = false; event.preventDefault(); return }
    if (gesture === undefined) return
    const done = gesture
    gesture = undefined
    if (!done.owned) return
    const reveal = rowReveal(done.lastX - done.startX, done.rest, done.trayWidth)
    settle(rowSettlesOpen(reveal, done.trayWidth, done.velocity) ? { id: done.id, reveal: done.trayWidth, dragging: false } : undefined)
  }
  const touchCancel = () => {
    cancelHold()
    releaseClosed()
    held = false
    if (gesture === undefined) return
    const done = gesture
    gesture = undefined
    if (!done.owned) return
    // The browser took the touch: the row goes back to where it rested.
    settle(done.rest > 0 ? { id: done.id, reveal: done.rest, dragging: false } : undefined)
  }
  // Start and move stay passive so a scroll never waits for the main thread.
  root.addEventListener("contextmenu", contextMenu)
  root.addEventListener("touchstart", touchStart, { passive: true })
  root.addEventListener("touchmove", touchMove, { passive: true })
  root.addEventListener("touchend", touchEnd, { passive: false })
  root.addEventListener("touchcancel", touchCancel)
  return () => {
    cancelHold()
    page().removeEventListener("touchstart", touchOutside, true)
    root.removeEventListener("contextmenu", contextMenu)
    root.removeEventListener("touchstart", touchStart)
    root.removeEventListener("touchmove", touchMove)
    root.removeEventListener("touchend", touchEnd)
    root.removeEventListener("touchcancel", touchCancel)
  }
}
