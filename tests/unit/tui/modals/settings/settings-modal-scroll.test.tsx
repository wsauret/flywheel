/** @jsxImportSource @opentui/solid */

import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { expect, it } from "bun:test"
import { batch, createSignal } from "solid-js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createSettingsModalController } from "../../../../../src/tui/hooks/overlays/modals/settings/settings-modal-controller.js"
import { SettingsModal } from "../../../../../src/tui/modals/settings/settings-modal.js"
import type { SettingsRow } from "../../../../../src/tui/modals/settings/settings-modal-types.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { cycle, noOp } from "./_settings-render-rows.js"

it("holds the visible settings when a module adds or removes a row above them (PI-INTERACTION-098)", async () => {
  const all = Array.from({ length: 40 }, (_, index) => cycle(`setting-${index}`, `Setting ${index}.`, "On"))
  const [rows, setRows] = createSignal(all)
  const [cursor, setCursor] = createSignal(0)
  const result = await testRender(() => (
    <ThemeProvider mode="dark">
      <SettingsModal cursor={cursor()} view={{ kind: "list", presentation: { value: "", cursor: 0, selection: null, preferredVisualColumn: null }, rows: rows() }}
        onClose={noOp} onActivate={noOp} onToggle={noOp} onSelect={noOp} />
    </ThemeProvider>
  ), { width: 80, height: 24 })
  const settle = async () => { await result.renderOnce(); await result.renderOnce() }
  const shown = () => result.captureCharFrame().split("\n").flatMap((line) => /Setting \d+\./.exec(line) ?? [])
  try {
    await settle()
    setCursor(30)
    await settle()
    const before = shown()
    expect(before).toContain("Setting 30.")
    batch(() => { setRows([cycle("header", "Header", "On"), ...all]); setCursor(31) })
    await settle()
    expect(shown()).toEqual(before)
    batch(() => { setRows(all.toSpliced(3, 1)); setCursor(29) })
    await settle()
    expect(shown()).toEqual(before)
  } finally { result.renderer.destroy() }
})

const OPTIONS = Array.from({ length: 40 }, (_, index) => ({ id: `option-${index}`, label: index === 0 ? "Setting 0." : `Another setting ${index}.` }))
/** One row whose own list starts on the best match for "s". */
const LISTS: readonly (readonly [name: string, row: SettingsRow])[] = [
  ["a topic", { kind: "group", id: "topic", label: "Topic", rows: () => OPTIONS.map(({ id, label }) => cycle(id, label, "On")) }],
  ["a checkbox list", { kind: "multiselect", id: "many", label: "Many", value: () => "", options: () => OPTIONS, selectedIds: () => [], onToggle: noOp }],
  ["a choice list", { kind: "single-select", id: "one", label: "One", value: () => "", options: () => OPTIONS.map((option) => ({ ...option, kind: "choice" as const })), currentId: () => "option-0", onSelect: noOp }],
]

it.each(LISTS)("shows the first match when a search in %s keeps the highlight that the reader scrolled away from", async (_name, row) => {
  const modal = createModalStack()
  const result = await testRender(() => {
    const controller = createSettingsModalController({ modal, renderModal: () => null, blocked: () => false, rows: () => [row] })
    controller.open()
    controller.activateRow(0)
    return (
      <ThemeProvider mode="dark">
        <SettingsModal cursor={controller.cursor()} view={controller.view()} onClose={noOp} onActivate={controller.activateRow} onToggle={controller.toggleOption} onSelect={controller.selectOption} />
      </ThemeProvider>
    )
  }, { width: 80, height: 24 })
  const settle = async () => { await result.renderOnce(); await result.renderOnce() }
  const find = (node: Renderable): ScrollBoxRenderable | undefined => node instanceof ScrollBoxRenderable ? node : node.getChildren().map(find).find((box) => box !== undefined)
  try {
    await settle()
    find(result.renderer.root)?.scrollTo(20)
    await settle()
    expect(result.captureCharFrame()).not.toContain("Setting 0.")
    modal.input({ name: "s", raw: "s", sequence: "s" })
    await settle()
    expect(result.captureCharFrame()).toContain("Setting 0.")
  } finally { result.renderer.destroy(); modal.clear() }
})
