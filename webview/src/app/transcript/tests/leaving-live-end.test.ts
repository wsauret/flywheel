import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"
import { layOutRows } from "../row-layout-fixture.js"

describe("a reader who leaves the live end while output arrives", () => {
  const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 1000 })
  const rowsTo = (end: number) => Array.from({ length: end }, (_, index) => text(`b${index}`))

  /** A chat of 100 pixel rows that follows its live end, which each `grow` moves down by one row. */
  function following(paging: "phone" | "browser", hasBefore: boolean) {
    const mounted = mountToolGroup(rowsTo(20))
    if (paging === "phone") mounted.readAhead(true)
    mounted.publish({ startBlockIndex: hasBefore ? 20 : 0, hasBefore })
    const page = layOutRows(mounted, { row: 100, screen: 400 })
    mounted.mutate()
    page.reported()
    const { viewport } = page
    const writes: number[] = []
    viewport.scrollTo = ({ top }) => { writes.push(top); viewport.scrollTop = top }
    let count = 20
    return {
      mounted, page, viewport, writes,
      grow() { mounted.publish({ blocks: rowsTo(++count) }); page.place(); mounted.mutate() },
      atEnd: () => page.top() === count * 100 - 400,
    }
  }

  for (const hasBefore of [true, false]) test(`a slow drag moves the rows with the finger from its first pixel, ${hasBefore ? "with" : "without"} older history`, () => {
    const { mounted, page, viewport, writes, grow } = following("phone", hasBefore)
    try {
      viewport.dispatch("touchstart", { type: "touchstart", touches: [{}] })
      let top = page.top()
      for (let moved = 0; moved < 10; moved += 1) {
        viewport.dispatch("touchmove", { type: "touchmove", touches: [{}] })
        page.scroll(top -= 2)
        grow()
        assert.equal(page.top(), top, "a new row under the finger moves nothing")
      }
      assert.equal(mounted.awayFromTail(), true)
      viewport.dispatch("touchend", { type: "touchend", touches: [] })
      assert.deepEqual(writes, [])
      viewport.dispatch("scrollend")
      grow()
      assert.equal(page.top(), top)
    } finally { mounted.dispose() }
  })

  test("a small wheel step in a browser leaves the live end", () => {
    const { mounted, page, viewport, grow } = following("browser", false)
    try {
      viewport.dispatch("wheel")
      page.scroll(1590)
      grow()
      assert.equal(page.top(), 1590)
      assert.equal(mounted.awayFromTail(), true)
    } finally { mounted.dispose() }
  })

  test("a wheel over the jump controls scrolls the transcript once, and with Ctrl leaves the zoom to the browser", () => {
    const { mounted, page, grow } = following("browser", false)
    try {
      const wheel = mounted.elements().find(node => node.properties.class === "transcript-jumps")?.properties.onWheel
      if (typeof wheel !== "function") throw new TypeError("The jump controls take no wheel input")
      let prevented = 0
      const step = { deltaY: -10, ctrlKey: false, cancelable: true, preventDefault: () => { prevented += 1 } }
      wheel({ ...step, ctrlKey: true })
      // The browser already scrolls the transcript for a wheel that it lets nobody cancel.
      wheel({ ...step, cancelable: false })
      assert.equal(page.top(), 1600)
      assert.equal(prevented, 0)
      wheel(step)
      assert.equal(prevented, 1)
      page.reported()
      grow()
      assert.equal(page.top(), 1590)
      assert.equal(mounted.awayFromTail(), true)
    } finally { mounted.dispose() }
  })

  test("a wheel step counts in the frame in which the page followed a new row", () => {
    const { mounted, page, viewport, grow } = following("browser", false)
    try {
      grow()
      viewport.dispatch("wheel")
      page.scroll(1670)
      grow()
      assert.equal(page.top(), 1670)
      assert.equal(mounted.awayFromTail(), true)
    } finally { mounted.dispose() }
  })

  for (const hasBefore of [true, false]) test(`a finger holds the rows under it, and the page follows again when it lifts, ${hasBefore ? "with" : "without"} older history`, () => {
    const { mounted, page, viewport, writes, grow, atEnd } = following("phone", hasBefore)
    try {
      const top = page.top()
      viewport.dispatch("touchstart", { type: "touchstart", touches: [{}] })
      grow()
      page.reported()
      // The rows move with the finger before the browser reports the scroll.
      viewport.scrollTop -= 2
      grow()
      assert.equal(page.top(), top - 2)
      viewport.scrollTop += 2
      page.reported()
      assert.equal(page.top(), top)
      assert.deepEqual(writes, [])
      viewport.dispatch("touchend", { type: "touchend", touches: [] })
      viewport.dispatch("scrollend")
      assert.equal(atEnd(), true)
      assert.equal(mounted.awayFromTail(), false)
      grow()
      assert.equal(atEnd(), true)
    } finally { mounted.dispose() }
  })

  test("a pull past the live end keeps following as it springs back", () => {
    const { mounted, page, viewport, grow, atEnd } = following("phone", true)
    try {
      let bounce = 0
      const offset = Object.getOwnPropertyDescriptor(viewport, "scrollTop")!
      Object.defineProperty(viewport, "scrollTop", { ...offset, get: () => Number(offset.get?.call(viewport)) + bounce })
      viewport.dispatch("touchstart", { type: "touchstart", touches: [{}] })
      viewport.dispatch("touchmove", { type: "touchmove", touches: [{}] })
      bounce = 60
      page.reported()
      grow()
      viewport.dispatch("touchmove", { type: "touchmove", touches: [{}] })
      viewport.dispatch("touchend", { type: "touchend", touches: [] })
      for (bounce of [30, 0]) page.reported()
      assert.equal(mounted.awayFromTail(), false)
      viewport.dispatch("scrollend")
      assert.equal(atEnd(), true)
    } finally { mounted.dispose() }
  })
  test("rows that shrink under a follower who touched the page keep it at the live end", () => {
    const { mounted, page, viewport, grow, atEnd } = following("browser", false)
    try {
      viewport.dispatch("pointerdown")
      page.grow("text:b3", -60)
      page.reported()
      assert.equal(mounted.awayFromTail(), false)
      page.grow("text:b3", 60)
      grow()
      assert.equal(atEnd(), true)
    } finally { mounted.dispose() }
  })

  /** The status row collapses, which cuts the offset, and the question card then takes more room than the message box. */
  const cardArrives = ({ page }: ReturnType<typeof following>) => {
    page.grow("text:b3", -20)
    page.top()
    page.grow("text:b4", 160)
  }

  for (const pressed of [false, true]) test(`a question card that arrives while the status row collapses keeps a follower at the live end${pressed ? " after a press" : ""}`, () => {
    const chat = following("browser", false)
    const { mounted, page, viewport } = chat
    try {
      if (pressed) viewport.dispatch("pointerdown")
      cardArrives(chat)
      mounted.publishComposerHeight()
      page.reported()
      assert.equal(mounted.awayFromTail(), false)
      assert.equal(page.top(), 1740)
    } finally { mounted.dispose() }
  })

  test("a question card moves nothing for a reader who left the live end", () => {
    const chat = following("browser", false)
    const { mounted, page, viewport } = chat
    try {
      viewport.dispatch("wheel")
      page.scroll(1000)
      page.grow("text:b18", -20)
      page.grow("text:b19", 160)
      mounted.publishComposerHeight()
      page.reported()
      assert.equal(mounted.awayFromTail(), true)
      assert.equal(page.top(), 1000)
    } finally { mounted.dispose() }
  })
})
