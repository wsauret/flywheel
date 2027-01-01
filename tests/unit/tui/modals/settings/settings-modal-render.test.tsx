/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { RGBA } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { createRoot, createSignal } from "solid-js"
import type { FilteredResult } from "../../../../../src/tui/components/modal/select/modal-select-types.js"
import type { SettingsRow, SettingsView, SettingsVisibleRow } from "../../../../../src/tui/modals/settings/settings-modal-types.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { PROJECT_DATA_COPY } from "../../../../../src/protocol/client/projects/project-data-copy.js"
import { MODAL_CONTROL_COPY } from "../../../../../src/tui/components/modal/modal-copy.js"
import { BOLD } from "../../../../../src/tui/terminal/text-attributes.js"
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { createSettingsModalController } from "../../../../../src/tui/hooks/overlays/modals/settings/settings-modal-controller.js"
import { AUTH_READINGS } from "../../../../../src/protocol/client/auth/auth-status-state.js"
import { settingCatalogRow } from "../../../../../src/protocol/settings/setting-catalog.js"
import { moduleProtocolRows } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { createModal, moduleRuntime, rowOf } from "./_settings-modal-fixtures.js"
import { ALL_KINDS, cycle, editRow, noOp, unavailableCycle } from "./_settings-render-rows.js"

const [{ testRender }, { ThemeProvider }, { SettingsModal }, { createComponent }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modals/settings/settings-modal.js"),
  import("solid-js/web"),
])

const presentation = (value: string) => ({ value, cursor: value.length, selection: null, preferredVisualColumn: null })

function lineContaining(frame: string, text: string): string {
  const line = frame.split("\n").find((candidate) => candidate.includes(text))
  if (!line) throw new Error(`Missing rendered line: ${text}`)
  return line
}

function valueColumn(line: string, value: string): number {
  const start = line.indexOf(value)
  if (start < 0) throw new Error(`Missing rendered value: ${value}`)
  return start
}

function renderSettings(rows: SettingsRow[], options: { width?: number; height?: number; clock?: ManualClock; cursor?: number | (() => number); view?: SettingsView | (() => SettingsView); onActivate?: (index: number) => void; onToggle?: (rowIndex: number) => void; onSelect?: (rowIndex: number) => void; onEditBlur?: () => void } = {}) {
  return testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() {
      return createComponent(SettingsModal, {
        get cursor() {
          const cursor = options.cursor
          return typeof cursor === "function" ? cursor() : cursor ?? 0
        },
        get view() {
          const view = options.view
          return typeof view === "function" ? view() : view ?? { kind: "list", presentation: presentation(""), rows }
        },
        onClose: noOp,
        onEditBlur: options.onEditBlur,
        onActivate: options.onActivate ?? noOp,
        onToggle: options.onToggle ?? noOp,
        onSelect: options.onSelect ?? noOp,
      })
    },
  }), { width: options.width ?? 80, height: options.height ?? 24, clock: options.clock })
}

async function clickText(result: Awaited<ReturnType<typeof renderSettings>>, text: string) {
  const lines = result.captureCharFrame().split("\n")
  const y = lines.findIndex(line => line.includes(text))
  const x = lines[y]?.indexOf(text) ?? -1
  if (x < 0) throw new Error(`Missing mouse target: ${text}`)
  await result.mockMouse.pressDown(x, y)
  await result.mockMouse.release(x, y)
}

