import { expect, test } from "bun:test"

import { bindImagePinch } from "./image-zoom.js"

type Finger = readonly [x: number, y: number]

/** The viewer's layout: a 300 by 500 viewport at (10, 50) over an image that
 *  is 300 by 200 at zoom 1, centered while it is smaller than the viewport
 *  and scrolled within its own size while it is larger. */
function viewer() {
  const area = { left: 10, top: 50, width: 300, height: 500 }
  const dialog = new EventTarget()
  const scroll = { left: 0, top: 0 }
  let zoom = 1
  const size = () => ({ width: 300 * zoom, height: 200 * zoom })
  const within = (value: number, most: number) => Math.max(0, Math.min(value, most))
  const settle = (left: number, top: number) => {
    scroll.left = within(left, size().width - area.width)
    scroll.top = within(top, size().height - area.height)
  }
  const rect = () => {
    const { width, height } = size()
    return new DOMRectFixture(
      area.left + Math.max(0, (area.width - width) / 2) - scroll.left,
      area.top + Math.max(0, (area.height - height) / 2) - scroll.top,
      width, height,
    )
  }
  const setZoom = (next: number) => { zoom = next; settle(scroll.left, scroll.top) }
  bindImagePinch(dialog, {
    viewport: { scrollBy: (options?: ScrollToOptions | number) => { if (typeof options === "object") settle(scroll.left + (options.left ?? 0), scroll.top + (options.top ?? 0)) } },
    image: { getBoundingClientRect: rect },
    zoom: () => zoom,
    setZoom,
  })
  // An event leaves for the ancestors after the dialog's last listener.
  let escaped = true
  dialog.addEventListener("touchstart", (event) => { escaped = !event.cancelBubble })
  return {
    escaped: () => escaped,
    zoom: () => zoom,
    setZoom,
    /** The point of the image at a point of the screen, as fractions of its size. */
    imagePoint: ([x, y]: Finger) => { const { left, top, width, height } = rect(); return [(x - left) / width, (y - top) / height] as const },
    touch(type: "touchstart" | "touchmove" | "touchend" | "touchcancel", ...fingers: readonly Finger[]) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, "touches", { value: fingers.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY })) })
      dialog.dispatchEvent(event)
      return event
    },
  }
}

class DOMRectFixture implements DOMRect {
  constructor(readonly x: number, readonly y: number, readonly width: number, readonly height: number) {}
  get left() { return this.x }
  get top() { return this.y }
  get right() { return this.x + this.width }
  get bottom() { return this.y + this.height }
  toJSON() { return {} }
}

function expectPoint(actual: readonly [number, number], expected: readonly [number, number]) {
  expect(actual[0]).toBeCloseTo(expected[0], 6)
  expect(actual[1]).toBeCloseTo(expected[1], 6)
}

test("a pinch zooms by the spread of the fingers and keeps the image point under their moving midpoint", () => {
  const h = viewer()
  h.setZoom(4)
  const held = h.imagePoint([160, 250])
  h.touch("touchstart", [110, 250])
  h.touch("touchstart", [110, 250], [210, 250])
  h.touch("touchmove", [60, 250], [260, 250])
  expect(h.zoom()).toBeCloseTo(8, 6)
  expectPoint(h.imagePoint([160, 250]), held)
  // The same spread at another place pans.
  h.touch("touchmove", [40, 280], [240, 280])
  expect(h.zoom()).toBeCloseTo(8, 6)
  expectPoint(h.imagePoint([140, 280]), held)
})

test("a pinch stays in the range of the zoom buttons", () => {
  const h = viewer()
  h.touch("touchstart", [150, 250], [160, 250])
  h.touch("touchmove", [10, 250], [310, 250])
  expect(h.zoom()).toBe(16)
  h.touch("touchend")
  h.touch("touchstart", [10, 250], [310, 250])
  h.touch("touchmove", [159, 250], [160, 250])
  expect(h.zoom()).toBe(0.25)
})

test("one finger keeps its native scroll, and two fingers never zoom the page", () => {
  const h = viewer()
  h.touch("touchstart", [100, 250])
  expect(h.touch("touchmove", [140, 250]).defaultPrevented).toBe(false)
  expect(h.touch("touchend").defaultPrevented).toBe(false)
  expect(h.zoom()).toBe(1)
  h.touch("touchstart", [100, 250], [200, 250])
  expect(h.touch("touchmove", [90, 250], [210, 250]).defaultPrevented).toBe(true)
})

test("lifting one finger ends the pinch, and a finger added again starts from the zoom it left", () => {
  const h = viewer()
  h.touch("touchstart", [100, 250], [200, 250])
  h.touch("touchmove", [50, 250], [250, 250])
  h.touch("touchend", [50, 250])
  expect(h.touch("touchmove", [90, 250]).defaultPrevented).toBe(false)
  expect(h.zoom()).toBeCloseTo(2, 6)
  h.touch("touchstart", [90, 250], [140, 250])
  h.touch("touchmove", [90, 250], [190, 250])
  expect(h.zoom()).toBeCloseTo(4, 6)
})

test("no finger of a pinch leaves a tap behind, and the next tap is native again", () => {
  const h = viewer()
  h.touch("touchstart", [100, 250])
  h.touch("touchstart", [100, 250], [200, 250])
  expect(h.touch("touchend", [100, 250]).defaultPrevented).toBe(true)
  expect(h.touch("touchend").defaultPrevented).toBe(true)
  h.touch("touchstart", [100, 250])
  expect(h.touch("touchend").defaultPrevented).toBe(false)
})

test("the gestures around the viewer never see its touches start", () => {
  const h = viewer()
  h.touch("touchstart", [100, 250])
  expect(h.escaped()).toBe(false)
  h.touch("touchstart", [100, 250], [200, 250])
  expect(h.escaped()).toBe(false)
})
