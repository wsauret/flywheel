import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal, runWithOwner } from "solid-js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { activate, clearMocks, createModal, flush, rowOf, valueOf } from "./_settings-modal-fixtures.js"
import { createAuthProfileSelection } from "../../../../../src/tui/hooks/overlays/modals/profile/auth-profile-selection.js"
import type { RuntimeAuthProfileRenameResult } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"

function deletionOf(modal: ReturnType<typeof createModal>["modal"]) {
  const view = modal.settingsView()
  if (view.kind !== "profile-deletion") throw new Error(`Expected the profile deletion question, not ${view.kind}`)
  return view.question
}

describe("useSettingsModal auth profiles", () => {
  it("cycles the active profile training-route policy under Privacy & reporting", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, configDispatch } = createModal()
      modal.openSettingsModal()

      activate(modal, "Privacy & reporting")
      expect(modal.settingsView()).toMatchObject({ label: "Privacy & reporting" })
      const row = rowOf(modal, "allow-training-routes")
      expect(row.label).toBe("Allow training routes")
      expect(row.description).toBe("Use model routes whose providers may train on what you send.")
      expect(valueOf(modal, "allow-training-routes")).toBe("Off")
      expect(row.scopeMark?.()).toBe("Default")

      activate(modal, "allow-training-routes")
      await flush()

      expect(configDispatch).toHaveBeenCalledWith({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "allowTrainingRoutes", expected: { kind: "value", value: false }, desired: true } })
      expect(valueOf(modal, "allow-training-routes")).toBe("On")
      dispose()
    })
  })

  it("shows the existing unavailable feedback when profile configuration is unavailable", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, configDispatch } = createModal({ configStatus: { kind: "disposed", message: "The configuration owner is disposed." } })
      modal.openSettingsModal()

      const row = rowOf(modal, "allow-training-routes")
      expect(valueOf(modal, "allow-training-routes")).toBe("N/A")
      expect(row.unavailableReason?.()).toBe("The configuration owner is disposed.")
      activate(modal, "allow-training-routes")
      await flush()
      expect(configDispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("keeps create profile open with the runtime refusal inline", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch } = createModal()
      dispatch.mockResolvedValueOnce({ ok: false, error: "runtime refused" })
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "down" })
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      for (const character of "next") modals.input({ name: character, raw: character })
      modals.input({ name: "return" })
      await flush()

      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.create", scope: { kind: "defaults" }, displayName: "next" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", error: "runtime refused" })
      dispose()
    })
  })

  it("renders the default profile as Default and renames the profile under the option cursor", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch } = createModal()
      const pending = Promise.withResolvers<RuntimeAuthProfileRenameResult>()
      dispatch.mockImplementationOnce(() => pending.promise)
      modal.openSettingsModal()
      expect(valueOf(modal, "auth-profile")).toBe("Default")
      activate(modal, "auth-profiles")
      const select = modal.settingsView()
      if (select.kind !== "single-select") throw new Error("Expected profile selector")
      expect(select.result.rows.flatMap((row) => row.kind === "option" ? [row.option.title] : [])).toEqual(["Default", "Work", "Create Profile"])

      modals.input({ name: "down" })
      modals.input({ name: "r", raw: "r" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", current: "Work", presentation: { value: "Work" } })
      for (const character of "Work Account") modals.input({ name: character === " " ? "space" : character.toLowerCase(), raw: character })
      modals.input({ name: "escape" })
      expect(valueOf(modal, "auth-profiles")).toBe("→")
      expect(modal.settingsBusy()).toBe("Saving...")
      pending.resolve({ id: "work", displayName: "Work Account" })
      await flush()
      expect(modal.settingsBusy()).toBeUndefined()

      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.rename", scope: { kind: "defaults" }, id: "work", displayName: "Work Account" })
      expect(modal.settingsView().kind).toBe("list")
      dispose()
    })
  })

  it("confirms deletion from the profile cursor without rerunning closed confirmations", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query, showToast } = createModal()
      // Each preview counts the reads of its kind, so a confirmation that was
      // closed and still derives its view shows on its own preview.
      const reads: number[] = []
      query.mockImplementation(async () => {
        const index = reads.push(0) - 1
        return {
          get kind() { reads[index]! += 1; return "automatic" as const },
          source: { id: "work", displayName: "Work" },
          successor: { id: "default", displayName: "Default" },
        }
      })
      // The terminal keypress listener runs with no Solid owner.
      const press = (name: string) => runWithOwner(null, () => modals.input({ name, raw: name }))
      const closedConfirmations = 5
      for (let opened = 0; opened < closedConfirmations; opened += 1) {
        modal.openSettingsModal()
        activate(modal, "auth-profiles")
        press("down")
        press("d")
        await flush()
        expect(deletionOf(modal).preview.kind).toBe("ready")
        press("escape")
        press("escape")
        expect(modals.stack).toHaveLength(0)
      }

      const readsOfClosed = () => reads.slice(0, closedConfirmations).reduce((sum, count) => sum + count, 0)
      const before = readsOfClosed()
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      press("down")
      const choice = modal.settingsView()
      if (choice.kind !== "single-select") throw new Error("Expected profile selector")
      expect(choice.hotkeyHint).toContain("d delete")
      const cursorRow = choice.result.rows[choice.cursor]
      expect(cursorRow?.kind === "option" ? cursorRow.option.title : "").toBe("Work")
      press("down")
      const createChoice = modal.settingsView()
      if (createChoice.kind !== "single-select") throw new Error("Expected profile selector")
      expect(createChoice.hotkeyHint).not.toContain("d delete")
      press("up")
      press("d")
      await flush()
      expect(deletionOf(modal)).toMatchObject({ choice: "cancel", preview: { kind: "ready" } })
      press("left")
      press("enter")
      await flush()

      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "work", successorId: "default" })
      expect(showToast).toHaveBeenCalledWith({ message: "Profile Work deleted", variant: "success" })
      expect(readsOfClosed()).toBe(before)
      dispose()
    })
  })

  it("restores the saved profile after a refused rename and explains the failure", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const authView = {
        providers: [],
        warnings: [],
        profile: { id: "default", displayName: "Default", source: "environment" as const, availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] },
        subscriptionSpendConsent: { kind: "available" as const, profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
      }
      const { modal, modals, dispatch, showToast } = createModal({ authView })
      dispatch.mockRejectedValueOnce(new Error("cannot rename the environment-selected auth profile"))
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "r", raw: "r" })
      modals.paste("New name")
      modals.input({ name: "return" })
      await flush()

      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.rename", scope: { kind: "defaults" }, id: "default", displayName: "New name" })
      expect(modal.settingsView().kind).toBe("list")
      expect(valueOf(modal, "auth-profile")).toBe("Default (environment)")
      expect(showToast).toHaveBeenCalledWith({ message: "cannot rename the environment-selected auth profile", variant: "error" })
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "d", raw: "d" })
      expect(modal.settingsView().kind).toBe("single-select")
      expect(dispatch).toHaveBeenCalledTimes(1)
      dispose()
    })
  })

  it("deletes the last profile with a fresh Default and cancels a pending preview", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query } = createModal()
      const preview = { kind: "fresh-default", source: { id: "default", displayName: "Default" } } as const
      query.mockResolvedValue(preview)
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "d", raw: "d" })
      expect(deletionOf(modal)).toMatchObject({ choice: "cancel", preview: { kind: "reading" } })
      // Nothing can be confirmed yet, so the highlight stays on Cancel when the preview arrives.
      modals.input({ name: "tab" })
      expect(deletionOf(modal).choice).toBe("cancel")
      modals.input({ name: "escape" })
      await flush()
      expect(modal.settingsView().kind).toBe("list")
      expect(dispatch).not.toHaveBeenCalled()
      activate(modal, "auth-profiles")
      modals.input({ name: "d", raw: "d" })
      await flush()
      expect(deletionOf(modal)).toMatchObject({ choice: "cancel", preview: { kind: "ready", value: { kind: "fresh-default" } } })
      modals.input({ name: "tab" })
      modals.input({ name: "enter" })
      expect(deletionOf(modal).deleting).toBe(true)
      for (const name of ["escape", "left", "enter"]) modals.input({ name })
      modal.closeSettingsModal()
      expect(modals.stack).toHaveLength(1)
      expect(deletionOf(modal)).toMatchObject({ deleting: true, choice: "confirm" })
      expect(modal.settingsBusy()).toBe("Deleting...")
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "default", successorId: null })
      dispose()
    })
  })

  it("requires a destination and preserves the source and destination through failure", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query } = createModal()
      query.mockResolvedValue({ kind: "choose", source: { id: "work", displayName: "Work" }, candidates: [{ id: "personal", displayName: "Personal" }, { id: "other", displayName: "Other" }] })
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "down" })
      modals.input({ name: "d", raw: "d" })
      await flush()
      modals.input({ name: "tab" })
      modals.input({ name: "enter" })
      expect(dispatch).not.toHaveBeenCalled()
      modals.input({ name: "down" })
      dispatch.mockRejectedValueOnce(new Error("cleanup failed"))
      modals.input({ name: "enter" })
      modals.input({ name: "enter" })
      await flush()
      expect(deletionOf(modal)).toMatchObject({ successorId: "personal", error: "cleanup failed", choice: "confirm", deleting: false, preview: { kind: "ready" } })
      modals.input({ name: "enter" })
      await flush()
      expect(dispatch).toHaveBeenCalledTimes(2)
      expect(dispatch).toHaveBeenLastCalledWith({ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "work", successorId: "personal" })
      expect(modal.settingsView().kind).toBe("list")
      dispose()
    })
  })

  it("retries preview failure without mutating and restores Cancel as the default", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query } = createModal()
      query.mockRejectedValueOnce(new Error("preview unavailable"))
      modal.openSettingsModal()
      activate(modal, "auth-profiles")
      modals.input({ name: "down" })
      modals.input({ name: "d", raw: "d" })
      await flush()
      expect(deletionOf(modal).preview).toMatchObject({ kind: "failed", cause: new Error("preview unavailable") })
      modals.input({ name: "tab" })
      modals.input({ name: "enter" })
      expect(deletionOf(modal)).toMatchObject({ choice: "cancel", preview: { kind: "reading" } })
      await flush()
      expect(deletionOf(modal)).toMatchObject({ choice: "cancel", preview: { kind: "ready" } })
      expect(modals.stack).toHaveLength(1)
      modals.input({ name: "enter" })
      await flush()
      expect(modal.settingsView().kind).toBe("list")
      expect(query).toHaveBeenCalledTimes(2)
      expect(dispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("keeps reserved profile names distinct from actions and the unbound sentinel", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const authView = {
        providers: [],
        profile: {
          id: "create-profile",
          displayName: "Create Profile",
          source: "sticky" as const,
          availableProfiles: [{ id: "create-profile", displayName: "Create Profile" }, { id: "__unbound", displayName: "Unbound Profile" }],
          projectBinding: "__unbound",
        },
        warnings: [],
        subscriptionSpendConsent: { kind: "available" as const, profileId: "create-profile", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
      }
      const { modal, modals, dispatch, profileModal } = createModal({ authView })
      modal.openSettingsModal()

      activate(modal, "auth-profiles")
      let select = modal.settingsView()
      if (select.kind !== "single-select") throw new Error("Expected profile selector")
      expect(select.result.rows.flatMap((row) => row.kind === "option" ? [row.option.id] : [])).toEqual(["profile:create-profile", "profile:__unbound", "action:create-profile"])

      modals.input({ name: "return" })
      expect(modal.settingsView()).toMatchObject({ kind: "edit", label: "Rename Profile", current: "Create Profile" })
      modals.input({ name: "escape" })
      activate(modal, "auth-profile")
      expect(profileModal.profileModalResult().rows.map((row) => row.id)).toEqual(["create-profile", "__unbound"])
      modals.input({ name: "return" })
      expect(dispatch).not.toHaveBeenCalled()
      modals.input({ name: "return" })
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "create-profile" })

      modal.openSettingsModal()
      activate(modal, "project-profile")
      select = modal.settingsView()
      if (select.kind !== "single-select") throw new Error("Expected project profile selector")
      expect(select.result.rows.flatMap((row) => row.kind === "option" ? [row.option.id] : [])).toEqual(["sentinel:unbound", "profile:create-profile", "profile:__unbound"])
      // The picker opens on the binding in force, not on its first row.
      const bound = select.result.rows[select.cursor]
      expect(bound?.kind === "option" ? bound.option.id : undefined).toBe("profile:__unbound")
      for (const character of "Unbound") modals.input({ name: character.toLowerCase(), raw: character })
      modals.input({ name: "return" })
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.bind_current_project", scope: { kind: "defaults" }, id: "__unbound" })
      dispose()
    })
  })

  it("selects the foreground profile with session scope", async () => {
    clearMocks()
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch } = createModal({ foregroundSessionId: "tab-1" })
      modal.openSettingsModal()
      expect(rowOf(modal, "auth-profile").scopeMark?.()).toBe("This session")
      activate(modal, "auth-profile")
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      expect(dispatch).not.toHaveBeenCalled()
      modals.input({ name: "return" })
      await flush()

      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "session", sessionId: "tab-1" }, id: "work" })
      dispose()
    })
  })

  it("forces consent review after selecting the active profile", async () => {
    const dispatch = runtimeDispatch({ "auth.profile.select": async () => ({ id: "work" }) })
    const reviewActiveProfile = mock(async () => true)
    const [foregroundSessionId] = createSignal<string | undefined>("chat-1")
    const selection = createAuthProfileSelection({
      appService: { dispatch },
      foregroundSessionId,
      showToast: mock(() => {}),
      reviewActiveProfile,
    })

    await selection.select("work", "Work")

    expect(reviewActiveProfile).toHaveBeenCalledTimes(1)
  })
})
