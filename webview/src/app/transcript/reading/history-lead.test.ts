import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"
import { layOutRows } from "../row-layout-fixture.js"

describe("a phone chat that reads its history ahead", () => {
  const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 1000 })
  const tail = [text("c"), text("d")]
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
  /** Lays the rows out 40 pixels apart in a 791 pixel reading area. */
  const paint = (mounted: ReturnType<typeof mountToolGroup>, scrollHeight: number) => {
    const viewport = mounted.viewport()
    assert.ok(viewport)
    viewport.clientHeight = 791
    viewport.scrollHeight = scrollHeight
    for (const [index, row] of mounted.rows().entries()) {
      row.node.properties.rectTop = index * 40
      row.node.properties.rectHeight = 40
    }
    return viewport
  }

  test("a window too short to scroll fills with no scroll and no control until a page is refused", async () => {
    for (const readAhead of [true, false]) {
      const mounted = mountToolGroup(tail)
      try {
        if (readAhead) mounted.readAhead(true)
        mounted.publish({ startBlockIndex: 2, hasBefore: true })
        paint(mounted, 791)
        mounted.mutate()
        assert.equal(mounted.pageRequests(), readAhead ? 1 : 0, `read ahead ${readAhead}`)
        assert.equal(mounted.loadControl() !== undefined, !readAhead, `read ahead ${readAhead}: the control shows only without read ahead`)
        if (!readAhead) continue
        mounted.publish({ blocks: [text("b"), ...tail], startBlockIndex: 1 })
        mounted.frame()
        mounted.settlePage(true)
        await settle()
        paint(mounted, 791)
        mounted.mutate()
        assert.equal(mounted.pageRequests(), 2, "the next page follows the first with no input")
        mounted.settlePage(false)
        await settle()
        mounted.mutate()
        assert.equal(mounted.pageRequests(), 2, "a refused page is not asked for again")
        const control = mounted.loadControl()
        assert.ok(control, "only a refused page shows the control")
        const click = control.properties.onClick
        if (typeof click !== "function") throw new TypeError("Missing load control")
        click()
        assert.equal(mounted.pageRequests(), 3)
        assert.equal(mounted.awayFromTail(), false, "retrying a short page does not leave the live end")
      } finally { mounted.dispose() }
    }
  })

  test("each page button keeps its node and its label from the press until its page lands, and only it says that it is busy", async () => {
    for (const direction of ["older", "newer"] as const) {
      const mounted = mountToolGroup(tail)
      try {
        const older = direction === "older"
        const button = () => older ? mounted.loadControl() : mounted.laterControl()
        mounted.readAhead(true)
        mounted.publish(older ? { startBlockIndex: 2, hasBefore: true } : { hasBefore: false, hasNewer: true, atTail: false })
        paint(mounted, 791)
        mounted.mutate()
        if (older) mounted.settlePage(false)
        else mounted.settleNewer(false)
        await settle()
        const pressed = button()
        const label = older ? "Load earlier messages" : "Load later messages"
        assert.deepEqual([pressed?.textContent, pressed?.properties["aria-busy"]], [label, undefined])
        const click = pressed?.properties.onClick
        if (typeof click !== "function") throw new TypeError(`Missing ${label}`)
        click()
        mounted.loading(older ? "newer" : "older")
        assert.equal(button()?.properties["aria-busy"], undefined, "the other direction loads")
        mounted.loading(direction)
        assert.ok(button() === pressed)
        assert.deepEqual([pressed?.textContent, pressed?.properties["aria-busy"]], [label, true])
        mounted.loading(undefined)
        assert.ok(button() === pressed)
        assert.equal(pressed?.properties["aria-busy"], undefined)
      } finally { mounted.dispose() }
    }
  })

  test("a page interrupted by recovery cannot block the same rows after reactivation", async () => {
    const mounted = mountToolGroup(tail)
    try {
      mounted.readAhead(true)
      mounted.publish({ startBlockIndex: 4, hasBefore: true })
      paint(mounted, 791)
      mounted.mutate()
      assert.equal(mounted.pageRequests(), 1)
      mounted.publish({ windowCurrent: false })
      mounted.settlePage(false)
      await settle()
      mounted.mutate()
      assert.equal(mounted.pageRequests(), 1)
      mounted.publish({ windowCurrent: true, windowGeneration: 1, blocks: [...tail] })
      mounted.mutate()
      assert.equal(mounted.pageRequests(), 2)
      assert.equal(mounted.loadControl(), undefined)
      mounted.readAhead(false)
      mounted.readAhead(true)
      mounted.mutate()
      assert.equal(mounted.pageRequests(), 3, "a return resumes before the abandoned page settles")
      mounted.settlePage(false)
      await settle()
      assert.equal(mounted.loadControl(), undefined, "a late refusal cannot block the new showing")
    } finally { mounted.dispose() }
  })

  test("an unscrollable beginning prepares the next rows and offers an explicit retry after failure", async () => {
    const mounted = mountToolGroup(tail)
    try {
      mounted.readAhead(true)
      mounted.publish({ hasBefore: false, hasNewer: true, atTail: false })
      paint(mounted, 791)
      mounted.mutate()
      assert.equal(mounted.newerRequests(), 1)
      assert.equal(mounted.laterControl(), undefined)
      mounted.settleNewer(false)
      await settle()
      mounted.mutate()
      assert.equal(mounted.newerRequests(), 1, "an exhausted read must not spin")
      const click = mounted.laterControl()?.properties.onClick
      if (typeof click !== "function") throw new TypeError("Missing retry for later messages")
      click()
      assert.equal(mounted.newerRequests(), 2)
      const row = mounted.rows()[0]?.node
      mounted.publish({ blocks: [...tail, text("e")], hasNewer: false, atTail: true })
      mounted.settleNewer(true)
      await settle()
      assert.equal(mounted.laterControl(), undefined)
      assert.equal(mounted.rows()[0]?.node, row)
    } finally { mounted.dispose() }
  })

  test("a swipe can reverse the lead at a clamped edge without any scroll event", async () => {
    const mounted = mountToolGroup(tail)
    try {
      mounted.readAhead(true)
      mounted.publish({ startBlockIndex: 10, hasBefore: true, hasNewer: true, atTail: false })
      const viewport = paint(mounted, 791)
      viewport.scrollTop = 0
      mounted.mutate()
      assert.equal(mounted.pageRequests(), 1)
      viewport.dispatch("touchstart", { touches: [{ clientX: 40, clientY: 400 }] })
      viewport.dispatch("touchmove", { touches: [{ clientX: 40, clientY: 300 }] })
      assert.equal(mounted.newerRequests(), 1)
      viewport.dispatch("touchend", { touches: [] })
      mounted.settleNewer(false)
      mounted.settlePage(false)
      await settle()
      assert.ok(mounted.laterControl())
    } finally { mounted.dispose() }
  })

  test("a following reader protects the prepared screens above the live end", async () => {
    const rows = Array.from({ length: 52 }, (_, i) => text(String(i)))
    const mounted = mountToolGroup(rows)
    try {
      mounted.readAhead(true)
      const viewport = paint(mounted, 5200)
      viewport.properties.rectHeight = 791
      viewport.scrollTop = 4409
      for (const [index, row] of mounted.rows().entries()) {
        row.node.properties.rectTop = index * 100 - 4409
        row.node.properties.rectHeight = 100
      }
      mounted.mutate()
      assert.equal(mounted.memory()?.reader?.following, true)
      assert.equal(mounted.memory()?.reader?.nearby?.[0], "text:12")
    } finally { mounted.dispose() }
  })

  test("pages only toward the edge the reader moves to, and a page moves no row under them", async () => {
    const rowsFrom = (start: number, end: number) => Array.from({ length: end - start }, (_, index) => text(`b${start + index}`))
    const mounted = mountToolGroup(rowsFrom(10, 30))
    try {
      mounted.readAhead(true)
      mounted.publish({ startBlockIndex: 10, hasBefore: false, hasNewer: true, atTail: false })
      const page = layOutRows(mounted, { row: 100, screen: 400 })
      const paintRows = () => { page.place(); mounted.mutate() }
      // The open's own scroll to the live end lands first.
      await settle()
      page.scroll(500)
      page.scroll(300)
      assert.equal(mounted.awayFromTail(), true)
      assert.equal(mounted.newerRequests(), 0, "a reader moving up loads nothing below, though the bottom is within the lead")
      mounted.publish({ hasBefore: true })
      paintRows()
      assert.equal(mounted.pageRequests(), 1)
      mounted.publish({ blocks: rowsFrom(8, 30), startBlockIndex: 8 })
      mounted.settlePage(true)
      await settle()
      paintRows()
      assert.equal(page.shows(), "text:b13-0")
      page.reported()
      assert.equal(mounted.newerRequests(), 0, "the page is not the reader moving down")
      assert.equal(mounted.pageRequests(), 2)
      page.scroll(1300)
      assert.equal(mounted.newerRequests(), 1, "a reader moving down loads the next page below")
      assert.equal(mounted.pageRequests(), 2)
      mounted.publish({ blocks: rowsFrom(8, 31) })
      paintRows()
      assert.equal(page.shows(), "text:b21-0")
      mounted.settleNewer(true)
      await settle()
      assert.equal(mounted.newerRequests(), 2, "a folded page painted before its read settled did not fill the lead")
      mounted.readAhead(false)
      mounted.settleNewer(true)
      await settle()
      assert.equal(mounted.newerRequests(), 2, "a hidden chat stops")
    } finally { mounted.dispose() }
  })
})
