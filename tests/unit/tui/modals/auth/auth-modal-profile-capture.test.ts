import { currentHeld } from "../../../../helpers/current-held.js"
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthLoginResult } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import { clearMocks, createModal, currentAuthStatuses, flush, rowIndexOf, runtimeLogin, setAuthStatuses } from "./auth-modal-test-harness.js"

function auth(id: string, label?: string): RuntimeAuthView {
  if (label) setAuthStatuses({ providerId: "opencode_go", source: "stored_key", accounts: [
    { instanceId: "one", accountCorrelationId: `${id}-one`, identity: "key ending 1234", label, displayLabel: label, expired: false, source: "stored_key" },
  ] })
  else setAuthStatuses()
  return {
    providers: currentAuthStatuses(), warnings: [],
    profile: { id, displayName: id, source: "sticky", availableProfiles: [{ id, displayName: id }] },
    subscriptionSpendConsent: { kind: "available", profileId: id, usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [] },
  }
}

describe("auth modal profile capture", () => {
  beforeEach(clearMocks)

  it("pins action order from the first inventory of each profile", async () => {
    await createRoot(async (dispose) => {
      try {
        const inventory = (id: string, source: "unconfigured" | "invalid") => {
          const view = auth(id)
          setAuthStatuses({ providerId: "openai_api", source: "stored_key" }, { providerId: "google_api", source })
          return { ...view, providers: currentAuthStatuses() }
        }
        const [published, publish] = createSignal(inventory("Personal", "unconfigured"))
        const { modal } = createModal("default", published)
        modal.openAuthModal()
        await flush()
        publish(inventory("Personal", "invalid"))
        expect(rowIndexOf(modal, "openai_api")).toBeLessThan(rowIndexOf(modal, "google_api"))
        publish(inventory("Work", "invalid"))
        expect(rowIndexOf(modal, "google_api")).toBeLessThan(rowIndexOf(modal, "openai_api"))
      } finally { dispose() }
    })
  })

  it("returns from settings to the same account as siblings come and go", async () => {
    await createRoot(async (dispose) => {
      try {
        const single = auth("Personal", "Home")
        const grouped = { ...single, providers: single.providers.map(provider => {
          const [account] = provider.accounts
          return account ? { ...provider, accounts: [account, { ...account, instanceId: "two", accountCorrelationId: "Personal-two" }] } : provider
        }) }
        const [published, publish] = createSignal(single)
        const { modal, modals } = createModal("default", published)
        modal.openAuthModal()
        await flush()
        const selected = () => modal.authRows()[modal.authModalCursor()]
        modal.selectProvider(rowIndexOf(modal, "opencode_go"))
        expect(modal.authView().kind).toBe("provider-settings")
        publish(grouped)
        modals.input({ name: "left" })
        expect(selected()).toMatchObject({ kind: "account", account: { instanceId: "one" } })
        modals.input({ name: "return" })
        publish(single)
        modals.input({ name: "backspace" })
        expect(selected()).toMatchObject({ kind: "provider", option: { id: "opencode_go" } })
        modals.input({ name: "return" })
        publish(auth("Personal"))
        expect(modal.authView().kind).toBe("list")
        expect(selected()?.kind).toBe("provider")
      } finally { dispose() }
    })
  })

  it("reads and edits the New chats account after setup, not the chat account", async () => {
    await createRoot(async (dispose) => {
      const personal = auth("Personal", "Home")
      const [defaults, publish] = createSignal(auth("Work"))
      const { modal, modals, sent } = createModal("default", () => personal)
      modal.openAvailableModels(true, { held: () => currentHeld(defaults()), refresh: async () => {} })
      modals.input({ name: "return" })
      expect(modal.authView().kind).toBe("list")
      await flush()
      publish(auth("Work", "Office"))
      modal.selectProvider(rowIndexOf(modal, "opencode_go"))
      modals.input({ name: "n" })
      expect(modal.authInputPresentation().value).toBe("Office")
      modal.finishRename()
      expect(sent("auth.account.rename")).toEqual([])
      modal.selectProvider(rowIndexOf(modal, "opencode_go"))
      modals.input({ name: "n" })
      modals.input({ name: "x", sequence: "x" })
      modal.finishRename()
      expect(sent("auth.account.rename")).toEqual([expect.objectContaining({ profileId: "Work", instanceId: "one", label: "x" })])
      modal.focusProvider("opencode_go")
      modals.input({ name: "d" })
      modal.confirmDisconnect()
      expect(sent("auth.account.disconnect")).toEqual([expect.objectContaining({ profileId: "Work", instanceId: "one" })])
      dispose()
    })
  })

  it.each(["disconnect", "rename", "reconnect"])("rejects a stale %s even when both profiles have instance one", async (action) => {
    await createRoot(async (dispose) => {
      const [published, publish] = createSignal(auth("Personal", "Home"))
      const { modal, modals, sent } = createModal("default", published)
      modal.openAuthModal()
      await flush()
      modal.selectProvider(rowIndexOf(modal, "opencode_go"))
      modals.input({ name: action === "disconnect" ? "d" : action === "rename" ? "n" : "r" })
      if (action === "disconnect") expect(modal.disconnectConfirmation()?.account?.instanceId).toBe("one")
      else modals.input({ name: "x", sequence: "x" })
      publish(auth("Work", "Office"))
      if (action === "disconnect") modal.confirmDisconnect()
      else if (action === "rename") modal.finishRename()
      else modals.input({ name: "return" })
      expect(sent("auth.account.disconnect")).toEqual([])
      expect(sent("auth.account.rename")).toEqual([])
      expect(sent("auth.login")).toEqual([])
      expect(modal.apiKeyDraft()).toBe("")
      dispose()
    })
  })

  it("clears a manual key on a profile switch and requires fresh entry", async () => {
    await createRoot(async (dispose) => {
      const [published, publish] = createSignal(auth("Personal"))
      const { modal, modals, sent } = createModal("default", published)
      modal.openAuthModal()
      await flush()
      modal.selectProvider(rowIndexOf(modal, "anthropic_api"))
      modals.input({ name: "x", sequence: "x" })
      expect(modal.apiKeyDraft()).toBe("x")
      publish(auth("Work"))
      expect(modal.apiKeyDraft()).toBe("")
      expect(modal.authView().kind).toBe("list")
      modals.input({ name: "return" })
      expect(sent("auth.login")).toEqual([])
      expect(modal.authView()).toMatchObject({ kind: "api-key-input", ownerLabel: "Profile: Work" })
      dispose()
    })
  })

  it("names the reconnect owner through a resumed key prompt and discards it when the account leaves", async () => {
    await createRoot(async (dispose) => {
      runtimeLogin.mockImplementationOnce(async (): Promise<RuntimeAuthLoginResult> => ({ kind: "needs_key", providerId: "opencode_go", displayName: "OpenCode Go Subscription" }))
      const [published, publish] = createSignal(auth("Personal", "Home"))
      const { modal, modals, sent } = createModal("default", published)
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "opencode_go"))
      modals.input({ name: "r" })
      modals.input({ name: "x", sequence: "x" })
      modals.input({ name: "return" })
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "api-key-input", ownerLabel: "Profile: Personal · Account: Home" })
      modals.input({ name: "y", sequence: "y" })
      publish(auth("Personal"))
      expect(modal.authView().kind).toBe("list")
      expect(modal.apiKeyDraft()).toBe("")
      expect(sent("auth.login")).toHaveLength(1)
      dispose()
    })
  })

  it("cancels a manual browser login if its owner changes before the pasted code is sent", async () => {
    await createRoot(async (dispose) => {
      const [published, publish] = createSignal(auth("Personal"))
      const { modal, modals, sent } = createModal("default", published)
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "browser-auth", ownerLabel: "Profile: Personal" })
      modals.paste("page-code")
      modals.input({ name: "return" })
      publish(auth("Work"))
      await flush()
      expect(sent("auth.login.complete")).toEqual([])
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "chatgpt-operation" }])
      expect(modal.authView().kind).toBe("list")
      dispose()
    })
  })

  it("finishes a login that puts another account in the place of the one that logs in again", async () => {
    await createRoot(async (dispose) => {
      const holding = (id: string): RuntimeAuthView => {
        setAuthStatuses({ providerId: "chatgpt", source: "oauth", accounts: [
          { instanceId: id, accountCorrelationId: `Personal-${id}`, identity: `${id}@example.com`, displayLabel: id, expired: false, source: "oauth" },
        ] })
        const providers = currentAuthStatuses()
        return { ...auth("Personal"), providers }
      }
      const before = holding("old")
      const after = holding("new")
      const [published, publish] = createSignal(before)
      const { modal, modals, sent, showToast } = createModal("default", published)
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      modals.input({ name: "r" })
      await flush()
      expect(sent("auth.login")).toEqual([expect.objectContaining({ providerId: "chatgpt", instanceId: "old" })])
      modals.paste("page-code")
      modals.input({ name: "return" })
      await flush()
      // The runtime publishes the stored account before the login's end.
      publish(after)
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "browser-auth", submitted: true })
      publish({ ...after, settlement: { kind: "completed", operationId: "chatgpt-operation", providerId: "chatgpt" } })
      await flush()
      expect(sent("auth.login.cancel")).toEqual([])
      expect(showToast.mock.calls).toEqual([[{ message: "Connected to ChatGPT Subscription.", variant: "success" }]])
      expect(modal.authView().kind).toBe("list")
      dispose()
    })
  })

  it("opens the profile picker without cycling or changing scope", () => {
    createRoot((dispose) => {
      const openProfileSwitcher = mock(() => {})
      const { modal, modals, sent } = createModal("default", undefined, { openProfileSwitcher })
      modal.openAuthModal()
      modals.input({ name: "up" })
      modals.input({ name: "g" })
      modals.input({ name: "right" })
      expect(openProfileSwitcher).toHaveBeenCalledTimes(1)
      modals.input({ name: "return" })
      expect(openProfileSwitcher).toHaveBeenCalledTimes(2)
      expect(sent("auth.profile.select")).toEqual([])
      expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "profile", position: 1, total: 2, scopeLabel: "New sessions" })
      expect(modal.authModalCursor()).toBe(0)
      dispose()
    })
  })

  it("reports nothing for an API key save that answers after the modal closed", async () => {
    const answer = Promise.withResolvers<RuntimeAuthLoginResult>()
    runtimeLogin.mockImplementation(() => answer.promise)
    await createRoot(async (dispose) => {
      const { modal, modals, showToast } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "anthropic_api"))
      modals.input({ name: "a", sequence: "a" })
      modals.input({ name: "return" })
      await flush()
      modal.closeAuthModal()
      answer.resolve({ kind: "completed", providerId: "anthropic_api" })
      await flush()
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })
})
