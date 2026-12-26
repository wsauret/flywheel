import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { clearMocks, configValues, createModal, profileConfig } from "./settings/_settings-modal-fixtures.js"

describe("createSettingsStore", () => {
  it.each(["idleCompaction", "shellWriteGuard"] as const)("turns %s off through the generated Settings presentation", async (id) => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch } = createModal()
      expect(settings.presentation.read(id)).toBe(true)
      expect(await settings.presentation.update(id, false)).toEqual({ ok: true })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id, expected: { kind: "value", value: true }, desired: false } })
      expect(settings.presentation.read(id)).toBe(false)
      dispose()
    })
  })
  it("keeps the store untouched when the config write fails", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch } = createModal()
      configDispatch.mockResolvedValueOnce({ kind: "write-not-applied", message: "The configuration could not be saved." })

      const result = await settings.update("showThinking", false)

      expect(result).toEqual({ ok: false, error: new Error("The configuration could not be saved.") })
      expect(settings.values.showThinking).toBe(true)
      dispose()
    })
  })

  it("switches and resets the Write syntax theme through typed config mutations", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch } = createModal()

      expect(settings.values.writeSyntaxTheme).toBe("nord")
      expect(await settings.update("writeSyntaxTheme", "vesper")).toEqual({ ok: true })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "writeSyntaxTheme", expected: { kind: "value", value: "nord" }, desired: "vesper" } })
      expect(settings.values.writeSyntaxTheme).toBe("vesper")
      expect(await settings.update("writeSyntaxTheme", "nord")).toEqual({ ok: true })
      expect(settings.values.writeSyntaxTheme).toBe("nord")
      dispose()
    })
  })

  it("applies quick header edits in order, each to the readings the earlier one left, and writes nothing for no change", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch, publishConfig } = createModal()
      publishConfig({ revision: 2, values: configValues({ header: ["context", "newer", "time"] }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      await Promise.all([
        settings.changeHeader({ kind: "add", id: "branch" }),
        settings.changeHeader({ kind: "move", id: "branch", before: "context" }),
        settings.changeHeader({ kind: "remove", id: "time" }),
        settings.changeHeader({ kind: "remove", id: "time" }),
        settings.updateHeaderTabs(0),
        settings.updateHeaderTabs(0),
      ])
      expect(settings.header()).toEqual({ choice: ["branch", "context", "newer"], tabs: 0 })
      expect(configDispatch).toHaveBeenCalledTimes(4)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "header", expected: { kind: "value", value: ["context", "newer", "time"] }, desired: ["context", "newer", "time", "branch"] } })
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "headerTabs", expected: { kind: "value", value: 1 }, desired: 0 } })
      dispose()
    })
  })

  it("applies quick changes of the instruction sections in order, keeps an unknown id, and writes nothing for no change", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch, publishConfig } = createModal()
      publishConfig({ revision: 2, values: configValues({ disabledPromptSections: ["later-section"] }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      await Promise.all([
        settings.changePromptSections({ kind: "turn", id: "design", on: false }),
        settings.changePromptSections({ kind: "turn", id: "logging", on: false }),
        settings.changePromptSections({ kind: "turn", id: "logging", on: false }),
        settings.changePromptSections({ kind: "turn", id: "design", on: true }),
      ])
      expect(settings.disabledPromptSections()).toEqual(["later-section", "logging"])
      expect(configDispatch).toHaveBeenCalledTimes(3)
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "disabledPromptSections", expected: { kind: "value", value: ["later-section", "design", "logging"] }, desired: ["later-section", "logging"] } })
      dispose()
    })
  })

  it("waits for matching publication before allowing a following mutation", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch, publishConfig } = createModal()
      configDispatch.mockResolvedValueOnce({ kind: "committed", revision: 2 })
      const first = settings.update("showThinking", false)
      await Promise.resolve()
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", setting: { id: "showThinking", expected: { kind: "value", value: true }, desired: false } })
      expect(settings.values.showThinking).toBe(true)
      publishConfig({ revision: 2, values: configValues({ showThinking: false }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      await first
      await settings.update("diffColors", "standard")
      expect(configDispatch).toHaveBeenCalledTimes(2)
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "diffColors", expected: { kind: "value", value: "theme" }, desired: "standard" } })
      dispose()
    })
  })

  it("targets active-profile boolean writes and waits for profile publication", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch, publishConfig } = createModal()
      publishConfig({ revision: 2, values: configValues({ profiles: { work: profileConfig() } }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      configDispatch.mockResolvedValueOnce({ kind: "committed", revision: 3 })

      const update = settings.updateProfileBoolean("work", "gitAiAttribution", true)
      await Promise.resolve()

      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { id: "gitAiAttribution", expected: { kind: "value", value: false }, desired: true } })
      expect(settings.profileBoolean("work", "gitAiAttribution")).toBe(false)
      publishConfig({ revision: 3, values: configValues({ profiles: { work: profileConfig(3_900, true) } }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      expect(await update).toEqual({ ok: true })
      expect(settings.profileBoolean("work", "gitAiAttribution")).toBe(true)
      dispose()
    })
  })
  it("writes project settings to the connected project scope and reads the resolved values", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { settings, configDispatch, publishConfig } = createModal()
      publishConfig({ revision: 2, values: configValues({ autoDeleteSessionDays: 0 }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      const committed = Promise.withResolvers<{ kind: "committed"; revision: number }>()
      configDispatch.mockImplementationOnce(() => committed.promise)

      const update = settings.updateProjectSetting("autoDeleteSessionDays", 14)
      await Promise.resolve()

      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target: { kind: "project" }, setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 0 }, desired: 14 } })
      expect(settings.projectSetting("autoDeleteSessionDays")).toBe(0)
      publishConfig({ revision: 3, values: configValues({ autoDeleteSessionDays: 14 }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
      committed.resolve({ kind: "committed", revision: 3 })
      expect(await update).toEqual({ ok: true })
      expect(settings.projectSetting("autoDeleteSessionDays")).toBe(14)
      dispose()
    })
  })
})
