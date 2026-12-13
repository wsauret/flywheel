import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createModalStack } from "../../../../../../../src/tui/components/modal-stack.js"
import { createSettingsModalController } from "../../../../../../../src/tui/hooks/overlays/modals/settings/settings-modal-controller.js"
import type { SettingsRow } from "../../../../../../../src/tui/modals/settings/settings-modal-types.js"

function createFilterHarness() {
  const modals = createModalStack()
  const calls: string[] = []
  const [profile, setProfile] = createSignal("Personal")
  const rows: readonly SettingsRow[] = [
    {
      kind: "group", id: "usage", label: "Usage & costs",
      rows: () => [
        { kind: "cycle", id: "billing", label: "Billing", description: "Model spend limits", scopeMark: profile, value: () => "On", onActivate: () => calls.push("billing") },
      ],
    },
    {
      kind: "group", id: "models", label: "Accounts & models",
      rows: () => [
        { kind: "cycle", id: "default-model", label: "Default Model", value: () => "On", onActivate: () => calls.push("default-model") },
        { kind: "cycle", id: "model-choice", label: "Model Choice", value: () => "On", onActivate: () => calls.push("model-choice") },
        { kind: "navigation", id: "sign-in", label: "Sign in", onActivate: () => calls.push("sign-in") },
      ],
    },
  ]
  const controller = createSettingsModalController({ rows: () => rows, modal: modals, renderModal: () => "modal", blocked: () => false })
  controller.open()
  const results = () => {
    const view = controller.view()
    if (view.kind !== "list") throw new Error("Expected settings list")
    return view.rows.map((row) => [row.label, row.topic])
  }
  return { calls, controller, modals, results, setProfile }
}

describe("settings modal controller filtering", () => {
  it("ranks names across topics before descriptions and topic-only matches", () => {
    createRoot((dispose) => {
      const { calls, modals, results } = createFilterHarness()
      for (const character of "model") modals.input({ name: character, raw: character })
      expect(results()).toEqual([
        ["Model Choice", "Accounts & models"], ["Default Model", "Accounts & models"],
        ["Billing", "Usage & costs"], ["Sign in", "Accounts & models"],
      ])
      modals.input({ name: "return" })
      expect(calls).toEqual(["model-choice"])
      dispose()
    })
  })

  it("searches globally from a topic, then clears back to the topic before Backspace goes up", () => {
    createRoot((dispose) => {
      const { controller, modals, results, calls } = createFilterHarness()
      controller.activateRow(1)
      for (const character of "model spend") modals.input({ name: character === " " ? "space" : character, raw: character })
      expect(calls).toEqual([])
      expect(results()).toEqual([["Billing", "Usage & costs"]])
      modals.input({ name: "return" })
      expect(calls).toEqual(["billing"])
      for (const _ of "model spend") modals.input({ name: "backspace" })
      expect(controller.view()).toMatchObject({ kind: "list", label: "Accounts & models", presentation: { value: "" } })
      modals.input({ name: "backspace" })
      expect(controller.cursor()).toBe(1)
      expect(results().map(([label]) => label)).toEqual(["Usage & costs", "Accounts & models"])
      dispose()
    })
  })

  it("matches the live scope mark and ignores Enter after it no longer matches", () => {
    createRoot((dispose) => {
      const { calls, modals, results, setProfile } = createFilterHarness()
      modals.paste("personal")
      expect(results()).toEqual([["Billing", "Usage & costs"]])
      setProfile("Work")
      expect(results()).toEqual([])
      modals.input({ name: "return" })
      expect(calls).toEqual([])
      dispose()
    })
  })

  it("delivers paste to the active settings filter", () => {
    createRoot((dispose) => {
      const { controller, modals } = createFilterHarness()
      modals.paste("model\nchoice")
      expect(controller.view()).toMatchObject({ kind: "list", presentation: { value: "modelchoice" } })
      dispose()
    })
  })
})
