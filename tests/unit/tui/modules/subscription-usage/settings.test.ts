import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { activate, clearMocks, configValues, createModal, flush, moduleRuntime, profileConfig, rowOf, valueOf } from "../../modals/settings/_settings-modal-fixtures.js"

const id = "subscription-usage:subscription_usage:alert_thresholds"
const target = { kind: "profile", profileId: "default" }
const profile = (levels: number[]) => ({ ...profileConfig(), moduleSections: { subscription_usage: { alert_thresholds: levels } } })

describe("Usage module settings", () => {
  it("edits and validates subscription usage alert thresholds", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, settings, configDispatch, publishConfig } = createModal()
      publishConfig({ revision: 2, values: configValues({ profiles: { default: profile([]) } }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      modal.openSettingsModal()

      expect(rowOf(modal, id)).toMatchObject({ kind: "edit", label: "Usage alert thresholds" })
      expect(rowOf(modal, id).scopeMark?.()).toBe("Default")
      expect(valueOf(modal, id)).toBe("Off")
      modals.paste("default")
      const results = modal.settingsView()
      expect(results.kind === "list" && results.rows.some((row) => row.id === id)).toBe(true)
      activate(modal, id)
      expect(modal.settingsView()).toMatchObject({ kind: "edit", label: expect.stringContaining("Default"), hint: "Increasing whole numbers 1 to 100, comma-separated. Empty is off." })
      modals.paste("70, 90, 100")
      expect(configDispatch).not.toHaveBeenCalled()
      modals.input({ name: "escape" })
      await flush()
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target, setting: { id: "module", section: "subscription_usage", key: "alert_thresholds", expected: { kind: "value", value: [] }, desired: [70, 90, 100] } })
      const publication = settings.publication()
      expect(publication.kind === "ready" ? publication.view.values.profiles.default?.moduleSections?.subscription_usage?.alert_thresholds : undefined).toEqual([70, 90, 100])
      expect(valueOf(modal, id)).toBe("70%, 90%, 100%")

      for (const [input, error] of [
        ["70, 70", "Use increasing whole numbers from 1 to 100."],
        ["90, 70", "Use increasing whole numbers from 1 to 100."],
        ["0, 90", "Use increasing whole numbers from 1 to 100."],
        ["70.5, 90", "Use increasing whole numbers from 1 to 100."],
        ["101", "Use increasing whole numbers from 1 to 100."],
        ["70%, 90", "Use increasing whole numbers from 1 to 100."],
      ] as const) {
        activate(modal, id)
        modals.paste(input)
        modals.input({ name: "return" })
        await flush()
        expect(modal.settingsView()).toMatchObject({ kind: "edit", error })
        modals.input({ name: "tab" })
      }

      activate(modal, id)
      modals.input({ name: "backspace" })
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target, setting: { id: "module", section: "subscription_usage", key: "alert_thresholds", expected: { kind: "value", value: [70, 90, 100] }, desired: [] } })
      expect(valueOf(modal, id)).toBe("Off")
      dispose()
    })
  })

  it("keeps the original profile and expected thresholds through a concurrent update and profile switch", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, publishAuth, publishConfig, configDispatch } = createModal()
      const pending = Promise.withResolvers<{ kind: "stale"; message: "The configuration changed before this update. Try again." }>()
      configDispatch.mockImplementationOnce(() => pending.promise)
      modal.openSettingsModal()
      await flush()
      expect(valueOf(modal, id)).toBe("70%, 90%, 100%")
      activate(modal, id)
      modals.paste("55")
      publishConfig({ revision: 2, values: configValues({ profiles: { default: profile([60]), work: profile([80]) } }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      publishAuth({ providers: [], warnings: [], profile: { id: "work", displayName: "Work", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] }, subscriptionSpendConsent: { kind: "available", profileId: "work", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] } })
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target, setting: { id: "module", section: "subscription_usage", key: "alert_thresholds", expected: { kind: "value", value: [70, 90, 100] }, desired: [55] } })
      expect(rowOf(modal, id).scopeMark?.()).toBe("Work")
      expect(valueOf(modal, id)).toBe("80%")
      activate(modal, id)
      modals.paste("45")
      pending.resolve({ kind: "stale", message: "The configuration changed before this update. Try again." })
      await flush()
      expect(modal.settingsView()).toMatchObject({ kind: "edit", presentation: { value: "45" } })
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { id: "module", section: "subscription_usage", key: "alert_thresholds", expected: { kind: "value", value: [80] }, desired: [45] } })
      dispose()
    })
  })

  it("removes the threshold editor when Usage is off", () => {
    createRoot((dispose) => {
      const { modal } = createModal({ runtime: moduleRuntime({ capabilities: [] }) })
      modal.openSettingsModal()
      const group = rowOf(modal, "Usage & costs")
      expect(group.kind).toBe("group")
      if (group.kind === "group") expect(group.rows().some((row) => row.id === id)).toBe(false)
      dispose()
    })
  })
})
