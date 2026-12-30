/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { createSignal } from "solid-js"
import { testRender } from "../../../helpers/tui-render.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import type { StatusRow } from "../../../../src/tui/modals/status-modal-types.js"
import { StatusModal } from "../../../../src/tui/modals/status-modal.js"

const theme = resolveTheme(flywheelTheme, "dark")

const ROWS: readonly StatusRow[] = [
  { label: "Session", value: "s1 · active" },
  { label: "Papercuts", value: "3 waiting", hint: "Pick this to work through them.", action: { kind: "command", id: "papercuts" } },
  { label: "Definitions", value: "1 problem", tone: "warning", hint: "a.yaml (project): unreadable\nb.yaml (user): unreadable" },
]

describe("StatusModal", () => {
  it("preserves row order, flattens multiline hints and colours commands and warnings", async () => {
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <StatusModal rows={ROWS} cursor={-1} onClose={() => {}} onRowClick={() => {}} />
      </ThemeProvider>
    ), { width: 100, height: 20 })
    try {
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Session     s1 · active")
      expect(frame).toContain("Papercuts   3 waiting  /papercuts  Pick this to work through them.")
      expect(frame).toContain("Definitions 1 problem  a.yaml (project): unreadable · b.yaml (user): unreadable")
      expect(frame.indexOf("Session")).toBeLessThan(frame.indexOf("Papercuts"))
      // The frame ends one gap below its rows, whatever room the screen has left.
      expect(frame).toMatch(/b\.yaml \(user\): unreadable +│ *\n│ +│ *\n│ +↑↓ highlight/)
      const spans = rendered.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans.find((span) => span.text.includes("/papercuts"))?.fg.equals(theme.primary)).toBe(true)
      expect(spans.find((span) => span.text.includes("Definitions"))?.fg.equals(theme.warning)).toBe(true)
      expect(spans.find((span) => span.text.includes("Papercuts"))?.fg.equals(theme.text)).toBe(true)
    } finally {
      rendered.renderer.destroy()
      await rendered.renderer.closed
    }
  })

  // At 62 columns the row breaks inside its command, and at 58 before it, so a command that gave up its cells would move the hint.
  it.each([100, 62, 58])("mutes a row that waits and withholds its command, and moves nothing at %s columns", async (width) => {
    const value = "3 waiting for an answer from a person"
    const rowsOf = (waits: boolean): readonly StatusRow[] => [
      { label: "Session", value: "s1" },
      { label: "Papercuts", value, hint: "Pick this.", tone: "warning", action: { kind: "command", id: "papercuts" }, waits },
      { label: "Usage", value: "$3.00", action: { kind: "surface", id: "usage" }, waits },
    ]
    const [rows, setRows] = createSignal(rowsOf(false))
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <StatusModal rows={rows()} cursor={1} onClose={() => {}} onRowClick={() => {}} />
      </ThemeProvider>
    ), { width, height: 20 })
    const spanOf = (text: string) => rendered.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))
    const colourOf = (text: string) => spanOf(text)?.fg
    const commandHidden = () => ((spanOf("papercuts")?.attributes ?? 0) & TextAttributes.HIDDEN) !== 0
    const frame = async () => { await rendered.renderOnce(); await rendered.renderOnce(); return rendered.captureCharFrame() }
    try {
      const current = await frame()
      expect(commandHidden()).toBe(false)
      expect([colourOf("Papercuts"), colourOf("Usage")]).toEqual([theme.warning, theme.text])
      setRows(rowsOf(true))
      expect(await frame()).toBe(current)
      expect(commandHidden()).toBe(true)
      expect([colourOf("Papercuts"), colourOf("Usage"), colourOf("Session")]).toEqual([theme.textMuted, theme.textMuted, theme.text])
      setRows(rowsOf(false))
      expect(await frame()).toBe(current)
      expect([colourOf("Papercuts"), commandHidden()]).toEqual([theme.warning, false])
    } finally {
      rendered.renderer.destroy()
      await rendered.renderer.closed
    }
  })

  it("keeps a selection that the person drags over one row while another row changes", async () => {
    const rowsOf = (open: number): readonly StatusRow[] => [{ label: "Sessions", value: `${open} open` }, { label: "Project root", value: "/scratch/project" }]
    const [rows, setRows] = createSignal(rowsOf(1))
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <StatusModal rows={rows()} cursor={-1} onClose={() => {}} onRowClick={() => {}} />
      </ThemeProvider>
    ), { width: 80, height: 16 })
    try {
      await rendered.renderOnce()
      const lines = rendered.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("/scratch"))
      const x = lines[y]!.indexOf("/scratch")
      await rendered.mockMouse.pressDown(x, y)
      await rendered.mockMouse.moveTo(x + 8, y)
      const selected = rendered.renderer.getSelection()?.getSelectedText()
      expect(selected).toStartWith("/scratch")
      setRows(rowsOf(2))
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("2 open")
      expect(rendered.renderer.getSelection()?.getSelectedText()).toBe(selected!)
    } finally {
      rendered.renderer.destroy()
      await rendered.renderer.closed
    }
  })

  it("wraps a long row whole, keeps the footer on a short screen and scrolls to the highlighted row", async () => {
    const sentence = "/Users/someone/.flywheel/system-prompt.md replaces the opening text of subagents, workflow agents, and unattended runs. A session with a person does not use it."
    const rows: readonly StatusRow[] = [
      { label: "Definitions", value: "1 overridden", hint: sentence },
      ...Array.from({ length: 24 }, (_, index) => ({ label: `Row ${index}`, value: "reading" })),
    ]
    const [cursor, setCursor] = createSignal(-1)
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <StatusModal rows={rows} cursor={cursor()} onClose={() => {}} onRowClick={() => {}} />
      </ThemeProvider>
    ), { width: 100, height: 24 })
    const words = () => rendered.captureCharFrame().replace(/[│\s]+/g, " ")
    try {
      await rendered.renderOnce()
      expect(words()).toContain(`Definitions 1 overridden ${sentence} Row 0 reading`)
      expect(words()).toContain("esc close ╰")
      expect(words()).not.toContain("Row 23")
      setCursor(rows.length - 1)
      await rendered.renderOnce()
      await rendered.renderOnce()
      expect(words()).toContain("Row 23 reading")
      expect(words()).toContain("esc close ╰")
    } finally {
      rendered.renderer.destroy()
      await rendered.renderer.closed
    }
  })
})
