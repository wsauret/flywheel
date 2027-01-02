/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { createTextAttributes, RGBA } from "@opentui/core"
import { testRender } from "../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import { ControlledTextField } from "../../../../../src/tui/components/controls/controlled-text-field.js"

describe("ControlledTextField", () => {
  it("replaces the placeholder with the caller's text and moves the focused caret", async () => {
    const [focused, setFocused] = createSignal(false)
    const [value, setValue] = createSignal("")
    const result = await testRender(() => (
      <ControlledTextField presentation={{ value: value(), cursor: value() ? 1 : 0, selection: null, preferredVisualColumn: null }} focused={focused()} placeholder="Search" width={8} />
    ), { width: 8, height: 1 })
    const inverse = createTextAttributes({ inverse: true })
    const caret = () => result.captureSpans().lines[0]?.spans.find((span) => (span.attributes & inverse) !== 0)
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Search")
      expect(caret()).toBeUndefined()
      setFocused(true)
      await result.renderOnce()
      expect(caret()).toBeDefined()
      setValue("abc")
      await result.renderOnce()
      expect(result.captureCharFrame().trim()).toBe("abc")
      expect(caret()?.text).toBe("b")
    } finally { result.renderer.destroy() }
  })

  it("keeps the theme selection colors contiguous over the left cursor edge", async () => {
    const foreground = RGBA.fromHex("#ffffff")
    const background = RGBA.fromHex("#0055aa")
    const result = await testRender(() => (
      <ControlledTextField presentation={{ value: "alpha", cursor: 1, selection: { start: 1, end: 5 }, preferredVisualColumn: null }} focused width={8} selectionForeground={foreground} selectionBackground={background} />
    ), { width: 8, height: 1 })
    try {
      await result.renderOnce()
      const selected = result.captureSpans().lines.flatMap((line) => line.spans).filter((span) => span.bg.equals(background))
      expect(selected.map((span) => span.text).join("")).toBe("lpha")
      expect(selected.every((span) => span.fg.equals(foreground))).toBe(true)
    } finally { result.renderer.destroy() }
  })

  it("keeps either end caret visible for over-width values and does not split wide graphemes", async () => {
    const [cursor, setCursor] = createSignal(0)
    const result = await testRender(() => <ControlledTextField presentation={{ value: "abcdefghij", cursor: cursor(), selection: null, preferredVisualColumn: null }} focused width={3} />, { width: 3, height: 1 })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("ab")
      setCursor(10)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("ij")
    } finally { result.renderer.destroy() }
    const wide = await testRender(() => <ControlledTextField presentation={{ value: "ab👩‍💻cd", cursor: 2, selection: null, preferredVisualColumn: null }} focused width={4} />, { width: 4, height: 1 })
    try { await wide.renderOnce(); expect(wide.captureCharFrame()).toContain("👩‍💻") } finally { wide.renderer.destroy() }
  })
})
