/** The zoom range of the image viewer, as multiples of the fitted size. */
export const IMAGE_ZOOM = { min: 0.25, max: 16 } as const

export const clampZoom = (zoom: number): number => Math.min(IMAGE_ZOOM.max, Math.max(IMAGE_ZOOM.min, zoom))

/** The spread and the midpoint of the first two fingers, or nothing for fewer. */
function fingersOf({ touches: [first, second] }: TouchEvent) {
  if (first === undefined || second === undefined) return undefined
  return {
    spread: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY),
    x: (first.clientX + second.clientX) / 2,
    y: (first.clientY + second.clientY) / 2,
  }
}

/** Makes two fingers anywhere on the viewer's dialog zoom its image. The
 *  point of the image between the fingers stays between them, so moving both
 *  fingers pans. One finger keeps the native scroll. `setZoom` must resize
 *  the image before it returns. The listeners live as long as the dialog.
 *
 *  The client around the dialog follows the first finger of a touch, so it
 *  would read a pinch as a swipe back out of the chat. The dialog therefore
 *  keeps every touchstart from its ancestors. */
export function bindImagePinch(dialog: Pick<HTMLElement, "addEventListener">, { viewport, image, zoom, setZoom }: {
  readonly viewport: Pick<HTMLElement, "scrollBy">
  readonly image: Pick<HTMLElement, "getBoundingClientRect">
  readonly zoom: () => number
  readonly setZoom: (zoom: number) => void
}): void {
  /** The zoom for each pixel of spread, and the held point as fractions of the image. */
  let pinch: { readonly zoomPerPixel: number; readonly x: number; readonly y: number } | undefined
  /** Whether this touch had two fingers at any time. */
  let pinched = false
  const hold = (event: TouchEvent) => {
    pinch = undefined
    const fingers = fingersOf(event)
    if (fingers === undefined) return
    const rect = image.getBoundingClientRect()
    pinched = true
    pinch = { zoomPerPixel: zoom() / fingers.spread, x: (fingers.x - rect.left) / rect.width, y: (fingers.y - rect.top) / rect.height }
  }
  const start = (event: TouchEvent) => {
    event.stopPropagation()
    if (event.touches.length === 1) pinched = false
    hold(event)
  }
  const move = (event: TouchEvent) => {
    const fingers = fingersOf(event)
    if (pinch === undefined || fingers === undefined) return
    event.preventDefault()
    setZoom(clampZoom(pinch.zoomPerPixel * fingers.spread))
    const rect = image.getBoundingClientRect()
    viewport.scrollBy({ left: rect.left + pinch.x * rect.width - fingers.x, top: rect.top + pinch.y * rect.height - fingers.y, behavior: "instant" })
  }
  const lift = (event: TouchEvent) => {
    // A finger of a pinch can rest on a button. Lifting it is not a tap.
    if (pinched) event.preventDefault()
    hold(event)
  }
  dialog.addEventListener("touchstart", start, { passive: true })
  dialog.addEventListener("touchmove", move, { passive: false })
  dialog.addEventListener("touchend", lift, { passive: false })
  dialog.addEventListener("touchcancel", lift)
}
