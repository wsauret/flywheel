/** @jsxImportSource @opentui/solid */
import { describe, expect, it, jest } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { RowWidthProvider } from "@tui/context/transcript/row-width.js"
import { ThemeProvider } from "@tui/context/theme.js"
import { FindBar } from "@tui/transcript/output-window/find-bar.js"
import { createFindBar, type FindBar as FindBarModel } from "@tui/transcript/output-window/create-find-bar.js"

async function renderBar(width: number, failure?: Error) {
  let bar!: FindBarModel
  function Harness() {
    bar = createFindBar({
      client: { query: async () => {
        if (failure) throw failure
        return { matches: [], more: false, openFromBlockIndex: 0, blockCount: 0 }
      } },
      sessionId: () => "s1",
      includeThinking: () => false,
      transcript: () => ({ freshness: () => undefined }),
      report: () => {},
    })
    bar.open()
    return <RowWidthProvider value={{ width: () => width - 2, report: () => {} }}>
      <box position="relative" paddingLeft={1} width={width} height={6}><FindBar bar={bar} /></box>
    </RowWidthProvider>
  }
  const result = await testRender(() => <ThemeProvider mode="dark" themeName="flywheel"><Harness /></ThemeProvider>, { width, height: 6 })
  await result.renderOnce()
  return { result, bar, row: () => result.captureCharFrame().split("\n")[1] ?? "" }
}

describe("FindBar", () => {
  it("closes on a click of its close button and leaves the keys with the prompt", async () => {
    const { result, bar, row } = await renderBar(80)
    try {
      expect(bar.focused()).toBe(true)
      await result.mockMouse.click(row().indexOf("✕"), 1)
      expect(bar.isOpen()).toBe(false)
      expect(bar.focused()).toBe(false)
    } finally { result.renderer.destroy() }
  })

  it("shows the reason and retry key on the border without covering the pattern or count", async () => {
    const { result, bar, row } = await renderBar(36, new Error("index closed"))
    try {
      jest.useFakeTimers()
      bar.paste("log")
      jest.advanceTimersByTime(200)
      for (let turn = 0; turn < 6; turn++) await Promise.resolve()
      jest.useRealTimers()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("index closed · enter retry")
      expect(row()).toContain("log")
      expect(row()).toContain("Find failed")
    } finally {
      jest.useRealTimers()
      result.renderer.destroy()
    }
  })

  it.each([80, 44, 36])("keeps the Find field inside a %i column transcript at one width while the status changes", async (width) => {
    const { result, bar, row } = await renderBar(width)
    try {
      const left = row().indexOf("│")
      expect(left).toBeGreaterThanOrEqual(0)
      bar.toggleRegex()
      for (const name of "ab(") bar.input({ name, raw: name })
      await result.renderOnce()
      expect(row()).toContain("bad pattern")
      expect(row().slice(left)).toMatch(/^│ ab\(/)
    } finally { result.renderer.destroy() }
  })
})
