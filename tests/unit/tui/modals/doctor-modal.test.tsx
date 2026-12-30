/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { For } from "solid-js"
import type { DoctorSection } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { openDoctorModal } from "../../../../src/tui/hooks/overlays/modals/use-doctor-modal.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { testRender } from "../../../helpers/tui-render.js"

test("Doctor wraps and scrolls at 44 columns, checks again on r, and closes even while checking", async () => {
  const modal = createModalStack()
  const reads: PromiseWithResolvers<readonly DoctorSection[]>[] = []
  const query = runtimeQuery({ doctorReport: () => {
    const read = Promise.withResolvers<readonly DoctorSection[]>()
    reads.push(read)
    return read.promise
  } })
  openDoctorModal(modal, { query, onLane: fakeLanes().onLane })
  const rendered = await testRender(() => (
    <ThemeProvider mode="dark">
      <For each={modal.stack.slice(-1)}>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</For>
    </ThemeProvider>
  ), { width: 44, height: 30 })
  try {
    await rendered.flush()
    const frame = () => rendered.captureCharFrame()
    const frameRows = () => frame().split("\n").filter(row => row.trim()).length
    expect(frame()).toContain("Loading the health report...")
    const pendingRows = frameRows()
    modal.input({ name: "r" })
    expect(reads).toHaveLength(1)
    reads[0]!.reject(new Error("Connection lost"))
    await rendered.flush()
    expect(frame()).toContain("Could not read the health report:")
    expect(frame()).toContain("Connection lost")
    expect(frame()).toContain("Retry r")
    const failedRows = frameRows()
    modal.input({ name: "r" })
    reads[1]!.resolve([
      { title: "Skills", attention: true, findings: ["Run `flywheel skills doctor` for the report."], details: [] },
    ])
    await rendered.flush()
    expect(frame()).toContain("Run flywheel skills doctor")
    expect(Math.max(pendingRows, failedRows, frameRows())).toBeLessThan(15)
    modal.input({ name: "r" })
    const path = "~/`local`/" + "a".repeat(78) + "/engine"
    reads[2]!.resolve([
      { title: "Anthropic Subscription", attention: true, findings: ["Log in again."], details: [path] },
      ...Array.from({ length: 17 }, (_, index) => ({ title: "Check " + index, attention: false, findings: [], details: [] })),
    ])
    await rendered.flush()
    expect(frame()).toContain("Nothing to report.")
    expect(frame()).not.toContain("Check 16")
    const theme = resolveTheme(flywheelTheme, "dark")
    const spans = rendered.captureSpans().lines.flatMap(line => line.spans)
    expect(spans.find(span => span.text.includes("Needs attention"))?.fg.equals(theme.warning)).toBe(true)
    expect(spans.find(span => span.text.includes("Log in again."))?.fg.equals(theme.text)).toBe(true)
    expect(spans.filter(span => span.fg.equals(theme.textMuted)).map(span => span.text.trim()).join("")).toContain(path)
    for (let page = 0; page < 6; page++) modal.input({ name: "pagedown" })
    await rendered.flush()
    expect(frame()).toContain("Check 16")
    modal.input({ name: "r" })
    await rendered.flush()
    expect(frame()).toContain("Updating...")
    modal.input({ name: "escape" })
    reads[3]!.resolve([])
    await rendered.flush()
    expect(modal.stack).toHaveLength(0)
    expect(frame()).not.toContain("Doctor")
  } finally {
    modal.clear()
    rendered.renderer.destroy()
    await rendered.renderer.closed
  }
})

test.each([[44, 24], [60, 24], [100, 24], [60, 12]])("Doctor at %i by %i holds the reader's place, its button and its hints through a check, a failed check, and the check after it", async (width, height) => {
  const modal = createModalStack()
  const reads: PromiseWithResolvers<readonly DoctorSection[]>[] = []
  openDoctorModal(modal, { query: runtimeQuery({ doctorReport: () => {
    const read = Promise.withResolvers<readonly DoctorSection[]>()
    reads.push(read)
    return read.promise
  } }), onLane: fakeLanes().onLane })
  const rendered = await testRender(() => (
    <ThemeProvider mode="dark">
      <box width="100%" height="100%" justifyContent="center" alignItems="center">
        <For each={modal.stack.slice(-1)}>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</For>
      </box>
    </ThemeProvider>
  ), { width, height })
  const sections = Array.from({ length: 18 }, (_, index) => ({ title: "Check " + index, attention: false, findings: [], details: [] }))
  const rows = () => rendered.captureCharFrame().split("\n").map((line) => line.replace(/[│█▀▄]/g, "").trim())
  /** Each line of the report with its screen row, and the rows of the button and the hints. */
  const report = () => rows().flatMap((line, row) => /Check \d|Nothing to report|esc close/.test(line) ? [`${row} ${line.replace(/^Check again\s+r/, "button")}`] : [])
  const border = () => rows().find((line) => line.startsWith("╭")) ?? ""
  const reason = "Flywheel did not respond within 12s. It may be busy or starting up. Try again in a moment."
  try {
    await rendered.flush()
    reads[0]!.resolve(sections)
    await rendered.flush()
    for (let line = 0; line < 15; line++) modal.input({ name: "down" })
    await rendered.flush()
    const place = report()
    expect(place.join("\n")).not.toContain("Check 0")
    expect(place.at(-1)).toMatch(width < 48 ? /button\s+esc close$/ : /button\s+↑↓ scroll · esc close$/)
    // The whole frame is on screen, also with little height.
    expect([rows().some((line) => line.startsWith("╭")), rows().some((line) => line.startsWith("╰"))]).toEqual([true, true])
    modal.input({ name: "r" })
    await rendered.flush()
    expect(report()).toEqual(place)
    reads[1]!.reject(new Error(reason))
    await rendered.flush()
    expect(report()).toEqual(place)
    expect(border()).toMatch(/Flywheel did not .* · r retry/)
    modal.input({ name: "r" })
    await rendered.flush()
    expect(report()).toEqual(place)
    expect(border()).toContain("Updating...")
    reads[2]!.resolve(sections.map((section) => ({ ...section })))
    await rendered.flush()
    expect(report()).toEqual(place)
    expect(border()).not.toMatch(/retry|Updating/)
  } finally {
    modal.clear()
    rendered.renderer.destroy()
    await rendered.renderer.closed
  }
})
