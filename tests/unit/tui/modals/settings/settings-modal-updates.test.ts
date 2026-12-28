import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { activate, clearMocks, createModal, flush, fontStatus, installBundledFont, okWrite, rowOf, valueOf, type WriteResult } from "./_settings-modal-fixtures.js"

describe("useSettingsModal updates", () => {
  it.each([false, true])("reports a completed font install only while the settings dialog stays open (closed=%s)", async (closed) => {
    clearMocks()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof installBundledFont>>>()
    installBundledFont.mockImplementationOnce(() => pending.promise)
    await createRoot(async (dispose) => {
      const { modal, modals, showToast } = createModal()
      modal.openSettingsModal()
      expect(rowOf(modal, "font").kind).toBe("action")
      expect(valueOf(modal, "font")).toBe("Not installed")
      activate(modal, "font")
      expect(installBundledFont).toHaveBeenCalledTimes(1)
      if (closed) modals.input({ name: "escape" })

      pending.resolve({ status: { ...fontStatus, installed: true, missingFiles: [] }, installedFiles: [], targetDir: "/scratch/fonts", warnings: [] })
      await flush()

      if (closed) expect(showToast).not.toHaveBeenCalled()
      else {
        expect(valueOf(modal, "font")).toBe("Installed")
        expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Installed font", variant: "success" }))
      }
      dispose()
    })
  })

  it("keeps Automatic updates unavailable and inert before the runtime snapshot hydrates", () => {
    clearMocks()
    createRoot((dispose) => {
      const { modal, modals, setUpdateAutoInstall } = createModal()
      modal.openSettingsModal()

      activate(modal, "Status & updates")
      expect(rowOf(modal, "auto-install").unavailableReason?.()).toBeDefined()
      const view = modal.settingsView()
      if (view.kind !== "list") throw new Error("Expected update settings")
      const index = view.rows?.findIndex((row) => row.id === "auto-install") ?? -1
      expect(index).toBeGreaterThanOrEqual(0)
      for (let movement = 0; movement < index; movement++) modals.input({ name: "down" })
      modals.input({ name: "return" })
      expect(setUpdateAutoInstall).not.toHaveBeenCalled()

      // The row still takes the cursor and refuses activation by any path.
      modal.activateSettingsRow(index)
      expect(modal.settingsModalCursor()).toBe(index)
      expect(setUpdateAutoInstall).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("publishes automatic updates only through the runtime command", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, setUpdateAutoInstall } = createModal({ initialUpdateAutoInstall: true })
      modal.openSettingsModal()

      activate(modal, "auto-install")
      await flush()

      expect(setUpdateAutoInstall).toHaveBeenCalledWith(true, false)
      const row = rowOf(modal, "auto-install")
      expect(row.kind).toBe("cycle")
      expect(row.label).toBe("Automatic updates")
      expect(valueOf(modal, "auto-install")).toBe("Off")
      expect(row.unavailableReason?.()).toBeUndefined()
      dispose()
    })
  })

  // The inert-toggle case: with the environment holding auto-install off, a row
  // that read the effective policy could never flip, and a toast that reported
  // a bare success described a change the user could not see anywhere.
  it("writes the durable value and names the override while the environment holds updates off", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, showToast, setUpdateAutoInstall } = createModal({ initialUpdateAutoInstall: false, updateOverrideHoldsOff: true })
      modal.openSettingsModal()
      expect(valueOf(modal, "auto-install")).toBe("Off")
      expect(rowOf(modal, "auto-install").override?.()).toContain("Off for this run by the environment")

      activate(modal, "auto-install")
      await flush()

      expect(setUpdateAutoInstall).toHaveBeenCalledWith(false, true)
      expect(valueOf(modal, "auto-install")).toBe("On")
      expect(rowOf(modal, "auto-install").override?.()).toContain("Off for this run by the environment")
      expect(showToast).toHaveBeenCalledWith({
        message: "Automatic updates on for future runs; still off for this run by the environment",
        variant: "success",
      })
      activate(modal, "auto-install")
      await flush()
      expect(setUpdateAutoInstall).toHaveBeenLastCalledWith(true, false)
      expect(valueOf(modal, "auto-install")).toBe("Off")
      expect(showToast).toHaveBeenLastCalledWith({ message: "Automatic updates off", variant: "success" })
      dispose()
    })
  })

  it.each([false, true])("reports an update policy failure (closed=%s)", async (close) => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, showToast, setUpdateAutoInstall } = createModal({ initialUpdateAutoInstall: true })
      setUpdateAutoInstall.mockImplementationOnce(async () => ({ ok: false, error: new Error("runtime refused") }))
      modal.openSettingsModal()

      activate(modal, "auto-install")
      if (close) modal.closeSettingsModal()
      await flush()

      expect(showToast).toHaveBeenCalledWith({ message: "Automatic updates update failed: runtime refused", variant: "error" })
      expect(valueOf(modal, "auto-install")).toBe("On")
      dispose()
    })
  })

  it("suppresses a second update toggle while the first request is pending", async () => {
    clearMocks()
    const pending = Promise.withResolvers<WriteResult>()
    await createRoot(async (dispose) => {
      const { modal, setUpdateAutoInstall } = createModal({ initialUpdateAutoInstall: true })
      setUpdateAutoInstall.mockImplementationOnce(() => pending.promise)
      modal.openSettingsModal()

      activate(modal, "auto-install")
      activate(modal, "auto-install")
      expect(setUpdateAutoInstall).toHaveBeenCalledTimes(1)

      pending.resolve(okWrite)
      await flush()
      dispose()
    })
  })
})
