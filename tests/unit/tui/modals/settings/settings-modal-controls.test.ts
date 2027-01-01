import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import {
  activate,
  clearMocks,
  COPILOT_CAP,
  COPILOT_CAP_ROW_ID,
  createModal,
  flush,
  moduleRuntime,
  rowOf,
  valueOf,
} from "./_settings-modal-fixtures.js"
import { PROJECT_DATA_COPY } from "../../../../../src/protocol/client/projects/project-data-copy.js"
import { MODULE_IDS } from "../../../../../src/protocol/runtime/module-ids.js"
import { settingCatalogRows } from "../../../../helpers/setting-catalog-rows.js"

describe("useSettingsModal controls", () => {
  it("uses Right and Enter to advance value controls", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, modals, settings, configDispatch } = createModal()
      modal.openSettingsModal()

      modals.paste("show thinking")
      modals.input({ name: "right" })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "showThinking", expected: { kind: "value", value: true }, desired: false } })
      expect(settings.values.showThinking).toBe(false)

      modals.input({ name: "return" })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "showThinking", expected: { kind: "value", value: false }, desired: true } })
      expect(settings.values.showThinking).toBe(true)

      dispose()
    })
  })

  it("activates persisted cycle rows after successful writes", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, settings, configDispatch } = createModal()
      modal.openSettingsModal()

      expect(valueOf(modal, "monitor-prs-until")).toBe("Green")
      activate(modal, "monitor-prs-until")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "monitorPrsUntil", expected: { kind: "value", value: "green" }, desired: "merged" } })
      expect(valueOf(modal, "monitor-prs-until")).toBe("Merged")

      expect(valueOf(modal, "diff-colors")).toBe("Theme")
      activate(modal, "diff-colors")
      expect(valueOf(modal, "diff-colors")).toBe("Standard")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "diffColors", expected: { kind: "value", value: "theme" }, desired: "standard" } })
      expect(settings.values.diffColors).toBe("standard")

      activate(modal, "show-build")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "showBuild", expected: { kind: "value", value: false }, desired: true } })
      expect(settings.values.showBuild).toBe(true)

      activate(modal, "compatible-rendering")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "compatibleRendering", expected: { kind: "value", value: "auto" }, desired: "on" } })
      activate(modal, "compatible-rendering")
      activate(modal, "compatible-rendering")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "compatibleRendering", expected: { kind: "value", value: "off" }, desired: "auto" } })

      activate(modal, "session-list-side")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "sessionListSide", expected: { kind: "value", value: "right" }, desired: "left" } })
      expect(settings.values.sessionListSide).toBe("left")

      expect(valueOf(modal, "session-list-preview")).toBe("5")
      activate(modal, "session-list-preview")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "sessionListPreview", expected: { kind: "value", value: 5 }, desired: 10 } })
      expect(valueOf(modal, "session-list-preview")).toBe("10")
      activate(modal, "session-list-preview")
      expect(settings.values.sessionListPreview).toBe(5)

      activate(modal, "reduce-motion")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "reduceMotion", expected: { kind: "value", value: false }, desired: true } })
      expect(settings.values.reduceMotion).toBe(true)

      dispose()
    })
  })

  it("moves project data to the Flywheel folder only after its question, by every key, and asks nothing on the way back", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, configDispatch, showToast } = createModal()
      const { places, confirmation, chosen } = PROJECT_DATA_COPY
      modal.openSettingsModal()
      modals.paste("project data")
      expect(valueOf(modal, "project-data")).toBe(places["project-folder"])

      for (const name of ["left", "right", "return"]) {
        modals.input({ name })
        expect(modal.settingsView()).toEqual({ kind: "confirmation", label: confirmation.title, message: confirmation.detail, actionLabel: confirmation.action, choice: "cancel" })
        modals.input({ name: "return" })
        expect(modal.settingsView().kind).toBe("list")
      }
      await flush()
      expect(configDispatch).not.toHaveBeenCalled()

      modals.input({ name: "right" })
      modals.input({ name: "left" })
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: "project-folder" }, desired: "flywheel-folder" } })
      expect(valueOf(modal, "project-data")).toBe(places["flywheel-folder"])
      expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: chosen["flywheel-folder"], variant: "success" }))

      modals.input({ name: "left" })
      await flush()
      expect(modal.settingsView().kind).toBe("list")
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: "flywheel-folder" }, desired: "project-folder" } })
      expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: chosen["project-folder"], variant: "success" }))
      expect(showToast).toHaveBeenCalledTimes(2)
      dispose()
    })
  })

  it("shows binary controls as On or Off cycles", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal } = createModal({ initialUpdateAutoInstall: true })
      modal.openSettingsModal()

      for (const id of ["show-thinking", "skills", "subagents", "learning", "background-commands", "auto-install"]) {
        expect(rowOf(modal, id).kind).toBe("cycle")
        expect(["On", "Off"]).toContain(valueOf(modal, id))
      }
      dispose()
    })
  })

  it("edits permanent chat deletion from Off to whole days and back", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, configDispatch } = createModal()
      modal.openSettingsModal()
      expect(valueOf(modal, "auto-delete-session-days")).toBe("Off")
      expect(rowOf(modal, "auto-delete-session-days").description).toContain("Permanently")
      activate(modal, "auto-delete-session-days")
      modals.paste("14")
      expect(configDispatch).not.toHaveBeenCalled()
      modals.input({ name: "escape" })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 0 }, desired: 14 } })
      expect(valueOf(modal, "auto-delete-session-days")).toBe("14 days")
      await flush()
      activate(modal, "auto-delete-session-days")
      modals.paste("1")
      modals.input({ name: "return" })
      await flush()
      expect(valueOf(modal, "auto-delete-session-days")).toBe("1 day")
      activate(modal, "auto-delete-session-days")
      modals.paste("0")
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 1 }, desired: 0 } })
      expect(valueOf(modal, "auto-delete-session-days")).toBe("Off")
      const writes = configDispatch.mock.calls.length
      for (const draft of ["-1", "1.5"]) {
        activate(modal, "auto-delete-session-days")
        modals.paste(draft)
        modals.input({ name: "return" })
        modals.input({ name: "tab" })
      }
      expect(configDispatch.mock.calls.length).toBe(writes)
      expect(valueOf(modal, "auto-delete-session-days")).toBe("Off")
      dispose()
    })
  })
  it.each(["escape", "tab", "up", "down", "click", "close"])("restores the saved value and explains invalid input on %s", (finish) => {
    createRoot((dispose) => {
      const { modal, modals, configDispatch, showToast } = createModal()
      modal.openSettingsModal()
      activate(modal, "auto-delete-session-days")
      modals.paste("-1")
      if (finish === "click") modal.finishSettingsEdit()
      else if (finish === "close") modal.closeSettingsModal()
      else modals.input({ name: finish })
      expect(configDispatch).not.toHaveBeenCalled()
      expect(modal.settingsView().kind).toBe("list")
      expect(valueOf(modal, "auto-delete-session-days")).toBe("Off")
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", message: expect.stringContaining("whole") }))
      dispose()
    })
  })
  it.each([
    ["auto-delete-session-days", "14", "Off"],
    [COPILOT_CAP_ROW_ID, "4100", "3,900"],
  ])("shows a pending %s write in the editor and after leaving", async (id, value, saved) => {
    await createRoot(async (dispose) => {
      const { modal, modals, configDispatch, showToast } = createModal()
      const pending = Promise.withResolvers<never>()
      configDispatch.mockImplementationOnce(() => pending.promise)
      modal.openSettingsModal()
      activate(modal, id)
      modals.paste(value)
      modals.input({ name: "return" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit" })
      expect(modal.settingsBusy()).toBe("Saving...")
      modals.input({ name: "tab" })
      expect(modal.settingsView().kind).toBe("list")
      const displayedValue = () => {
        const view = modal.settingsView()
        const row = view.kind === "list" ? view.rows.find((candidate) => candidate.id === id) : undefined
        return row?.kind === "edit" ? row.value() : undefined
      }
      expect(displayedValue()).toBe(saved)
      expect(modal.settingsBusy()).toBe("Saving...")
      pending.reject(new Error("disk unavailable"))
      await flush()
      expect(modal.settingsBusy()).toBeUndefined()
      expect(displayedValue()).toBe(saved)
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", message: expect.stringContaining("disk unavailable") }))
      dispose()
    })
  })
  it.each(["auto-delete-session-days", "proactive-compaction-threshold", COPILOT_CAP_ROW_ID])("writes nothing for an unchanged %s", (id) => {
    createRoot((dispose) => {
      const { modal, modals, configDispatch, showToast } = createModal()
      modal.openSettingsModal()
      activate(modal, id)
      modals.input({ name: "escape" })
      expect(configDispatch).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()
      expect(modal.settingsView().kind).toBe("list")
      dispose()
    })
  })
  it("reports a rejected threshold write after the modal closes", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, configDispatch, showToast } = createModal()
      modal.openSettingsModal()
      activate(modal, "proactive-compaction-threshold")
      modals.paste("300000")
      configDispatch.mockRejectedValueOnce(new Error("disk unavailable"))
      modal.closeSettingsModal()
      await flush()
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", message: expect.stringContaining("disk unavailable") }))
      dispose()
    })
  })
  it("regroups and saves a compaction threshold, then disables it with zero", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, settings, configDispatch } = createModal()
      modal.openSettingsModal()

      expect(rowOf(modal, "proactive-compaction-threshold").kind).toBe("edit")
      expect(valueOf(modal, "proactive-compaction-threshold")).toBe("500k")

      activate(modal, "proactive-compaction-threshold")
      expect(modal.settingsView()).toMatchObject({ kind: "edit", current: "500,000" })
      modals.paste("100,000")
      modals.input({ name: "0", raw: "0" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", presentation: { value: "1,000,000" } })
      modals.input({ name: "return" })

      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "proactiveCompactionThreshold", expected: { kind: "value", value: 500_000 }, desired: 1_000_000 } })
      await flush()
      expect(settings.values.proactiveCompactionThreshold).toBe(1_000_000)
      expect(modal.settingsView().kind).toBe("list")
      expect(valueOf(modal, "proactive-compaction-threshold")).toBe("1M")

      activate(modal, "proactive-compaction-threshold")
      modals.paste("0")
      modals.input({ name: "return" })

      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "proactiveCompactionThreshold", expected: { kind: "value", value: 1_000_000 }, desired: 0 } })
      expect(settings.values.proactiveCompactionThreshold).toBe(0)
      expect(valueOf(modal, "proactive-compaction-threshold")).toBe("None")
      dispose()
    })
  })

  it("reveals the enabled provider cap, edits it, disables it and refuses an out-of-bounds draft", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const runtime = moduleRuntime({ capabilities: MODULE_IDS.filter((id) => id !== "provider-github-copilot") })
      const { modal, modals, settings, configDispatch } = createModal({ runtime })
      modal.openSettingsModal()
      expect(() => rowOf(modal, COPILOT_CAP_ROW_ID)).toThrow("Missing settings row")
      runtime.replace(MODULE_IDS)
      expect(valueOf(modal, COPILOT_CAP_ROW_ID)).toBe("3,900")
      activate(modal, COPILOT_CAP_ROW_ID)
      modals.paste("4100")
      modals.input({ name: "return" })

      await flush()
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap", expected: { kind: "value", value: 3900 }, desired: 4100 } })
      expect(settings.profileProviderSetting("default", COPILOT_CAP)).toBe(4100)
      activate(modal, COPILOT_CAP_ROW_ID)
      modals.paste("0")
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenCalledTimes(2)
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap", expected: { kind: "value", value: 4100 }, desired: 0 } })
      expect(settings.profileProviderSetting("default", COPILOT_CAP)).toBe(0)
      expect(valueOf(modal, COPILOT_CAP_ROW_ID)).toBe("None")

      activate(modal, COPILOT_CAP_ROW_ID)
      modals.paste("2000000")
      modals.input({ name: "return" })
      expect(configDispatch).toHaveBeenCalledTimes(2)
      expect(modal.settingsView().kind).toBe("edit")
      dispose()
    })
  })

  it("saves the departing profile's draft once and reads the new profile after a switch", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, publishAuth, configDispatch } = createModal({ initialCopilotMonthlyCreditCap: 12, siblingCopilotMonthlyCreditCap: 88 })
      modal.openSettingsModal()
      await flush()
      expect(valueOf(modal, COPILOT_CAP_ROW_ID)).toBe("12")
      activate(modal, COPILOT_CAP_ROW_ID)
      modals.paste("42")
      publishAuth({ providers: [], warnings: [], profile: { id: "work", displayName: "Work", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] }, subscriptionSpendConsent: { kind: "available", profileId: "work", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] } })
      modal.finishSettingsEdit()
      await flush()
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap", expected: { kind: "value", value: 12 }, desired: 42 } })
      expect(modal.settingsView().kind).toBe("list")
      expect(valueOf(modal, COPILOT_CAP_ROW_ID)).toBe("88")
      dispose()
    })
  })

  it("rejects abbreviated proactive compaction threshold entries", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, modals, settings, configDispatch } = createModal()
      modal.openSettingsModal()

      activate(modal, "proactive-compaction-threshold")
      modals.paste("300k")
      modals.input({ name: "return" })

      expect(configDispatch).not.toHaveBeenCalled()
      expect(settings.values.proactiveCompactionThreshold).toBe(500_000)
      expect(modal.settingsView().kind).toBe("edit")
      dispose()
    })
  })

  it("rejects proactive compaction thresholds below the safe floor", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, modals, settings, configDispatch } = createModal()
      modal.openSettingsModal()

      activate(modal, "proactive-compaction-threshold")
      modals.paste("40000")
      modals.input({ name: "return" })

      expect(configDispatch).not.toHaveBeenCalled()
      expect(settings.values.proactiveCompactionThreshold).toBe(500_000)
      expect(modal.settingsView().kind).toBe("edit")
      dispose()
    })
  })

  it("keeps settings open under the picker and navigation rows", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, modals, openThemeModal, activateModuleRow, openAuthModal, openModelsModal, openSessionsModal, openProjectsModal } = createModal()

      modal.openSettingsModal()
      expect(rowOf(modal, "theme").kind).toBe("picker")
      expect(valueOf(modal, "theme")).toBe("flywheel")
      activate(modal, "theme")
      // Tree children push above the settings entry; the row callback itself
      // leaves this stack untouched.
      expect(modals.stack.length).toBe(1)
      expect(openThemeModal).toHaveBeenCalledTimes(1)

      expect(valueOf(modal, "header")).toMatch(/^0 of \d+ shown$/)
      activate(modal, "header")
      expect(activateModuleRow).toHaveBeenCalledWith(expect.objectContaining({ kind: "surface", id: "header" }))
      expect(activateModuleRow.mock.calls[0]?.[0]).toHaveProperty("parent")

      activate(modal, "authentication")
      expect(openAuthModal).toHaveBeenCalledTimes(1)

      activate(modal, "models")
      expect(openModelsModal).toHaveBeenCalledTimes(1)

      activate(modal, "sessions")
      expect(openSessionsModal).toHaveBeenCalledTimes(1)

      activate(modal, "projects")
      expect(openProjectsModal).toHaveBeenCalledTimes(1)
      dispose()
    })
  })

  it("says that the projects are on the other machine in a terminal that shows a project of one", () => {
    createRoot((dispose) => {
      const { modal, showToast } = createModal({ remote: true })
      modal.openSettingsModal()
      const row = rowOf(modal, "projects")
      expect(row.unavailableReason?.()).toBe("This project is on another machine. Open Projects in a terminal there.")
      activate(modal, "projects")
      expect(showToast).toHaveBeenCalledTimes(0)
      dispose()
    })
  })


  it("marks every row with the scope its catalog entry declares: the active profile by name, also when the environment chose it, the project by name, or nothing", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal } = createModal({ authView: {
        providers: [], warnings: [],
        profile: { id: "work", displayName: "Work", source: "environment", availableProfiles: [{ id: "work", displayName: "Work" }] },
        subscriptionSpendConsent: { kind: "available", profileId: "work", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
      } })
      const row = rowOf(modal, "git-ai-attribution")

      expect(row.kind).toBe("cycle")
      expect(row.kind === "cycle" ? row.value() : "").toBe("Off")
      expect(row.kind === "cycle" ? row.scopeMark?.() : "").toBe("Work")
      const expected = { account: undefined, project: "tidewater", profile: "Work", chat: "New sessions" } as const
      for (const catalog of settingCatalogRows()) {
        expect([catalog.id, rowOf(modal, catalog.id).scopeMark?.()]).toEqual([catalog.id, expected[catalog.scope]])
      }
      // The cap is profile-scoped, independent of the provider switch.
      expect(rowOf(modal, COPILOT_CAP_ROW_ID).scopeMark?.()).toBe(expected.profile)
      dispose()
    })
  })
})
