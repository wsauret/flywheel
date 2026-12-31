import assert from "node:assert/strict"

import type { mountToolGroup } from "./render-ownership-loader-fixture.js"

type Mounted = ReturnType<typeof mountToolGroup>
type RowNode = ReturnType<Mounted["rows"]>[number]["node"]

/** Lays the rows of a mounted transcript out as a browser does. They stack
 *  `row` pixels high and `gap` apart between the margins of their content.
 *  The content bounds the scroll offset, which counts down from the last row
 *  (zero or less) while the scroller has the class `from-end`. */
export function layOutRows(mounted: Mounted, { row, gap = 0, screen }: { readonly row: number; readonly gap?: number; readonly screen: number }) {
  const viewport = mounted.viewport()
  assert.ok(viewport)
  const pitch = row + gap
  const content = () => mounted.elements().find(node => node.properties.class === "transcript-content")
  const margin = (side: "top" | "bottom") => Number(String(content()?.properties[`style:margin-${side}`] ?? "0").replace("px", ""))
  const fromEnd = () => String(viewport.properties.class).split(" ").includes("from-end")
  /** The rendered rows as they were last placed. */
  let order = new Map<RowNode, { readonly index: number; readonly id: string }>()
  const grown = new Map<string, number>()
  let offset = 0
  let measures = 0
  /** How much the first `count` rows are taller than they were. */
  const extra = (count: number) => grown.size === 0 ? 0 : order.values().take(count).reduce((sum, { id }) => sum + (grown.get(id) ?? 0), 0)
  const height = () => Math.max(screen, order.size * pitch + extra(order.size) + margin("top") + margin("bottom"))
  const bounded = (next: number) => {
    const range = height() - screen
    return fromEnd() ? Math.max(-range, Math.min(next, 0)) : Math.max(0, Math.min(next, range))
  }
  /** How far the top of the screen is below the top of the first row. */
  const top = () => (fromEnd() ? height() - screen : 0) + viewport.scrollTop - margin("top")
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, value: screen },
    scrollHeight: { configurable: true, get: height },
    scrollTop: { configurable: true, get: () => (offset = bounded(offset)), set: (next: number) => { offset = bounded(next) } },
  })
  viewport.properties.rectHeight = screen
  const rectOf = (node: RowNode) => {
    measures += 1
    const index = order.get(node)?.index ?? 0
    const rowTop = index * pitch + extra(index) - top()
    const tall = row + extra(index + 1) - extra(index)
    return { top: rowTop, bottom: rowTop + tall, height: tall, width: 100, left: 0, right: 100 }
  }
  /** Gives each rendered row its place in the stack. */
  const place = () => {
    order = new Map(mounted.rows().map(({ id, node }, index) => [node, { index, id }]))
    for (const node of order.keys()) Object.assign(node, { getBoundingClientRect: () => rectOf(node) })
  }
  const reported = () => {
    const onScroll = viewport.properties.onScroll
    if (typeof onScroll !== "function") throw new TypeError("Missing scroll handler")
    onScroll()
  }
  place()
  return {
    viewport,
    top,
    place,
    /** The row `id` takes `by` more pixels, as when a font lands, which mutates nothing. */
    grow(id: string, by: number) { grown.set(id, (grown.get(id) ?? 0) + by) },
    /** The scroller reports a scroll. */
    reported,
    measures: () => measures,
    /** The reader scrolls until the top of the screen is `next` below the first row. */
    scroll(next: number) {
      viewport.scrollTop += next - top()
      reported()
    },
    /** The id of the row at the top of the screen, and how far it is above it. */
    shows: () => {
      const first = mounted.rows().find(({ node }) => rectOf(node).top + pitch > 0)
      return `${first?.id}-${first === undefined ? 0 : -rectOf(first.node).top}`
    },
  }
}
