import { describe, expect, it, mock, type Mock } from "bun:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { createSignal } from "solid-js"
import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { createSettingsTree } from "../../../../src/tui/hooks/overlays/modals/settings/settings-tree.js"
import { runtimeDispatch, type DispatchAnswer } from "../../../helpers/runtime-dispatch.js"
import { configValues } from "./settings/_settings-modal-fixtures.js"

import { RENAMED_THEME_IDS } from "../../../../src/protocol/settings/themes.js"
const { ThemeProvider, useTheme } = await import("../../../../src/tui/context/theme.js")
const { useThemeModal } = await import("../../../../src/tui/hooks/overlays/modals/use-theme-modal.js")
type ThemeModal = ReturnType<typeof useThemeModal>

async function mountedThemeModal(run: (harness: {
  modals: ReturnType<typeof createModalStack>
  modal: ThemeModal
  showToast: ReturnType<typeof mock>
  configDispatch: Mock<DispatchAnswer<"config.mutate">>
  themeName: () => string
  publishTheme: (theme: string) => void
}) => void | Promise<void>, authoredTheme: string | null = "flywheel"): Promise<void> {
  const modals = createModalStack()
  const showToast = mock(() => {})
  const [config, setConfig] = createSignal({ revision: 1, values: { ...configValues(), theme: authoredTheme ?? undefined }, status: { kind: "valid" } as const, warnings: [], diagnostics: [] })
  const configDispatch = mock<DispatchAnswer<"config.mutate">>(async () => ({ kind: "committed", revision: config().revision + 1 } as const))
  let publication = Promise.withResolvers<void>()
  let modal!: ThemeModal
  let themeName!: () => string
  const result = await testRender(() => {
    const settingsTree = createSettingsTree(modals)
    settingsTree.bindRoot({ open: () => { modals.replace("settings") }, isOpen: () => modals.stack[0]?.element === "settings" })
    function Harness() {
      const themeCtx = useTheme()
      modal = useThemeModal({
        config: {
          view: config,
          settlePublication: async (command, revision) => {
            if (config().revision < revision) await publication.promise
            return command.type === "config.mutate" && command.setting.id === "theme" && config().values.theme === command.setting.desired
          },
        },
        appService: { dispatch: runtimeDispatch({ "config.mutate": configDispatch }) },
        modal: settingsTree.childModal,
        renderModal: () => "mock-theme-modal",
        showToast,
      })
      themeName = () => themeCtx.themeName
      return null
    }
    return createComponent(ThemeProvider, { mode: "dark", themeName: "flywheel", config, get children() { return createComponent(Harness, {}) } })
  }, { width: 20, height: 3 })
  try {
    await run({
      modals, modal, showToast, themeName, configDispatch,
      publishTheme: (theme) => {
        setConfig({ ...config(), revision: config().revision + 1, values: { ...config().values, theme } })
        publication.resolve()
        publication = Promise.withResolvers<void>()
      },
    })
  } finally {
    result.renderer.destroy()
    await result.renderer.closed
  }
}

function themeRowIndex(modal: ThemeModal, themeName: string): number {
  const row = modal.themeModalResult().rows.find((candidate) => candidate.kind === "option" && candidate.option.value === themeName)
  if (row?.kind !== "option") throw new Error(`Theme row not found: ${themeName}`)
  return row.rowIndex
}

describe("useThemeModal", () => {
  it("reads a theme id saved before the 2026-10-27 rename as its renamed theme", async () => {
    for (const [savedId, renamedId] of RENAMED_THEME_IDS) {
      await mountedThemeModal(async ({ modal, themeName }) => {
        expect(themeName()).toBe(renamedId)
        modal.openThemeModal()
        expect(modal.themeModalCursor()).toBe(themeRowIndex(modal, renamedId))
      }, savedId)
    }
  })

  it("creates an absent-value mutation for an unauthored theme", async () => {
    await mountedThemeModal(async ({ modals, modal, publishTheme, configDispatch }) => {
      modal.openThemeModal()
      modal.selectThemeRow(themeRowIndex(modal, "twilight"))
      expect(modals.stack).toHaveLength(0)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", setting: { id: "theme", expected: { kind: "absent" }, desired: "twilight" } })
      publishTheme("twilight")
      await nextTurn()
    }, null)
  })

  it("coalesces moves during publication and keeps the last highlight after close", async () => {
    await mountedThemeModal(async ({ modals, modal, publishTheme, configDispatch, themeName, showToast }) => {
      modal.openThemeModal()
      modals.input({ name: "down" })
      modals.input({ name: "down" })
      modals.input({ name: "down" })
      await nextTurn()
      expect(configDispatch).toHaveBeenCalledTimes(1)
      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", setting: { id: "theme", expected: { kind: "value", value: "flywheel" }, desired: "twilight" } })
      expect(themeName()).toBe("flywheel")
      expect(modals.stack).toHaveLength(2)
      expect(modal.themeModalCursor()).toBe(themeRowIndex(modal, "flywheel") + 3)
      const selected = modal.themeModalResult().rows[modal.themeModalCursor()]
      if (selected?.kind !== "option") throw new Error("Expected theme option")
      publishTheme("twilight")
      await nextTurn()
      expect(configDispatch).toHaveBeenCalledTimes(2)
      expect(configDispatch).toHaveBeenLastCalledWith({ type: "config.mutate", setting: { id: "theme", expected: { kind: "value", value: "twilight" }, desired: selected.option.value } })
      modals.clear()
      publishTheme(selected.option.value)
      await nextTurn()
      expect(themeName()).toBe(selected.option.value)
      expect(modals.stack).toHaveLength(0)
      expect(showToast).not.toHaveBeenCalled()
      modal.openThemeModal()
      modal.selectThemeRow(themeRowIndex(modal, "flywheel"))
      expect(configDispatch).toHaveBeenCalledTimes(3)
      publishTheme("flywheel")
      await nextTurn()
      expect(themeName()).toBe("flywheel")
    })
  })

  it("reports a write failure after closing and returns to the saved theme", async () => {
    await mountedThemeModal(async ({ modals, modal, showToast, themeName, configDispatch }) => {
      configDispatch.mockRejectedValueOnce(new Error("disk unavailable"))
      modal.openThemeModal()
      modals.input({ name: "down" })
      modals.clear()
      await nextTurn()
      expect(themeName()).toBe("flywheel")
      expect(modal.themeModalCursor()).toBe(themeRowIndex(modal, "flywheel"))
      expect(showToast).toHaveBeenCalledWith({ message: "Theme selection failed: disk unavailable", variant: "error" })
    })
  })
})