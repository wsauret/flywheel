/** @jsxImportSource @opentui/solid */
import { expect, it } from "bun:test"
import { testRender } from "../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { ThemeModal } from "../../../../src/tui/modals/theme-modal.js"

it("keeps the theme frame in place while saving a highlight", async () => {
  const [cursor, setCursor] = createSignal(0)
  const [current, setCurrent] = createSignal("flywheel")
  const rows = ["flywheel", "twilight"].map((id, rowIndex) => ({
    kind: "option" as const, id, rowIndex, option: { id, title: id, value: id },
  }))
  const result = await testRender(() => <ThemeProvider mode="dark">
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <ThemeModal result={{ rows, totalMatches: rows.length, capped: false }} cursor={cursor()} current={current()} onClose={() => {}} onRowClick={() => {}} />
    </box>
  </ThemeProvider>, { width: 38, height: 30 })
  try {
    await result.renderOnce()
    const before = result.captureCharFrame().split("\n")
    const first = before.findIndex((line) => line.includes("> flywheel"))
    expect(first).toBeGreaterThanOrEqual(0)
    expect(before[first + 1]).toContain("twilight")
    const footer = before.findIndex((line) => line.includes("enter/esc close"))
    expect(footer).toBeGreaterThan(first + 1)

    setCursor(1)
    await result.renderOnce()
    const pending = result.captureCharFrame()
    setCurrent("twilight")
    await result.renderOnce()
    const settled = result.captureCharFrame()
    for (const frame of [pending, settled]) {
      expect(frame).not.toContain("Saving")
      const lines = frame.split("\n")
      expect(lines[first]).toContain("flywheel")
      expect(lines[first + 1]).toContain("> twilight")
      expect(lines[footer]).toBe(before[footer])
    }
    expect(settled).toContain("● > twilight")
  } finally { result.renderer.destroy(); await result.renderer.closed }
})
