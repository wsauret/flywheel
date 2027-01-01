import { describe, expect, it, onTestFinished } from "bun:test"
import { createRoot } from "solid-js"
import { inHeadingOrder, settingSections } from "../../../../../src/protocol/settings/setting-catalog.js"
import { inPlaceSettingCatalogRows } from "../../../../helpers/setting-catalog-rows.js"
import { configValues, createModal, flush, moduleRuntime, rowIds, rowOf } from "./_settings-modal-fixtures.js"

describe("useSettingsModal", () => {
  it("opens each catalog topic one step from the index and runs its module links", () => {
    createRoot((dispose) => {
      onTestFinished(dispose)
      const action = { kind: "surface", id: "remote" } as const
      const link = { id: "remote", topic: "Remote devices", label: "Remote access pairing", tokens: ["phone"], value: "0 paired", hint: "Pair devices and manage access to this machine", action } as const
      const { modal, modals, runtime, activateModuleRow, openSettingsDestination } = createModal({ moduleRows: [link] })
      modal.openSettingsModal()
      const snapshot = runtime.capabilities.view()
      if (!snapshot) throw new Error("Expected hydrated modules")
      const catalog = settingSections("terminal", snapshot.modules, [link])
      const indexView = modal.settingsView()
      if (indexView.kind !== "list") throw new Error("Expected settings index")
      expect(indexView.rows.map(row => row.label)).toEqual(["Usage", "Authentication", "Available models", ...catalog.map(section => section.title)])
      modals.input({ name: "return" })
      expect(activateModuleRow).toHaveBeenCalledWith({ kind: "surface", id: "usage", parent: expect.objectContaining({ isTop: expect.any(Function) }) })
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      expect(openSettingsDestination).toHaveBeenCalledWith({ kind: "auth" })
      modal.activateSettingsRow(2)
      expect(openSettingsDestination).toHaveBeenCalledWith({ kind: "available-models" })
      modals.input({ name: "down" })
      const controls = new Map<string, string>()
      for (const [index, section] of catalog.entries()) {
        const topic = modal.settingsItems()[index]
        expect(topic).toMatchObject({ kind: "group", description: section.description })
        modals.input({ name: "return" })
        const view = modal.settingsView()
        if (view.kind !== "list") throw new Error("Expected settings list")
        expect(view.label).toBe(section.title)
        expect(view.rows.map(({ label }) => label)).toEqual(inHeadingOrder(section.entries).map(({ label }) => label))
        for (const row of view.rows) {
          controls.set(row.id, row.kind)
          expect(row.kind).not.toBe("group")
          expect(row.description).toBeTruthy()
        }
        modals.input({ name: "backspace" })
        expect(modal.settingsModalCursor()).toBe(index + 3)
        modals.input({ name: "down" })
      }
      const ids = rowIds(modal)
      expect(new Set(ids).size).toBe(ids.length)
      for (const row of inPlaceSettingCatalogRows()) {
        const kinds = row.id === "auth-profile" ? ["picker"] : ["cycle", "single-select", "edit"]
        expect(kinds, row.id).toContain(controls.get(row.id) ?? "missing")
      }
      modals.paste("/Phone")
      modals.input({ name: "return" })
      expect(activateModuleRow).toHaveBeenCalledWith(action)
    })
  })

  it("finds the actual destinations by task, name, keywords and scope", async () => {
    await createRoot(async (dispose) => {
      onTestFinished(dispose)
      const { modal, modals, openThemeModal, openSettingsDestination, dispatch, configDispatch } = createModal()
      function search(query: string) {
        modal.openSettingsModal()
        modals.paste(query)
        const view = modal.settingsView()
        if (view.kind !== "list") throw new Error("Expected search results")
        return view.rows.map((row) => row.label)
      }
      expect(search("discovery")[0]).toBe("File search")
      expect(search("diff colours")[0]).toBe("Diff colors")
      expect(search("theme").slice(0, 2)).toEqual(["Theme", "Write syntax theme"])
      modals.input({ name: "return" })
      expect(openThemeModal).toHaveBeenCalledTimes(1)
      expect(search("billing")[0]).toBe("Authentication")
      modals.input({ name: "return" })
      expect(openSettingsDestination).toHaveBeenCalledWith({ kind: "auth" })
      expect(search("/Available")).toEqual(["Available models"])
      const results = modal.settingsView()
      expect(results.kind === "list" ? results.rows.map((row) => row.topic) : []).toEqual(["Accounts & models"])
      modals.input({ name: "return" })
      expect(openSettingsDestination).toHaveBeenCalledWith({ kind: "available-models" })
      expect(search("disk space")[0]).toBe("Storage")
      expect(search("credit limits")[0]).toBe("Copilot monthly credit cap")
      expect(search("delegation")[0]).toBe("Subagents")
      expect(search("delete")[0]).toBe("Auto-delete unused sessions")
      modals.input({ name: "return" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", current: "0" })
      modals.paste("21")
      modals.input({ name: "return" })
      await flush()
      expect(configDispatch).toHaveBeenCalledWith(expect.objectContaining({ setting: expect.objectContaining({ id: "autoDeleteSessionDays", desired: 21 }) }))
      expect(modal.settingsView()).toMatchObject({ kind: "list", presentation: { value: "delete" } })
      expect(search("tidewater")).toEqual(["Header", "Auto-delete unused sessions", "Profile for this project", "Monitor PRs until"])
      expect(search("switch profile")[0]).toBe("Active profile")
      modals.input({ name: "return" })
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      expect(dispatch).not.toHaveBeenCalled()
      modals.input({ name: "return" })
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "work" })
      expect(modal.settingsView()).toMatchObject({ kind: "list", presentation: { value: "switch profile" } })
      expect(search("rename profile")[0]).toBe("Manage profiles")
      modals.input({ name: "return" })
      expect(modal.settingsView()).toMatchObject({ kind: "single-select", label: "Manage profiles", hotkeyHint: "r rename · d delete" })
      modals.input({ name: "r" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", label: "Rename Profile" })
      expect(search("dark")[0]).toBe("Theme")
      expect(search("no such setting")).toEqual([])
    })
  })

  it("keeps focus on the same control when another option vanishes and never shows a stale option", async () => {
    await createRoot(async (dispose) => {
      onTestFinished(dispose)
      const runtime = moduleRuntime()
      const { modal, modals, configDispatch } = createModal({ runtime })
      modal.openSettingsModal()
      await flush()
      modal.activateSettingsRow(2)
      const original = runtime.capabilities.view()!.moduleIds
      runtime.replace([])
      expect(modal.settingsModalCursor()).toBe(1)
      const minimal = modal.settingsView()
      if (minimal.kind !== "list") throw new Error("Expected settings index")
      expect(minimal.rows.slice(0, 3).map(row => row.label)).toEqual(["Authentication", "Available models", "Appearance & notifications"])
      runtime.replace(original)
      modals.paste("usage & costs")
      modals.input({ name: "down" })
      runtime.replace(["subscription-usage"])
      const view = modal.settingsView()
      if (view.kind !== "list") throw new Error("Expected usage results")
      expect(view.rows.map((row) => row.label)).toEqual(["Usage", "Usage alert thresholds"])
      expect(view.rows[modal.settingsModalCursor()]?.label).toBe("Usage")
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit" })
      modals.paste("70, 90")
      runtime.replace([])
      expect(modal.settingsView()).toMatchObject({ kind: "list" })
      modal.finishSettingsEdit()
      await flush()
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenCalledWith(expect.objectContaining({ setting: expect.objectContaining({ key: "alert_thresholds", desired: [70, 90] }) }))
      runtime.replace(["subscription-usage"])
      expect(modal.settingsView()).toMatchObject({ kind: "list" })
      modals.input({ name: "escape" })
      expect(modal.settingsModalOpen()).toBe(false)
    })
  })

  it("marks an invalid setting and its topic without adding rows", () => {
    createRoot((dispose) => {
      onTestFinished(dispose)
      const { modal, publishConfig } = createModal()
      modal.openSettingsModal()
      const originalIds = rowIds(modal)
      expect(modal.settingsItems().filter(row => row.warning !== undefined)).toEqual([])
      publishConfig({
        revision: 2,
        values: configValues(),
        status: { kind: "malformed", fallback: "last-valid", message: "The configuration is malformed. The last valid values remain active." },
        warnings: [],
        diagnostics: [{ kind: "setting", settingId: "showThinking", reason: "invalid-value" }],
      })

      expect(rowOf(modal, "show-thinking")).toMatchObject({ label: "Show thinking", warning: "This value is invalid, so Flywheel kept the last valid file.", description: "Show the model's thinking as text in the transcript." })
      expect(rowIds(modal)).toEqual(originalIds)
      expect(modal.settingsItems().filter(row => row.warning !== undefined)).toEqual([
        expect.objectContaining({ label: "Appearance & notifications", warning: "A setting in this group has a configuration problem." }),
      ])
    })
  })
})
