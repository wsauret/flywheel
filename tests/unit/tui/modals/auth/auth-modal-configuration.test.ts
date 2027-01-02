import { beforeEach, describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { clearMocks, createModal, currentAuthStatuses, flush, setAuthStatuses } from "./auth-modal-test-harness.js"

describe("auth modal provider configuration", () => {
  beforeEach(clearMocks)

  it("focuses the first selectable account for a multi-account provider", () => {
    const accounts = [
      { instanceId: "one", accountCorrelationId: "one", identity: "one@example.com", displayLabel: "one@example.com", expired: false, source: "oauth" as const },
      { instanceId: "two", accountCorrelationId: "two", identity: "two@example.com", displayLabel: "two@example.com", expired: false, source: "oauth" as const },
    ]
    setAuthStatuses({ providerId: "chatgpt", source: "oauth", accounts })
    createRoot((dispose) => {
      const { modal, modals } = createModal()
      modal.openAuthModal()

      expect(modal.focusProvider("chatgpt")).toBe(true)
      expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "account", account: { instanceId: "one" } })
      modals.input({ name: "enter" })
      expect(modal.authView()).toMatchObject({ kind: "provider-settings", target: { kind: "account", account: { instanceId: "one" } } })
      dispose()
    })
  })

  it("opens on the login problem, pins that row across updates, and adds without reconnecting", async () => {
    await createRoot(async dispose => {
      try {
        const account = { instanceId: "one", accountCorrelationId: "one", identity: "one@example.com", displayLabel: "One", expired: true, source: "oauth" as const }
        setAuthStatuses({ providerId: "anthropic_api", source: "stored_key" }, { providerId: "chatgpt", source: "oauth", expired: true, accounts: [account] })
        const [providers, publish] = createSignal(currentAuthStatuses())
        const { modal, modals, sent } = createModal("default", () => ({
          providers: providers(), warnings: [],
          profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [] },
          subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "a", authorityRevision: 1, accounts: [] },
        }))
        modal.openAuthModal()
        await flush()
        const cursor = modal.authModalCursor()
        expect(modal.authRows()[cursor]).toMatchObject({ kind: "provider", option: { id: "chatgpt", expired: true } })
        publish(providers().map(row => row.providerId === "chatgpt" ? { ...row, expired: false, accounts: [{ ...account, expired: false }] } : row))
        expect(modal.authRows()[cursor]).toMatchObject({ kind: "provider", option: { id: "chatgpt", expired: false } })
        expect(modal.authModalCursor()).toBe(cursor)
        modal.openAuthModal()
        expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "provider", option: { id: "chatgpt" } })
        publish(providers().map(row => row.providerId === "anthropic_api" ? { ...row, source: "invalid" } : row))
        modal.openAuthModal()
        expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "provider", option: { id: "anthropic_api" } })
        modal.focusProvider("chatgpt")
        publish(providers().map(row => row.providerId === "chatgpt" ? { ...row, accounts: [...row.accounts, { ...account, instanceId: "two", accountCorrelationId: "two" }] } : row))
        expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "account", account: { instanceId: "one" } })
        modal.selectProvider(modal.authRows().findIndex(row => row.kind === "provider" && row.add && row.option.id === "chatgpt"))
        await flush()
        expect(sent("auth.login")).toEqual([{ type: "auth.login", providerId: "chatgpt", profileId: "default", openBrowser: true }])
        modals.clear()
      } finally { dispose() }
    })
  })

  it("focuses attention without reconnecting and opens settings with the canonical auth path", () => {
    setAuthStatuses({ providerId: "anthropic_api", source: "invalid", attention: { kind: "malformed", message: "Stored authentication data is malformed." } })
    createRoot((dispose) => {
      const { modal, modals } = createModal()
      modal.openAuthModal()
      expect(modal.focusProvider("anthropic_api")).toBe(true)
      expect(modal.authView()).toEqual({ kind: "list" })
      expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "provider", option: { id: "anthropic_api" } })
      modals.input({ name: "enter" })
      expect(modal.authView()).toMatchObject({ kind: "provider-settings", attentionPath: "/scratch/auth/auth.json" })
      dispose()
    })
  })
})
