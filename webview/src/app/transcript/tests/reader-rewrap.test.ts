import assert from "node:assert/strict"
import { test } from "node:test"

import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { nodes } from "../../../test-support/render-ownership-host-fixture.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"

const LINE = 20
const CHARACTER = 10
const SCREEN = 400
/** The column of text grows no wider than this, and a pane from 960 pixels gives a row no room above its text. */
const MEASURE = 740
const ROOM = 14

/** A chat of one-line rows around a message of `length` characters, laid out as a browser wraps text. */
function wrapped(length: number) {
  const text = (id: string, content = id): FrontendOutputBlock => ({ kind: "userMessage", id, content, timestamp: 1000, pending: false, injected: false })
  const mounted = mountToolGroup([text("before"), text("long", "x".repeat(length)), ...Array.from({ length: 30 }, (_, index) => text(`after${index}`))])
  const viewport = mounted.viewport()
  assert.ok(viewport)
  type Node = NonNullable<typeof viewport>
  let width = 800
  let measuredText = 0
  const rows = () => mounted.rows().map(({ node }) => node)
  const textOf = (row: Node) => nodes(row).find((node) => node.nodeType === 3 && node.parent?.properties.class === "user-text")
  const perLine = (row: Node) => Math.floor(Number(String(row.properties["style:width"] ?? Math.min(width, MEASURE)).replace("px", "")) / CHARACTER)
  const room = () => width < 960 ? ROOM : 0
  const heightOf = (row: Node) => room() + Math.ceil((textOf(row)?.textContent.length ?? 1) / perLine(row)) * LINE
  const topOf = (row: Node) => rows().slice(0, rows().indexOf(row)).reduce((sum, above) => sum + heightOf(above), 0) - viewport.scrollTop
  const rect = (top: number, height: number, wide = 0) => ({ top, bottom: top + height, height, width: wide, left: 0, right: wide })
  let offset = 0
  const range = () => rows().reduce((sum, row) => sum + heightOf(row), 0) - SCREEN
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, value: SCREEN },
    scrollHeight: { configurable: true, get: () => range() + SCREEN },
    scrollTop: { configurable: true, get: () => (offset = Math.max(0, Math.min(offset, range()))), set: (next: number) => { offset = next } },
  })
  for (const row of rows()) Object.assign(row, { getBoundingClientRect: () => rect(topOf(row), heightOf(row), perLine(row) * CHARACTER) })
  const page = viewport.ownerDocument
  const { createRange } = page
  page.createRange = () => {
    const made = createRange()
    return Object.assign(made, { getBoundingClientRect() {
      measuredText += 1
      const row = rows().find((candidate) => candidate.contains(made.startContainer ?? null))
      if (row === undefined || made.startContainer !== textOf(row)) return rect(0, 0)
      const [first, last] = [made.startOffset, made.endOffset - 1].map((at) => Math.floor(at / perLine(row)))
      return rect(topOf(row) + room() + first! * LINE, (last! - first! + 1) * LINE)
    } })
  }
  Object.assign(viewport, { getBoundingClientRect: () => rect(0, SCREEN, width) })
  const reported = () => {
    const { onScroll } = viewport.properties
    if (typeof onScroll !== "function") throw new TypeError("Missing scroll handler")
    onScroll()
  }
  const long = rows()[1]!
  return {
    mounted, reported,
    measuredText: () => measuredText,
    /** The reader scrolls up from the end to the line that holds character `at` of the message, `cut` pixels of it above the edge. */
    read(at: number, cut: number) {
      viewport.scrollTop = range()
      reported()
      viewport.dispatch("wheel")
      viewport.scrollTop += topOf(long) + room() + Math.floor(at / perLine(long)) * LINE + cut
      reported()
    },
    end() { viewport.scrollTop = range(); reported() },
    atEnd: () => viewport.scrollTop === range(),
    /** The pane takes another width, and the browser reports the scroll that this caused. */
    resize(next: number) { width = next; mounted.resize(); reported() },
    /** Whether the line at the top edge holds character `at`, and how much of the line is above the edge. */
    shows(at: number) {
      const into = -topOf(long) - room()
      const line = Math.floor(into / LINE)
      return { holds: Math.floor(at / perLine(long)) === line, cut: into - line * LINE }
    },
    dispose() { page.createRange = createRange; mounted.dispose() },
  }
}

// Each place is the first character of a line at the width that the reader read it at.
for (const place of [2368, 9620]) test(`the text at the top edge stays there while the pane is dragged narrow and wide again, from character ${place} of one message (PI-INTERACTION-098, PI-INTERACTION-315)`, () => {
  const page = wrapped(17_800)
  try {
    page.read(place, 7)
    assert.deepEqual(page.shows(place), { holds: true, cut: 7 })
    page.mounted.mutate()
    assert.equal(page.measuredText(), 0, "a scroll and a delta measure no text")
    for (const width of [790, 730, 610, 470, 330, 470, 960, 1200, 730, 800]) {
      page.resize(width)
      page.mounted.mutate()
      assert.deepEqual(page.shows(place), { holds: true, cut: 7 }, `at ${width} pixels`)
    }
    for (const [at, width] of [[3996, 1200], [5032, 700], [5950, 1100]] as const) {
      page.read(at, 3)
      page.resize(width)
      assert.deepEqual(page.shows(at), { holds: true, cut: 3 }, "the reader who moved has a new line")
    }
  } finally { page.dispose() }
})

test("a reader who follows the live end stays there when the pane takes another width", () => {
  const page = wrapped(17_800)
  try {
    page.end()
    for (const width of [400, 800]) {
      page.resize(width)
      assert.equal(page.atEnd(), true)
    }
    assert.equal(page.measuredText(), 0)
  } finally { page.dispose() }
})
