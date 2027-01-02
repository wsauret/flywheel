/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../../helpers/tui-render.js"
import { batch, createSignal } from "solid-js"
import { createTextAttributes, ScrollBoxRenderable, type Renderable } from "@opentui/core"
import flywheelTheme from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { ModalSelect } from "../../../../../../src/tui/components/modal/select/modal-select.js"
import { flattenWithCategories } from "../../../../../../src/tui/components/modal/select/modal-select-helpers.js"
import type { ModalSelectOption, FilteredResult } from "../../../../../../src/tui/components/modal/select/modal-select-types.js"
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { ModalFrame } from "../../../../../../src/tui/components/modal/modal-frame.js"

const theme = resolveTheme(flywheelTheme, "dark")

function option(id: string): ModalSelectOption<string> {
  return { id, title: id, value: id, footer: "hint" }
}

const ids = (count: number) => Array.from({ length: count }, (_, index) => `row-${index}.`)
const resultOf = (list: readonly string[], category?: (id: string) => string) =>
  flattenWithCategories(list.map((id) => ({ id, title: id, value: id, ...(category ? { category: category(id) } : {}) })), true)

/** An 8-line list whose rows, highlight and height the test publishes. */
async function mountList(initial: FilteredResult<string> = resultOf(ids(30))) {
  const [result, setResult] = createSignal(initial)
  const [cursor, setCursor] = createSignal(0)
  const [height, setHeight] = createSignal(8)
  const clicked: string[] = []
  const rendered = await testRender(() => (
    <ThemeProvider mode="dark">
      <ModalFrame title="Select" width={40} onClose={() => {}}>
        <ModalSelect result={result()} cursor={cursor()} theme={theme} listMaxHeight={height()} footerRows={["Enter open"]}
          onRowClick={(index) => { const row = result().rows[index]; if (row?.kind === "option") clicked.push(row.id) }} />
      </ModalFrame>
    </ThemeProvider>
  ), { width: 40, height: 20 })
  const settle = async () => { await rendered.renderOnce(); await rendered.renderOnce() }
  await settle()
  const find = (node: Renderable): ScrollBoxRenderable | undefined => node instanceof ScrollBoxRenderable ? node : node.getChildren().map(find).find((box) => box !== undefined)
  const box = find(rendered.renderer.root)
  if (!box) throw new Error("the list has no scroll box")
  const lines = () => rendered.captureCharFrame().split("\n")
  return {
    rendered, box, clicked, settle, setResult, setCursor, setHeight, lines,
    rows: () => box.content.getChildren(),
    /** The first word of each line of the viewport. */
    shown: () => lines().slice(box.viewport.screenY, box.viewport.screenY + box.viewport.height).map((line) => line.replace(/[│>\s]+/g, " ").trim()).filter(Boolean),
    [Symbol.dispose]() { rendered.renderer.destroy() },
  }
}

describe("ModalSelect", () => {
  it("keeps the rows and the reader's place when equal rows arrive while the highlight is out of view", async () => {
    using list = await mountList()
    list.box.scrollTo(5)
    await list.settle()
    const rows = list.rows()
    list.setResult(resultOf(ids(30)))
    await list.rendered.renderOnce()
    expect([list.box.scrollTop, list.shown()[0]]).toEqual([5, "row-5."])
    expect(list.rows().every((row, index) => row === rows[index])).toBe(true)
    await list.settle()
    await list.rendered.mockMouse.click(6, list.box.viewport.screenY + 2)
    expect(list.clicked).toEqual(["row-7."])
  })

  it("shows a row that arrives above the highlight at the top, and holds the reader's rows further down", async () => {
    using list = await mountList()
    batch(() => { list.setResult(resultOf(["new", ...ids(30)])); list.setCursor(1) })
    await list.settle()
    expect([list.box.scrollTop, list.shown()[0]]).toEqual([0, "new"])
    list.setCursor(15)
    await list.settle()
    const [first] = list.shown()
    batch(() => { list.setResult(resultOf(["newer", "new", ...ids(30)])); list.setCursor(16) })
    await list.settle()
    expect(list.shown()[0]).toBe(first)
  })

  it("shows the highlight after it moves, after a shorter list, and in a smaller viewport", async () => {
    using list = await mountList()
    list.setCursor(20)
    await list.settle()
    expect(list.shown()).toContain("row-20.")
    batch(() => { list.setResult(resultOf(ids(3))); list.setCursor(0) })
    await list.settle()
    expect(list.shown()).toEqual(ids(3))
    batch(() => { list.setResult(resultOf(ids(30))); list.setCursor(29) })
    await list.settle()
    expect(list.shown()).toContain("row-29.")
    list.setCursor(26)
    list.setHeight(3)
    await list.settle()
    expect(list.shown()).toContain("row-26.")
  })

  it("keeps the order of the rows when a category heading repeats", async () => {
    const parity = (id: string) => Number(id.slice(4, -1)) % 2 ? "Odd" : "Even"
    using list = await mountList(resultOf(ids(4), parity))
    expect(list.shown()).toEqual(["Even", "row-0.", "Odd", "row-1.", "Even", "row-2.", "Odd", "row-3."])
    list.setResult(resultOf(ids(4).toReversed(), parity))
    await list.settle()
    expect(list.shown()).toEqual(["Odd", "row-3.", "Even", "row-2.", "Odd", "row-1.", "Even", "row-0."])
  })

  it("aligns current, status-icon and plain titles and marks a clipped description", async () => {
    const resultModel: FilteredResult<string> = {
      rows: [
        { kind: "option", id: "current", rowIndex: 0, option: option("current") },
        { kind: "option", id: "create", rowIndex: 1, option: { ...option("create"), statusIcon: "+", description: "A description that cannot fit within the remaining width of the option row" } },
        { kind: "option", id: "plain", rowIndex: 2, option: { ...option("plain"), description: "description", rightDetail: "detail" } },
      ],
      totalMatches: 3,
      capped: false,
    }
    const result = await testRender(() => (
      <ThemeProvider mode="dark">
        <ModalFrame title="Select" width={76} onClose={() => {}}>
          <ModalSelect result={resultModel} cursor={0} current="current" theme={theme} listMaxHeight={3} onRowClick={() => {}} footerRows={["Enter open"]} />
        </ModalFrame>
      </ThemeProvider>
    ), { width: 76, height: 12 })

    try {
      await result.renderOnce()
      const lines = result.captureCharFrame().split("\n")
      expect(lines.find((line) => line.includes("create"))).toContain("...")
      const columnOf = (title: string): number => (lines.find((line) => line.includes(title)) ?? "").indexOf(title)
      expect(columnOf("create")).toBe(columnOf("current"))
      expect(columnOf("plain")).toBe(columnOf("current"))
      const styled = result.captureSpans().lines
      const spans = styled.flatMap((line) => line.spans)
      const spanWith = (text: string) => spans.find((span) => span.text.includes(text))
      const dim = createTextAttributes({ dim: true })
      expect(spanWith("current")?.fg.equals(theme.text)).toBe(true)
      expect(spanWith("plain")?.fg.equals(theme.textSubtle)).toBe(true)
      const plainSpans = styled.find((line) => line.spans.some((span) => span.text.includes("plain")))?.spans ?? []
      for (const text of ["plain", "hint", "description", "detail"]) {
        const span = plainSpans.find((candidate) => candidate.text.includes(text))
        expect(span).toBeDefined()
        expect((span?.attributes ?? 0) & dim).toBe(0)
        if (text !== "plain") expect(span?.fg.equals(theme.textMuted)).toBe(true)
      }
    } finally {
      result.renderer.destroy()
    }
  })
})