describe("SettingsModal controlled input", () => {
  it("finishes the typed setting on a click outside the field, not inside it", async () => {
    const submitted: string[] = []
    const h = createRoot((dispose) => {
      const stack = createModalStack()
      const row: SettingsRow = { kind: "edit", id: "days", label: "Days", value: () => "42", edit: { hint: "Click away to finish", current: () => "42", initialDraft: () => "42", submit: (text) => { submitted.push(text); return { ok: true } } } }
      const controller = createSettingsModalController({ rows: () => [row], modal: stack, renderModal: () => null, blocked: () => false })
      controller.open()
      controller.activateRow(0)
      stack.paste("14")
      return { dispose, controller }
    })
    const result = await renderSettings([], { view: h.controller.view, onEditBlur: h.controller.finishEdit })
    try {
      await result.renderOnce()
      await clickText(result, "14")
      expect(submitted).toEqual([])
      await clickText(result, "Click away")
      expect(submitted).toEqual(["14"])
    } finally { result.renderer.destroy(); h.dispose() }
  })
  async function fullListFrame(row: SettingsRow): Promise<string> {
    const filler = Array.from({ length: 30 }, (_, index) => cycle(`row-${index}`, `Row ${index}`, "On"))
    const result = await renderSettings([row, ...filler])
    try {
      await result.renderOnce()
      return result.captureCharFrame()
    } finally {
      result.renderer.destroy()
    }
  }
  it("shows the complete Computer use disclosure above the controls in a full list", async () => {
    const setting = moduleProtocolRows(["computer-use"]).find(row => row.id === "computer-use")?.setting
    if (!setting) throw new Error("Missing Computer use setting")
    const frame = await fullListFrame({ ...cycle("computer-use", setting.label, "On"), description: setting.description })
    expect(frame).toContain("Computer use")
    expect(frame.replaceAll(/[│\s]+/g, " ")).toContain(setting.description)
    expect(frame).toContain("esc close")
  })
  it("shows a locked row's value without step arrows and its whole reason in the footer", async () => {
    const reason = 'flywheel.toml disabled_modules contains unknown id "nope"; selection unchanged'
    const render = (lockedReason: string) => fullListFrame({ ...cycle("bash", "Bash", "On"), lockedReason: () => lockedReason })
    const frame = await render(reason)
    expect(lineContaining(frame, "Bash")).toContain("On")
    expect(lineContaining(frame, "Bash")).not.toContain("N/A")
    expect(lineContaining(frame, "Bash")).not.toContain("‹")
    expect(frame.replace(/[│\s]+/g, " ")).toContain(reason)
    // The wrapped reason takes a list line, so the controls row stays where a one-line reason puts it.
    const controlsRow = (rendered: string): number => rendered.split("\n").findIndex((line) => line.includes("esc close"))
    expect(controlsRow(frame)).toBe(controlsRow(await render("short")))
  })
  it("keeps a long draft inside the narrow editor and wraps its error to the last word", async () => {
    const value = "1".repeat(120)
    const error = "Enter 0 to turn it off, or at least 50,000 tokens. This sentence makes the rule longer than one line."
    const result = await renderSettings([], { width: 60, view: { kind: "edit", label: "Threshold", hint: "hint", presentation: presentation(value), current: "", error } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(lineContaining(frame, "1111").trimEnd()).toEndWith("│")
      expect(frame).toContain("50,000 tokens.")
      expect(frame).toContain("one line.")
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("SettingsModal list rendering", () => {
  it("aligns and colors row values and replaces change hints on unavailable rows", async () => {
    const [cursor, setCursor] = createSignal(0)
    const result = await renderSettings(ALL_KINDS, { cursor })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      // Each probe is the value text itself, which identifies its row line
      // unambiguously; the cycle's "Theme" value is above the picker row.
      const values = ["‹ On ›", "‹ Off ›", "N/A", "‹ Theme ›", "‹ Ask first ›", "300k", "Installed", "flywheel", "2 on", "→"]
      const columns = values.map((value) => valueColumn(lineContaining(frame, value), value))
      expect(new Set(columns).size).toBe(1)
      expect(frame).toContain("←→ change")
      expect(frame).toContain("search all settings")

      const spans = result.captureSpans().lines.flatMap((line) => line.spans)
      const primaryReference = spans.find((span) => span.text === "Settings")
      const mutedReference = spans.find((span) => span.text.includes("←→ change"))
      const on = spans.find((span) => span.text === "‹ On ›")
      const off = spans.find((span) => span.text === "‹ Off ›")
      const unavailable = spans.find((span) => span.text === "N/A")
      if (!primaryReference || !mutedReference || !on || !off || !unavailable) throw new Error("Missing styled settings span")
      expect(on.fg.equals(primaryReference.fg)).toBe(true)
      const ask = spans.find((span) => span.text === "‹ Ask first ›")
      expect(ask?.fg.equals(primaryReference.fg)).toBe(true)
      expect(ask?.fg.equals(mutedReference.fg)).toBe(false)
      expect(off.fg.equals(mutedReference.fg)).toBe(true)
      expect(unavailable.fg.equals(mutedReference.fg)).toBe(true)

      setCursor(2)
      await result.renderOnce()
      const unavailableFrame = result.captureCharFrame()
      expect(unavailableFrame).toContain("The runtime has not published its update status yet")
      expect(unavailableFrame).not.toContain("hidden while unavailable")
      expect(unavailableFrame).not.toContain("←→ change")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps account health beside the switch even on a narrow terminal", async () => {
    const rows = [AUTH_READINGS.connected, AUTH_READINGS.unconfigured, AUTH_READINGS["needs-attention"], AUTH_READINGS.exhausted]
      .map((reading, index) => ({ ...cycle(String(index), "Provider", "On"), account: () => reading }))
    const result = await renderSettings(rows, { width: 44 })
    try {
      await result.renderOnce()
      const theme = resolveTheme(flywheelTheme, "dark")
      const lines = result.captureSpans().lines
      for (const [text, color] of [["Connected", theme.success], ["Not connected", theme.textMuted], ["Needs attention", theme.warning], ["Usage exhausted", theme.warning]] as const) {
        const line = lines.find(candidate => candidate.spans.some(span => span.text.trimEnd().endsWith(text) && span.fg.equals(color)))
        expect(line?.spans.map(span => span.text).join("") ?? "").toContain("‹ On ›")
      }
    } finally { result.renderer.destroy() }
  })

  it("keeps provider names distinct and shows the full selected reading at 44 columns", async () => {
    const rows: SettingsRow[] = [
      ...["Anthropic API Key", "Anthropic Subscription", "Google Antigravity", "Google API Key"].map(label => ({
        ...cycle(label, label, "On"), account: () => ({ text: "Not connected", tone: "muted" } as const),
      })),
      { kind: "navigation", id: "auth", label: "Authentication", scopeMark: () => "Personal", onActivate: noOp },
    ]
    const result = await renderSettings(rows, { width: 44, cursor: 1 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      for (const name of ["Anthropic API", "Anthropic S", "Google An", "Google AP"]) expect(lineContaining(frame, name)).toContain("‹ On ›")
      expect(lineContaining(frame, "Authentication")).toContain(" · Personal")
      expect(frame.replaceAll("│", "").replace(/\s+/g, " ")).toContain("Anthropic Subscription: On Not connected")
    } finally { result.renderer.destroy() }
  })

  it("wraps a run override below the saved switch and its clipped name", async () => {
    const { row, dispose } = createRoot(disposeRoot => {
      const runtime = moduleRuntime({ persistentProcesses: { persisted: false, effective: true, forcedByCli: true } })
      const { modal } = createModal({ runtime })
      modal.openSettingsModal()
      return { row: rowOf(modal, "allow-persistent-processes"), dispose: disposeRoot }
    })
    const result = await renderSettings([row], { width: 44 })
    try {
      await result.renderOnce()
      const reading = result.captureCharFrame().replaceAll("│", "").replace(/\s+/g, " ")
      expect(reading).toContain("Allow persistent processes: Off")
      expect(reading).toContain("On for this run by the command line. The switch sets the stored setting for future runs.")
    } finally { result.renderer.destroy(); dispose() }
  })

  it("shows the topic index, focused examples, and Back inside a topic", async () => {
    const modals = createModalStack()
    const rows: SettingsRow[] = [
      { kind: "navigation", id: "auth", label: "Authentication", onActivate: noOp },
      { kind: "group", id: "appearance", label: "Appearance & notifications", description: "Theme, colours, thinking", rows: () => [cycle("thinking", "Show thinking", "On")] },
    ]
    const { controller, dispose } = createRoot((disposeRoot) => ({
      controller: createSettingsModalController({ rows: () => rows, modal: modals, renderModal: () => "modal", blocked: () => false }),
      dispose: disposeRoot,
    }))
    controller.open()
    const result = await renderSettings(rows, { view: controller.view, cursor: controller.cursor, onActivate: controller.activateRow })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(/Quick access.*> Authentication.*All settings.*Appearance & notifications/s)
      const headings = result.captureSpans().lines.flatMap(line => line.spans).filter(span => /Quick access|All settings/.test(span.text))
      const theme = resolveTheme(flywheelTheme, "dark")
      expect(headings.map(span => span.fg.equals(theme.textMuted))).toEqual([true, true])
      modals.input({ name: "down" })
      await result.renderOnce()
      const index = result.captureCharFrame()
      expect(index).toContain("> Appearance & notifications")
      expect(index).toContain("Theme, colours, thinking")
      expect(index).toContain("enter open")
      expect(index).not.toContain("←→ change")
      expect(index).not.toContain("Show thinking")
      await clickText(result, "All settings")
      expect(controller.cursor()).toBe(1)
      await clickText(result, "Appearance & notifications")
      await result.renderOnce()
      const topic = result.captureCharFrame()
      expect(topic).not.toContain("Quick access")
      expect(topic).toContain("Show thinking")
      expect(topic).toContain("backspace back")
      expect(topic).toContain("←→ change")
      modals.paste("nonsense")
      await result.renderOnce()
      const empty = result.captureCharFrame()
      expect(empty).toContain("No matches")
      expect(empty).not.toContain("enter select")
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("shows headings that the cursor skips and that stay above the first visible row", async () => {
    const rows: SettingsRow[] = [{
      kind: "group", id: "tools", label: "Tools & permissions",
      rows: () => (["Files", "Commands", "Web search"] as const).flatMap((heading) => Array.from({ length: 8 }, (_, index) => ({ ...cycle(`${heading}:${index}`, `${heading} row ${index}`, "On"), heading }))),
    }]
    const modals = createModalStack()
    const { controller, dispose } = createRoot((disposeRoot) => ({ controller: createSettingsModalController({ rows: () => rows, modal: modals, renderModal: () => "modal", blocked: () => false }), dispose: disposeRoot }))
    controller.open()
    controller.activateRow(0)
    const result = await renderSettings(rows, { view: controller.view, cursor: controller.cursor, width: 84, height: 30 })
    const list = async () => {
      await result.renderOnce()
      return result.captureCharFrame().split("\n").map((line) => line.replaceAll("│", "").trim().replace(/ +‹ On ›$/, "")).filter((line) => /^(> )?(Files|Commands|Web search)( row \d)?$/.test(line))
    }
    try {
      const top = await list()
      expect(top.slice(0, 3)).toEqual(["Files", "> Files row 0", "Files row 1"])
      expect(top.slice(8, 11)).toEqual(["Files row 7", "Commands", "Commands row 0"])
      for (let step = 0; step < 8; step++) modals.input({ name: "down" })
      expect((await list()).slice(9, 11)).toEqual(["Commands", "> Commands row 0"])
      for (let step = 0; step < 15; step++) modals.input({ name: "down" })
      expect((await list()).at(-1)).toBe("> Web search row 7")
      for (let step = 0; step < 15; step++) modals.input({ name: "up" })
      expect((await list()).slice(0, 2)).toEqual(["Commands", "> Commands row 0"])
      for (let step = 0; step < 8; step++) modals.input({ name: "up" })
      expect((await list()).slice(0, 2)).toEqual(["Files", "> Files row 0"])
      modals.paste("row 0")
      expect(await list()).toEqual(["> Files row 0", "Commands row 0", "Web search row 0"])
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("renders warning markers in yellow without shifting the value column", async () => {
    const result = await renderSettings([
      cycle("thinking", "Show thinking", "Off", true),
      cycle("diff-standard", "Diff colors", "On"),
    ])

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      const warningLine = lineContaining(frame, "[!] Show thinking")
      const normalLine = lineContaining(frame, "Diff colors")
      expect(valueColumn(warningLine, "‹ Off ›")).toBe(valueColumn(normalLine, "‹ On ›"))

      const marker = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text === "[!] ")
      if (!marker) throw new Error("Missing warning marker span")
      expect(marker.fg.equals(RGBA.fromHex("#ffe2a9"))).toBe(true)
      // The selected marked row explains its marker in the footer.
      expect(frame).toContain("[!] This value is invalid, so the default is in force.")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps every control value visible in one column at the minimum terminal width", async () => {
    const result = await renderSettings([
      cycle("thinking", "Thinking Visibility", "On"),
      cycle("tools", "Tool Output Visibility", "Off"),
      unavailableCycle("updates", "Automatic Update Policy", "not published yet"),
      cycle("diff", "Diff Color Selection", "Alt"),
      editRow("threshold", "Auto compact at", "42"),
      { kind: "navigation", id: "models", label: "Model Configuration", onActivate: noOp },
    ], { width: 24 })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      const values = ["‹ On ›", "‹ Off ›", "N/A", "‹ Alt ›", "42", "→"]
      const columns = values.map((value) => valueColumn(lineContaining(frame, value), value))
      expect(new Set(columns).size).toBe(1)
      expect(frame).toContain("...")
      expect(frame).not.toContain("Thinking Visibility")
    } finally {
      result.renderer.destroy()
    }
  })

  it("marks a row's scope after its name in muted text, inside the label column", async () => {
    const project = settingCatalogRow("project-profile")
    const rows: SettingsVisibleRow[] = [
      { kind: "single-select", id: "auth-profile", label: "Active profile", value: () => "Personal (environment)", options: () => [], currentId: () => undefined, onSelect: noOp },
      { kind: "single-select", id: project.id, label: project.label, scopeMark: () => "flywheel", value: () => "None", options: () => [], currentId: () => undefined, onSelect: noOp },
      { kind: "cycle", id: "show-build", label: "Show build", value: () => "Off", onActivate: noOp, onStep: noOp },
      { kind: "cycle", id: "attribution", label: "Git AI attribution", scopeMark: () => "Personal", value: () => "On", onActivate: noOp, onStep: noOp },
      { kind: "cycle", id: "thinking", label: "Show thinking", value: () => "Off", onActivate: noOp, onStep: noOp },
    ]
    const result = await renderSettings([], { width: 96, cursor: 2, view: { kind: "list", presentation: presentation(""), rows } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(lineContaining(frame, "Profile for")).toContain(`${project.label} · flywheel`)
      expect(lineContaining(frame, "Show build")).not.toContain("·")
      expect(lineContaining(frame, "Git AI attribution")).toContain("Git AI attribution · Personal")
      expect(lineContaining(frame, "Show thinking")).not.toContain("·")
      const columns = ["‹ Off ›", "‹ On ›", "‹ Off ›"].map((value) => valueColumn(lineContaining(frame, value), value))
      expect(new Set(columns).size).toBe(1)
      const mark = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("flywheel"))
      expect(mark?.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps a whole scope mark by shortening the name or a value that is cut anyway, and never shows a cut separator", async () => {
    const autoDeleteRow = settingCatalogRow("auto-delete-session-days")
    const rows = (profileValue: string): SettingsVisibleRow[] => [
      { kind: "single-select", id: "auth-profile", label: "Active profile", value: () => profileValue, options: () => [], currentId: () => undefined, onSelect: noOp },
      { kind: "cycle", id: "idle", label: "Idle compaction", value: () => "On", onActivate: noOp, onStep: noOp },
      { kind: "edit", id: autoDeleteRow.id, label: autoDeleteRow.label, scopeMark: () => "flywheel", value: () => "Off", edit: { hint: "hint", current: () => "0", initialDraft: () => "", submit: () => ({ ok: true }) } },
    ]
    const lines = async (width: number, profileValue: string, cursor = 0): Promise<{ autoDelete: string; profile: string }> => {
      const result = await renderSettings([], { width, cursor, view: { kind: "list", presentation: presentation(""), rows: rows(profileValue) } })
      try {
        await result.renderOnce()
        const frame = result.captureCharFrame()
        return { autoDelete: lineContaining(frame, "Off"), profile: lineContaining(frame, "Active profile") }
      } finally {
        result.renderer.destroy()
      }
    }
    const longProfile = "Customer Support Testing (environment)"
    // A narrow terminal shortens the name, not the mark, and a short value stays whole.
    const narrow = await lines(50, "Personal")
    expect(narrow.autoDelete).toContain("... · flywheel  Off")
    expect(narrow.profile).toContain("Personal")
    // A value too long for its half of the row is cut anyway, so it also gives up the columns the whole mark needs.
    for (const width of [50, 72, 96]) {
      const { autoDelete, profile } = await lines(width, longProfile)
      expect(autoDelete).toContain("... · flywheel  Off")
      expect(profile).toContain("Customer S")
    }
    // Where even a short name leaves no room beside a whole value, the mark is left out whole.
    const squeezed = (await lines(40, "Personal")).autoDelete
    expect(squeezed).toContain("Auto-de")
    expect(squeezed).not.toContain("·")
    const selected = await lines(50, "Personal", 2)
    expect(selected.autoDelete).toContain(" · flywheel ")
  })

  it("cuts a label before a value that needs at most half the row", async () => {
    // The widest label column and the long value are equally wide, and the
    // 72-column modal leaves one column too few for both.
    const rows: SettingsVisibleRow[] = [
      { kind: "cycle", id: "attribution", label: "Git AI attribution", value: () => "Off · Personal (environment)", onActivate: noOp, onStep: noOp },
      { kind: "cycle", id: "persistent", label: "Allow persistent processes", value: () => "Off", onActivate: noOp, onStep: noOp },
    ]
    const result = await renderSettings([], { width: 72, cursor: 0, view: { kind: "list", presentation: presentation(""), rows } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("‹ Off · Personal (environment) ›")
      expect(valueColumn(lineContaining(frame, "‹ Off ›"), "‹ Off ›")).toBe(valueColumn(lineContaining(frame, "‹ Off"), "‹ Off"))
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows a search result's topic, scope and current value", async () => {
    const row = { ...cycle("build", "Auto-delete", "Off"), topic: "Appearance & notifications", scopeMark: () => "flywheel" }
    const result = await renderSettings([], { view: { kind: "list", presentation: presentation("flywheel"), rows: [row] } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(lineContaining(frame, "Auto-delete")).toContain("Auto-delete · flywheel  ‹ Off ›")
      expect(frame).toContain("Appearance & notifications")
      const topic = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("Appearance"))
      expect(topic?.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("reveals the cursor on first paint in long narrow topic and search lists, then returns to the index", async () => {
    const rows: SettingsRow[] = Array.from({ length: 10 }, (_, index) => ({
      kind: "group", id: String(index), label: index === 1 ? "Appearance & notifications" : `Topic ${index}`,
      rows: () => Array.from({ length: 16 }, (_item, child) => cycle(`${index}:${child}`, `Item ${index}:${child}`, "On")),
    }))
    rows.unshift({ kind: "navigation", id: "auth", label: "Authentication", onActivate: noOp })
    const { controller, modals, dispose } = createRoot((disposeRoot) => {
      const stack = createModalStack()
      const settings = createSettingsModalController({ rows: () => rows, modal: stack, renderModal: () => "modal", blocked: () => false })
      settings.open()
      return { controller: settings, modals: stack, dispose: disposeRoot }
    })
    const result = await renderSettings(rows, { cursor: controller.cursor, view: controller.view, width: 44, height: 18, clock: new ManualClock() })
    const painted: string[] = []
    result.renderer.on("frame", () => { painted.push(result.captureCharFrame()) })

    async function settle(): Promise<string> {
      painted.length = 0
      await result.renderOnce()
      if (painted[0] === undefined) throw new Error("Expected a painted settings frame")
      return painted[0]
    }

    try {
      expect(await settle()).toContain("1/11")
      controller.activateRow(2)
      expect(await settle()).toMatch(/Back +Appearance & noti.*\.\.\. +1\/16/)
      modals.input({ name: "backspace" })
      modals.input({ name: "up" })
      modals.input({ name: "up" })
      modals.input({ name: "up" })
      expect(await settle()).toContain("> Topic 9")
      modals.input({ name: "return" })
      const topic = await settle()
      expect(topic).toContain("> Item 9:0")
      expect(topic).toContain("backspace back")
      modals.input({ name: "up" })
      expect(await settle()).toContain("> Item 9:15")
      modals.paste("item")
      const first = await settle()
      expect(first).toContain("> Item 0:0")
      expect(first).toContain("Topic 0")
      modals.input({ name: "up" })
      const last = await settle()
      expect(last).toContain("> Item 9:15")
      expect(last).toContain("Topic 9")
      expect(last).toContain("160/160")
      for (let i = 0; i < 5; i++) modals.input({ name: "backspace" })
      const index = await settle()
      expect(index).toContain("> Topic 9")
      expect(index).not.toContain("Item")
    } finally {
      await result.dispose()
      dispose()
    }
  })

  it("highlights Cancel before the named confirmation action", async () => {
    const actionLabel = "OK"
    const result = await renderSettings([], { view: { kind: "confirmation", label: "Confirm action", message: "Proceed with this action?", actionLabel, choice: "cancel" } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      const actions = lineContaining(frame, "> Cancel")
      expect(actions.indexOf("Cancel")).toBeLessThan(actions.indexOf(actionLabel))
      const spans = result.captureSpans().lines.flatMap((line) => line.spans)
      const cancel = spans.find((span) => span.text.includes("> Cancel"))
      const confirm = spans.find((span) => span.text.includes(actionLabel))
      const theme = resolveTheme(flywheelTheme, "dark")
      expect(cancel?.fg.equals(theme.primary)).toBe(true)
      expect(confirm?.fg.equals(theme.text)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows a confirmation's question whole, in the body where the title row would cut it", async () => {
    const { title, detail, action } = PROJECT_DATA_COPY.confirmation
    for (const width of [44, 50, 80]) {
      const result = await renderSettings([], { width, height: 20, view: { kind: "confirmation", label: title, message: detail, actionLabel: action, choice: "cancel" } })
      try {
        await result.renderOnce()
        const words = result.captureCharFrame().replaceAll(/[│\s]+/g, " ")
        expect(words).toContain(title)
        expect(words).toContain(detail)
        expect(words).toContain(`> Cancel ${action}`)
        expect(words).toContain(MODAL_CONTROL_COPY.settings.confirmation)
        const question = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("Move project data to"))
        expect((question?.attributes ?? 0) & BOLD).toBe(BOLD)
      } finally {
        result.renderer.destroy()
      }
    }
  })

  it("activates every interactive row kind from its mouse hit area", async () => {
    const activations: number[] = []
    const result = await renderSettings([
      cycle("diff", "Diff colors", "Theme"),
      { kind: "action", id: "font", label: "Font", value: () => "Installed", onActivate: noOp },
      { kind: "picker", id: "theme", label: "Theme", value: () => "flywheel", onActivate: noOp },
      { kind: "navigation", id: "models", label: "Models", onActivate: noOp },
      editRow("threshold", "Auto compact at", "300k"),
    ], { onActivate: (index) => { activations.push(index) } })

    try {
      await result.renderOnce()
      for (const label of ["Diff colors", "Font", "flywheel", "Models", "Auto compact at"]) {
        await clickText(result, label)
      }
      expect(activations).toEqual([0, 1, 2, 3, 4])
    } finally {
      result.renderer.destroy()
    }
  })
})

const MULTISELECT_RESULT: FilteredResult<string> = {
  rows: [
    { kind: "option", id: "alpha", rowIndex: 0, option: { id: "alpha", title: "Alpha", value: "alpha" } },
    { kind: "option", id: "beta", rowIndex: 1, option: { id: "beta", title: "Beta", value: "beta" } },
  ],
  totalMatches: 2,
  capped: false,
}

describe("SettingsModal multiselect rendering", () => {
  const view: SettingsView = {
    kind: "multiselect",
    label: "Skills",
    presentation: presentation("al"),
    result: MULTISELECT_RESULT,
    cursor: 0,
    selectedIds: ["alpha"],
  }

  it("shows the current selection and toggles the clicked checkbox", async () => {
    const toggles: number[] = []
    const result = await renderSettings(ALL_KINDS, { view, onToggle: (rowIndex) => { toggles.push(rowIndex) } })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Settings › Skills")
      expect(frame).toContain("al")
      expect(lineContaining(frame, "Alpha")).toContain("[x]")
      expect(lineContaining(frame, "Beta")).toContain("[ ]")
      expect(frame).toContain("space/enter toggle")
      await clickText(result, "Beta")
      expect(toggles).toEqual([1])
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("SettingsModal single-select rendering", () => {
  const view: SettingsView = {
    kind: "single-select",
    label: "Profile",
    presentation: presentation("pro"),
    result: {
      rows: [
        { kind: "option", id: "production", rowIndex: 0, option: { id: "production", title: "Production", value: "production", rightDetail: "Active" } },
        { kind: "option", id: "create", rowIndex: 1, option: { id: "create", title: "Create profile", value: "create", statusIcon: "+" } },
      ],
      totalMatches: 2,
      capped: false,
    },
    cursor: 0,
    filterable: true,
    currentId: "production",
    hotkeyHint: "r rename",
  }

  it("shows profile choices and shortcuts and selects the clicked action", async () => {
    const selections: number[] = []
    const result = await renderSettings(ALL_KINDS, { view, onSelect: (rowIndex) => { selections.push(rowIndex) } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Settings › Profile")
      expect(frame).toContain("pro")
      expect(frame).toContain("Production")
      expect(frame).toContain("Active")
      expect(frame).toContain("Create profile")
      expect(frame).toContain("enter select")
      expect(frame).toContain("← back · esc close")
      expect(frame).toContain("r rename")
      expect(lineContaining(frame, "enter select")).not.toContain("r rename")
      expect(lineContaining(frame, "r rename")).not.toContain("enter select")
      await clickText(result, "Create profile")
      expect(selections).toEqual([1])
    } finally {
      result.renderer.destroy()
    }
  })
})