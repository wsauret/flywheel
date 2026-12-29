import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { RuntimeAuthStatusScope, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { createAuthStatusCache } from "../../../../../src/tui/hooks/state/create-auth-status-cache.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { createModal as createAuthModal, currentAuthStatuses, rowIndexOf, setAuthStatuses } from "../../modals/auth/auth-modal-test-harness.js"
import { activate, createModal as createSettingsModal, rowOf, valueOf } from "../../modals/settings/_settings-modal-fixtures.js"

const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve() }

const PROFILES = [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }]
function view(id = "default"): RuntimeAuthView {
  return {
    providers: currentAuthStatuses(), warnings: [], authFilePath: "/scratch/auth/auth.json",
    profile: { ...PROFILES.find((profile) => profile.id === id)!, source: "sticky", availableProfiles: PROFILES },
    subscriptionSpendConsent: { kind: "available", profileId: id, usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
  }
}

/** The terminal's auth reading while the chat in front changes. The defaults answer at once; a chat answers on `answer`. */
async function withFront(run: (rig: {
  readonly auth: ReturnType<typeof createAuthStatusCache>["view"]
  readonly open: (id: string) => Promise<void>
  readonly answer: (id: string, auth?: RuntimeAuthView) => Promise<void>
  readonly fail: (id: string) => Promise<void>
}) => Promise<void>): Promise<void> {
  setAuthStatuses()
  await new Promise<void>((resolve, reject) => {
    createRoot((dispose) => {
      const [front, setFront] = createSignal<string>()
      const reads = new Map<string, PromiseWithResolvers<RuntimeAuthView>>()
      const read = async (scope: RuntimeAuthStatusScope) => {
        if (scope.kind === "defaults") return { snapshotPosition: 0, auth: view() }
        const answer = Promise.withResolvers<RuntimeAuthView>()
        reads.set(scope.sessionId, answer)
        return { snapshotPosition: 0, auth: await answer.promise }
      }
      const cache = createAuthStatusCache({
        appService: { onLane: fakeLanes().onLane, subscribe: () => () => {}, query: runtimeQuery({ authStatusSnapshot: ({ scope }) => read(scope) }) },
        foregroundId: front,
      })
      void settle().then(() => run({
        auth: cache.view,
        open: async (id) => { setFront(id); await settle() },
        answer: async (id, auth = view()) => { reads.get(id)?.resolve(auth); await settle() },
        fail: async (id) => { reads.get(id)?.reject(new Error("offline")); await settle() },
      })).then(resolve, reject).finally(dispose)
    })
  })
}

describe("a dialog that is open while the chat in front changes", () => {
  test("Authentication keeps its rows and highlight, and starts no login until the new chat's auth is known", async () => {
    await withFront(async ({ auth, open, answer }) => {
      const { modal, sent } = createAuthModal("default", undefined, { auth })
      modal.openAuthModal()
      await settle()
      modal.focusProvider("exa")
      const cursor = modal.authModalCursor()
      const rows = modal.authRows().length
      await open("a")
      expect([modal.authRows().length, modal.authModalCursor()]).toEqual([rows, cursor])
      modal.selectProvider(rowIndexOf(modal, "github_copilot"))
      await settle()
      expect(sent("auth.login")).toEqual([])
      expect(modal.authView().kind).toBe("list")
      await answer("a")
      expect(modal.authRows()).toHaveLength(rows)
      modal.selectProvider(rowIndexOf(modal, "github_copilot"))
      await settle()
      expect(sent("auth.login")).toMatchObject([{ providerId: "github_copilot", profileId: "default" }])
    })
  })

  test("a half-typed key stays for the same profile and account, waits to be saved, and leaves for another profile", async () => {
    await withFront(async ({ auth, open, answer }) => {
      const { modal, modals, sent, showToast } = createAuthModal("default", undefined, { auth })
      modal.openAuthModal()
      await settle()
      modal.selectProvider(rowIndexOf(modal, "exa"))
      for (const letter of "typed-key") modals.input({ name: letter, sequence: letter })
      expect(modal.apiKeyDraft()).toBe("typed-key")
      await open("a")
      expect([modal.authView().kind, modal.apiKeyDraft()]).toEqual(["api-key-input", "typed-key"])
      modals.input({ name: "return" })
      await settle()
      expect(sent("auth.login")).toEqual([])
      expect([modal.authView().kind, modal.apiKeyDraft()]).toEqual(["api-key-input", "typed-key"])
      await answer("a")
      expect([modal.authView().kind, modal.apiKeyDraft()]).toEqual(["api-key-input", "typed-key"])
      expect(showToast).not.toHaveBeenCalled()
      await open("b")
      await answer("b", view("work"))
      expect([modal.authView().kind, modal.apiKeyDraft()]).toEqual(["list", ""])
      expect(sent("auth.login")).toEqual([])
    })
  })

  test("Settings keeps its profile values, and its profile rows wait for the new chat's profile", async () => {
    await withFront(async ({ auth, open, answer }) => {
      const settings = createSettingsModal({ auth })
      settings.modal.openSettingsModal()
      const ids = ["auth-profile", "project-profile", "git-ai-attribution", "allow-training-routes"]
      const values = () => ids.map((id) => valueOf(settings.modal, id))
      const before = values()
      expect(before[0]).toBe("Default")
      await open("a")
      expect(values()).toEqual(before)
      // An unavailable row would show N/A in place of its value.
      expect(ids.map((id) => rowOf(settings.modal, id).unavailableReason?.())).toEqual(ids.map(() => undefined))
      activate(settings.modal, "git-ai-attribution")
      await settle()
      expect(settings.configDispatch).not.toHaveBeenCalled()
      await answer("a")
      expect(values()).toEqual(before)
      activate(settings.modal, "git-ai-attribution")
      await settle()
      expect(settings.configDispatch).toHaveBeenCalledTimes(1)
    })
  })

  test("the pickers of profiles keep their rows and highlight, and no key changes a profile until the new chat's is known", async () => {
    await withFront(async ({ auth, open, answer }) => {
      const settings = createSettingsModal({ auth })
      settings.modal.openSettingsModal()
      activate(settings.modal, "project-profile")
      settings.modals.input({ name: "down" })
      settings.modals.input({ name: "down" })
      const picker = () => { const current = settings.modal.settingsView(); return current.kind === "single-select" ? [current.result.rows.length, current.cursor] : current.kind }
      const before = picker()
      expect(before).toEqual([3, 2])
      await open("a")
      expect(picker()).toEqual(before)
      settings.modals.input({ name: "return" })
      expect(picker()).toEqual(before)
      expect(settings.dispatch).not.toHaveBeenCalled()
      await answer("a")
      settings.modals.input({ name: "return" })
      expect(settings.dispatch.mock.calls).toEqual([[{ type: "auth.profile.bind_current_project", scope: { kind: "defaults" }, id: "work" }]])

      settings.modal.closeSettingsModal()
      settings.modal.openSettingsModal()
      activate(settings.modal, "auth-profiles")
      settings.modals.input({ name: "down" })
      const manage = picker()
      expect(manage).toEqual([3, 1])
      await open("b")
      expect(picker()).toEqual(manage)
      for (const name of ["r", "d", "return"]) settings.modals.input({ name })
      expect(picker()).toEqual(manage)
      await answer("b")
      settings.modals.input({ name: "r" })
      expect(settings.modal.settingsView()).toMatchObject({ kind: "edit", label: "Rename Profile" })
    })
  })

  test("the Active profile picker keeps its rows, and selects nothing until the new chat's profile is known", async () => {
    await withFront(async ({ auth, open, answer }) => {
      const settings = createSettingsModal({ auth })
      settings.profileModal.openProfileSwitcher()
      const rows = () => settings.profileModal.profileModalResult().rows.length
      settings.modals.input({ name: "down" })
      expect([rows(), settings.profileModal.profileModalCursor()]).toEqual([2, 1])
      await open("a")
      expect([rows(), settings.profileModal.profileModalCursor()]).toEqual([2, 1])
      settings.modals.input({ name: "return" })
      expect(settings.profileModal.profileModalResult().scopeFor).toBeUndefined()
      await answer("a")
      settings.modals.input({ name: "return" })
      expect(settings.profileModal.profileModalResult().scopeFor).toBe("Work")
    })
  })
})