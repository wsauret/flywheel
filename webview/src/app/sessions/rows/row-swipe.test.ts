import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { bindRowSwipe, rowReveal, rowSettlesOpen, rowSwipeOwns, type Tray } from "./row-swipe.js"

describe("row reveal", () => {
  test("dragging opens and closes by the distance moved without passing the closed edge", () => {
    assert.equal(rowReveal(-40, 0, 120), 40)
    assert.equal(rowReveal(50, 120, 120), 70)
    assert.equal(rowReveal(200, 120, 120), 0)
  })
  test("travel past the tray resists rather than stopping", () => {
    const past = rowReveal(-220, 0, 120)
    assert.ok(past > 120)
    assert.ok(past < 220)
  })
})

describe("row swipe ownership", () => {
  test("a closed row takes only a leftward swipe, an open row can close", () => {
    assert.equal(rowSwipeOwns(-12, 0), true)
    assert.equal(rowSwipeOwns(12, 0), false)
    assert.equal(rowSwipeOwns(12, 120), true)
  })
})

describe("row settling", () => {
  test("a slow drag settles by where it stopped", () => {
    assert.equal(rowSettlesOpen(60, 120, 0), true)
    assert.equal(rowSettlesOpen(59, 120, 0), false)
  })
  test("a quick flick settles the way it went", () => {
    assert.equal(rowSettlesOpen(20, 120, 0.3), true)
    assert.equal(rowSettlesOpen(110, 120, -0.3), false)
  })
})

/** A node with the few parts of the page that the binding reads. */
class TouchNode extends EventTarget {
  readonly dataset = { session: "" }
  readonly offsetWidth = 120
  constructor(readonly parent?: TouchNode, public ownerDocument: TouchPage = parent?.ownerDocument ?? new TouchPage()) { super() }
  closest(selector: string): TouchNode | null { return selector === ".session-row" && this.dataset.session ? this : null }
  querySelector() { return this }
  contains(node: TouchNode | undefined): boolean { return node !== undefined && (node === this || this.contains(node.parent)) }
}

class TouchPage extends EventTarget {
  readonly starts = new Set<unknown>()
  readonly options: unknown[] = []
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    super.addEventListener(...args)
    if (args[0] !== "touchstart") return
    this.starts.add(args[1])
    this.options.push(args[2])
  }
  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
    super.removeEventListener(...args)
    if (args[0] === "touchstart") this.starts.delete(args[1])
  }
}

function mountSwipe() {
  const element = Object.getOwnPropertyDescriptor(globalThis, "Element")
  Object.defineProperty(globalThis, "Element", { value: TouchNode, configurable: true })
  const page = new TouchNode()
  const list = new TouchNode(page)
  const row = new TouchNode(list)
  row.dataset.session = "open"
  const other = new TouchNode(list)
  other.dataset.session = "other"
  const search = new TouchNode(page)
  let tray: Tray | undefined
  let writes = 0
  // A ref runs while its node is still in the document of its template.
  list.ownerDocument = new TouchPage()
  // oxlint-disable-next-line typescript/consistent-type-assertions, anti-slop/no-chained-type-assertions -- boundary: the binding takes a full HTMLElement, and bun test has no DOM; TouchNode supplies each part that the binding reads.
  const unbind = bindRowSwipe(list as unknown as HTMLElement, () => tray, next => { tray = next; writes++ }, () => {})
  list.ownerDocument = page.ownerDocument
  /** Capture on the page runs first, then the list hears a touch inside it. */
  const touch = (type: string, target: TouchNode, x: number, time: number) => {
    const owners = list.contains(target) ? [page.ownerDocument, list] : [page.ownerDocument]
    for (const owner of owners) {
      const event = new Event(type, { cancelable: true })
      Object.defineProperties(event, { target: { value: target }, touches: { value: type === "touchend" ? [] : [{ clientX: x, clientY: 100 }] }, timeStamp: { value: time } })
      owner.dispatchEvent(event)
    }
  }
  return {
    row, other, search, touch, unbind, document: page.ownerDocument,
    tray: () => tray, writes: () => writes, dismiss: () => { tray = undefined },
    swipeOpen() {
      touch("touchstart", row, 300, 0)
      touch("touchmove", row, 180, 400)
      touch("touchend", row, 180, 400)
      assert.deepEqual(tray, { id: "open", reveal: 120, dragging: false })
    },
    [Symbol.dispose]() {
      unbind()
      if (element) Object.defineProperty(globalThis, "Element", element)
      else Reflect.deleteProperty(globalThis, "Element")
    },
  }
}

describe("a touch outside the list", () => {
  test("closes the open tray, and a touch on the open row does not", () => {
    using swipe = mountSwipe()
    swipe.swipeOpen()
    swipe.touch("touchstart", swipe.row, 100, 1000)
    swipe.touch("touchend", swipe.row, 100, 1050)
    assert.equal(swipe.tray()?.reveal, 120)
    swipe.touch("touchstart", swipe.search, 100, 2000)
    assert.equal(swipe.tray(), undefined)
  })
  test("costs nothing while no tray is open", () => {
    using swipe = mountSwipe()
    assert.equal(swipe.document.starts.size, 0)
    swipe.touch("touchstart", swipe.search, 100, 0)
    assert.equal(swipe.writes(), 0)
    swipe.swipeOpen()
    assert.equal(swipe.document.starts.size, 1)
    assert.deepEqual(swipe.document.options, [{ capture: true, passive: true }])
    swipe.touch("touchstart", swipe.search, 100, 1000)
    assert.equal(swipe.document.starts.size, 0)
    // A row action closes the tray without the binding, so the next touch outside ends the listener.
    swipe.swipeOpen()
    swipe.dismiss()
    swipe.touch("touchstart", swipe.search, 100, 2000)
    assert.equal(swipe.document.starts.size, 0)
  })
  test("on another row closes the tray in sight at once and ends it after the tap", async () => {
    using swipe = mountSwipe()
    swipe.swipeOpen()
    swipe.touch("touchstart", swipe.other, 100, 1000)
    assert.deepEqual(swipe.tray(), { id: "open", reveal: 0, dragging: false }, "the rows keep their places under the finger")
    swipe.touch("touchend", swipe.other, 100, 1050)
    assert.notEqual(swipe.tray(), undefined, "the page acts on the tap later in the same event")
    await Bun.sleep(1)
    assert.equal(swipe.tray(), undefined)
    assert.equal(swipe.document.starts.size, 0)
  })
  test("reaches nothing after the list goes away", () => {
    using swipe = mountSwipe()
    swipe.swipeOpen()
    swipe.unbind()
    const writes = swipe.writes()
    assert.equal(swipe.document.starts.size, 0)
    swipe.touch("touchstart", swipe.search, 100, 1000)
    assert.equal(swipe.writes(), writes)
  })
})