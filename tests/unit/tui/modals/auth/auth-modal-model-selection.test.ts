import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { subscriptionSpendAccountCorrelationId } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { openRouterAuthView, providerModelView, shownPage } from "./_auth-modal-model-fixtures.js"
import { createModal, settle } from "./_auth-modal-model-harness.js"

describe("auth modal provider model selection", () => {
  it("opens setup from Available models without querying an unconnected account", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, query } = createModal(() => ({ ...openRouterAuthView, providers: [] }))
      modal.openAvailableModels()
      const view = shownPage(modal)
      expect(view.kind === "model-accounts" && view.choices.length).toBe(0)
      modals.input({ name: "return" })
      await settle()
      expect(shownPage(modal).kind).toBe("list")
      expect(query).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("does not start discovery after closing while waiting for the scoped profile", async () => {
    await createRoot(async (dispose) => {
      const [auth, publish] = createSignal<RuntimeAuthView>()
      const { modal, modals, catalogRequests } = createModal(auth)
      modal.openAvailableModels()
      await settle()
      modals.input({ name: "left" })
      publish(openRouterAuthView)
      await settle()
      expect(catalogRequests).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("skips the single account, saves immediately and returns to Models", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query } = createModal(() => ({
        ...openRouterAuthView, profile: { ...openRouterAuthView.profile, id: "chat" }, providers: [],
      }))
      const models = modals.replace("Models")
      modal.openAvailableModels(true, { held: () => currentHeld(openRouterAuthView), refresh: async () => {} })
      await settle()
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ profileId: "default" }))
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target: { providerId: "openrouter" } })
      modals.input({ name: "space" })
      await settle()
      expect(dispatch).toHaveBeenCalledWith({ type: "provider_model.set", target: { kind: "singleton", providerId: "openrouter" }, queriedProfileId: "default", queriedEligibilityRevision: 7, modelId: "claude-opus-4-1", checked: true })
      modals.input({ name: "left" })
      expect(models.isTop()).toBe(true)
      expect(modal.profile()?.id).toBe("chat")
      dispose()
    })
  })

  it("keeps the chosen subscription through stale recovery and returns to the chooser by identity", async () => {
    await createRoot(async (dispose) => {
      const accounts = ["First", "Second"].map((displayLabel) => ({
        displayLabel, identity: displayLabel, instanceId: displayLabel, expired: false, source: "stored_key" as const,
        accountCorrelationId: subscriptionSpendAccountCorrelationId("default", "opencode_go", displayLabel),
      }))
      const provider = { ...openRouterAuthView.providers[0]!, kind: "subscription", providerId: "opencode_go", displayName: "OpenCode Go", accounts } as const
      const [auth, publish] = createSignal<RuntimeAuthView>({ ...openRouterAuthView, providers: [provider] })
      const { modal, modals, query, dispatch, failNextProviderModelMutation, setProviderModelQueryRevision, holdNextProviderModelMutation } = createModal(auth)
      modal.openAvailableModels()
      await settle()
      expect(query).not.toHaveBeenCalled()
      modals.input({ name: "down" })
      modals.input({ name: "return" })
      await settle()
      const target = { kind: "subscription", providerId: "opencode_go", accountCorrelationId: accounts[1]!.accountCorrelationId }
      expect(query).toHaveBeenCalledWith({ type: "provider_models.query", profileId: "default", target })
      failNextProviderModelMutation("stale provider-model preference mutation")
      setProviderModelQueryRevision(9)
      modals.input({ name: "space" })
      await settle()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target, eligibilityRevision: 9 })
      publish({ ...auth(), providers: [{ ...provider, accounts: accounts.toReversed() }] })
      modals.input({ name: "left" })
      expect(shownPage(modal)).toMatchObject({ kind: "model-accounts", cursor: 0 })
      modals.input({ name: "return" })
      await settle()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target })
      const release = holdNextProviderModelMutation()
      modals.input({ name: "t", ctrl: true })
      expect(dispatch).toHaveBeenLastCalledWith({ type: "provider_models.set_auto_enable", target, queriedProfileId: "default", queriedEligibilityRevision: 9, enabled: false })
      publish({ ...auth(), providers: [{ ...provider, accounts: accounts.slice(0, 1) }] })
      expect(shownPage(modal).kind).toBe("model-accounts")
      modals.input({ name: "return" })
      await settle()
      release()
      await settle()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target: { accountCorrelationId: accounts[0]!.accountCorrelationId }, eligibilityRevision: 9, autoEnableNewModels: true })
      modals.input({ name: "left" })
      expect(modals.stack).toHaveLength(0)
      dispose()
    })
  })

  it("preserves the model identity and search editor through a quiet catalog publication", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, query, setProviderModelQueryRows, setProviderModelQueryRevision, publishCatalog, holdNextProviderModelQuery } = createModal()
      modal.openAuthModal()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      modals.paste("claude")
      expect(query).toHaveBeenCalledTimes(1)
      modals.input({ name: "down" })
      const editor = modal.authInputPresentation()
      const release = holdNextProviderModelQuery()
      setProviderModelQueryRevision(9)
      setProviderModelQueryRows([{ modelId: "claude-new", checked: true, optInAvailable: true, configured: true }, ...providerModelView.rows])
      await publishCatalog()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", loading: false, query: "claude", cursor: 1 })
      expect(modal.authInputPresentation()).toEqual(editor)
      release()
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", loading: false, query: "claude", cursor: 2, eligibilityRevision: 9 })
      expect(modal.authInputPresentation()).toEqual(editor)
      dispose()
    })
  })

  it("schedules profile discovery and applies published rows without a broad auth refresh", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, query, catalogRequests, failProviderCatalog, setProviderModelQueryRows, setProviderModelQueryRevision, publishCatalog } = createModal()
      failProviderCatalog()
      modal.openAuthModal()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      expect(shownPage(modal).kind).toBe("provider-models")
      const initial = shownPage(modal)
      expect(initial.kind === "provider-models" ? initial.rows.length : -1).toBe(0)
      setProviderModelQueryRows(providerModelView.rows)
      setProviderModelQueryRevision(8)
      await publishCatalog()
      for (let i = 0; i < 10; i++) {
        const current = shownPage(modal)
        if (current.kind !== "provider-models" || current.rows.length > 0) break
        await Bun.sleep(0)
      }
      expect(catalogRequests).toHaveBeenCalledWith({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId: "default" } })
      expect(dispatch.mock.calls.some(([request]) => request.type === "auth.refresh")).toBe(false)
      expect(query.mock.calls.filter(([request]) => request.type === "provider_models.query")).toHaveLength(2)
      const refreshed = shownPage(modal)
      expect(refreshed.kind === "provider-models" ? refreshed.rows.length : -1).toBe(providerModelView.rows.length)
      dispose()
    })
  })

  it("keeps unavailable status without loading and schedules again on reopening", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, catalogRequests, failProviderCatalog, keepCatalogUnavailable } = createModal()
      failProviderCatalog()
      keepCatalogUnavailable()
      modal.openAuthModal()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      for (let i = 0; i < 10; i++) await Bun.sleep(0)
      const view = shownPage(modal)
      expect(view.kind).toBe("provider-models")
      if (view.kind === "provider-models") {
        expect(view.loading).toBe(false)
        expect(view.rows).toHaveLength(0)
        expect("catalog" in view ? view.catalog?.kind : undefined).toBe("unavailable")
      }
      expect(catalogRequests).toHaveBeenCalledTimes(1)
      modals.input({ name: "left" })
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      for (let i = 0; i < 10 && catalogRequests.mock.calls.length < 2; i++) await Bun.sleep(0)
      expect(catalogRequests).toHaveBeenCalledTimes(2)
      dispose()
    })
  })

  it("opens models with Enter and disconnects with d once confirmed", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, query, dispatch } = createModal()
      const disconnects = () => dispatch.mock.calls.filter(([request]) => request.type === "auth.account.disconnect")
      modal.openAuthModal()
      modals.input({ name: "return" })
      await settle()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-settings", option: { id: "anthropic_api" } })
      modals.input({ name: "return" })
      await settle()
      expect(query).toHaveBeenCalledWith({ type: "provider_models.query", profileId: "default", target: { kind: "singleton", providerId: "anthropic_api" } })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target: { kind: "singleton", providerId: "anthropic_api" }, cursor: 0 })
      modals.input({ name: "left" })
      modals.input({ name: "d" })
      modals.input({ name: "y" })
      for (let i = 0; i < 5 && disconnects().length === 0; i++) await Bun.sleep(0)
      expect(disconnects()).toEqual([[{ type: "auth.account.disconnect", providerId: "anthropic_api", profileId: "default" }]])
      dispose()
    })
  })

  it("toggles OpenRouter free routes with f until the server omits the control", async () => {
    await createRoot(async (dispose) => {
      try {
        const { modal, modals, dispatch, setNextFreeRouteResult } = createModal(() => openRouterAuthView)
        modal.openAuthModal()
        const openrouter = modal.authRows().findIndex((row) => (row.kind === "provider" || row.kind === "account") && row.option.id === "openrouter")
        modal.selectProvider(openrouter)
        await settle()
        expect(shownPage(modal)).toMatchObject({ kind: "provider-settings", freeRoutes: { enabled: false, changing: false } })

        modals.input({ name: "f" })
        await settle()
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "provider_free_routes.set", target: { kind: "singleton", providerId: "openrouter" }, enabled: true }))
        expect(shownPage(modal)).toMatchObject({ kind: "provider-settings", freeRoutes: { enabled: true, changing: false } })

        setNextFreeRouteResult("missing")
        modals.input({ name: "f" })
        await settle()
        expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "provider_free_routes.set", queriedEligibilityRevision: 8, enabled: false }))
        expect(shownPage(modal).kind).toBe("provider-settings")
        expect("freeRoutes" in shownPage(modal)).toBe(false)
      } finally {
        dispose()
      }
    })
  })

  it("refreshes canonical free-route state and reports a concise save failure", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, setNextFreeRouteResult } = createModal(() => openRouterAuthView)
      modal.openAuthModal()
      modal.selectProvider(modal.authRows().findIndex((row) => row.kind === "provider" && row.option.id === "openrouter"))
      setNextFreeRouteResult("error")
      modals.input({ name: "f" })
      await settle()
      expect(shownPage(modal)).toMatchObject({ kind: "provider-settings", freeRoutes: { enabled: false, changing: false, feedback: "Free-route preference could not be saved" } })
      dispose()
    })
  })

  it("opens models only when the subscription row is focused", async () => {
    await createRoot(async (dispose) => {
      const accountCorrelationId = subscriptionSpendAccountCorrelationId("default", "opencode_go", "go-account")
      const account = { instanceId: "go-account", accountCorrelationId, identity: "go-account", displayLabel: "OpenCode Go", expired: false, source: "stored_key" as const }
      const capability = {
        accountCorrelationId,
        providerId: "opencode_go",
        providerDisplayName: "OpenCode Go",
        providerStatus: "ok" as const,
        modes: [
          { mode: "prepaid" as const, envelopeId: "prepaid", evidence: { kind: "prepaid" as const, availability: "funded" as const }, decision: "unreviewed" as const },
          { mode: "automatic" as const, envelopeId: "automatic", evidence: { kind: "automatic-billing" as const, enablement: "unknown" as const }, decision: "unreviewed" as const },
        ],
      }
      const authView = {
        providers: [{ providerId: "opencode_go", kind: "subscription", source: "stored_key", expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 30, group: "model", displayName: "OpenCode Go Subscription", accounts: [account] }],
        warnings: [],
        authFilePath: "/profiles/default/auth.json",
        profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
        subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 1, authorityIncarnation: "authority", authorityRevision: 1, accounts: [capability] },
      } satisfies RuntimeAuthView
      const { modal, modals, query } = createModal(() => authView)
      expect(modal.openAuthAccountDetail(authView, 9, { providerId: "opencode_go", accountCorrelationId })).toBe(true)
      expect(modal.subscriptionSpendConsent.state()).toMatchObject({ kind: "detail", cursor: -1 })

      modals.input({ name: "down" })
      expect(modal.subscriptionSpendConsent.state()).toMatchObject({ kind: "detail", cursor: 0 })
      modals.input({ name: "return" })
      await settle()
      expect(query).not.toHaveBeenCalled()
      expect(shownPage(modal).kind).toBe("provider-settings")

      modals.input({ name: "up" })
      modals.input({ name: "return" })
      await settle()
      expect(query).toHaveBeenCalledWith({ type: "provider_models.query", profileId: "default", target: { kind: "subscription", providerId: "opencode_go", accountCorrelationId } })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", target: { kind: "subscription", providerId: "opencode_go", accountCorrelationId } })
      dispose()
    })
  })

  it("keeps the highlighted model while a narrower query still matches it", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals } = createModal()
      modal.openAuthModal()
      modals.input({ name: "return" })
      modals.input({ name: "return" })
      await settle()

      for (const name of "claude") modals.input({ name })
      modals.input({ name: "down" })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", query: "claude", cursor: 1 })
      modals.input({ name: "-", sequence: "-" })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", query: "claude-", cursor: 1 })
      modals.input({ name: "o" })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", query: "claude-o", cursor: 0 })
      dispose()
    })
  })

  it("keeps search through loading, toggles the match and deselects hidden models with Ctrl+D", async () => {
    await createRoot(async (dispose) => {
      try {
        const { modal, modals, dispatch, setProviderModelQueryRows, holdNextProviderModelQuery } = createModal()
        setProviderModelQueryRows(providerModelView.rows.map((row) => ({ ...row, checked: true })))
        modal.openAuthModal()
        modals.input({ name: "return" })
        const release = holdNextProviderModelQuery()
        try {
          modal.openAccountModels()
          for (const name of "sonnet") modals.input({ name })
          expect(shownPage(modal)).toMatchObject({ kind: "provider-models", loading: true, query: "sonnet" })
        } finally {
          release()
        }
        await settle()
        expect(shownPage(modal)).toMatchObject({ kind: "provider-models", loading: false, query: "sonnet", cursor: 0 })
        modals.input({ name: "space" })
        await settle()
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "provider_model.set", modelId: "claude-sonnet-4", checked: false }))
        const filtered = shownPage(modal)
        expect(filtered.kind === "provider-models" && filtered.rows.map((row) => row.checked)).toEqual([true, false])

        modals.input({ name: "d", ctrl: true })
        await settle()
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "provider_models.deselect_all", target: { kind: "singleton", providerId: "anthropic_api" } }))
        expect(shownPage(modal)).toMatchObject({ kind: "provider-models", query: "sonnet" })
        const view = shownPage(modal)
        expect(view.kind === "provider-models" && view.rows.map((row) => row.checked)).toEqual([false, false])
      } finally {
        dispose()
      }
    })
  })

  it("rechecks access only when the server offers it and keeps the cursor on the next surviving row", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, publishCatalog, setProviderModelQueryRows, setProviderModelQueryRevision, setProviderModelRecheckAvailable } = createModal()
      const opus = { modelId: "claude-opus-4-1", checked: false, optInAvailable: true, configured: true, accessState: "verified" } as const
      const sonnet = { modelId: "claude-sonnet-4", checked: false, optInAvailable: true, configured: true, accessState: "pending" } as const
      const haiku = { modelId: "claude-haiku-4", checked: false, optInAvailable: true, configured: true, accessState: "pending" } as const
      setProviderModelQueryRows([opus, sonnet, haiku])
      modal.openAuthModal()
      modals.input({ name: "return" })
      modals.input({ name: "return" })
      await settle()

      modals.input({ name: "r", ctrl: true })
      await settle()
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "provider_models.recheck" }))

      modals.input({ name: "down" })
      setProviderModelRecheckAvailable(true)
      setProviderModelQueryRevision(8)
      setProviderModelQueryRows([opus, haiku])
      await publishCatalog()
      const view = shownPage(modal)
      expect(view).toMatchObject({ kind: "provider-models", recheckAvailable: true, cursor: 1 })
      expect(view.kind === "provider-models" ? view.rows.map((row) => row.modelId) : []).toEqual([opus.modelId, haiku.modelId])

      modals.input({ name: "r", ctrl: true })
      await settle()
      expect(dispatch).toHaveBeenCalledWith({ type: "provider_models.recheck", queriedProfileId: "default", queriedEligibilityRevision: 8, target: { kind: "singleton", providerId: "anthropic_api" } })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", rechecking: false, cursor: 1 })
      dispose()
    })
  })

  it("changes the provider default only in Available models and preserves the account selection", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, holdNextProviderModelMutation } = createModal()
      modal.openAuthModal()
      modals.input({ name: "a" })
      expect(dispatch).not.toHaveBeenCalled()
      modal.closeAuthModal()
      modal.openAvailableModels()
      await settle()
      modals.paste("opus")
      const release = holdNextProviderModelMutation()
      modals.input({ name: "t", ctrl: true })
      modals.input({ name: "t", ctrl: true })
      expect(shownPage(modal)).toMatchObject({ savingAutoEnable: true, autoEnableNewModels: true })
      release()
      await settle()
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledWith({ type: "provider_models.set_auto_enable", queriedProfileId: "default", queriedEligibilityRevision: 7, target: providerModelView.target, enabled: false })
      const saved = shownPage(modal)
      expect(saved).toMatchObject({ autoEnableNewModels: false, savingAutoEnable: false, query: "opus" })
      expect(saved.kind === "provider-models" && saved.rows.map((row) => row.checked)).toEqual([false, true])
      modals.input({ name: "space" })
      await settle()
      expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "provider_model.set", queriedEligibilityRevision: 8 }))
      dispose()
    })
  })

  it("keeps the saved provider default on failure and refreshes stale access without replaying the change", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, failNextAutoEnableMutation, setProviderModelQueryRevision } = createModal()
      modal.openAvailableModels()
      await settle()
      failNextAutoEnableMutation("save failed")
      modals.input({ name: "t", ctrl: true })
      await settle()
      expect(shownPage(modal)).toMatchObject({ autoEnableNewModels: true, savingAutoEnable: false, error: "save failed" })
      failNextAutoEnableMutation("stale provider-model preference mutation")
      setProviderModelQueryRevision(9)
      modals.input({ name: "t", ctrl: true })
      await settle()
      expect(dispatch).toHaveBeenCalledTimes(2)
      expect(shownPage(modal)).toMatchObject({ autoEnableNewModels: true, savingAutoEnable: false, eligibilityRevision: 9, notice: expect.stringContaining("review it") })
      dispose()
    })
  })

  it.each([["a model toggle", { name: "space" }], ["an account action", { name: "t", ctrl: true }]])("says that %s was not saved, not that the list was refreshed, when the reread after a stale refusal fails", async (_action, key) => {
    await createRoot(async (dispose) => {
      const { modal, modals, query, failNextProviderModelMutation, failNextAutoEnableMutation, setProviderModelQueryRevision } = createModal()
      modal.openAvailableModels()
      await settle()
      failNextProviderModelMutation("stale provider-model preference mutation")
      failNextAutoEnableMutation("stale provider-model preference mutation")
      query.mockImplementationOnce(async () => { throw new Error("offline") })
      setProviderModelQueryRevision(9)
      modals.input(key)
      await settle()
      const refused = shownPage(modal)
      expect(refused).toMatchObject({ kind: "provider-models", eligibilityRevision: 7, error: "Model access changed, so nothing was saved." })
      expect(refused.kind === "provider-models" && refused.notice).toBeUndefined()
      modals.input({ name: "r", ctrl: true })
      await settle()
      expect(shownPage(modal)).toMatchObject({ eligibilityRevision: 9, error: "Model access changed, so nothing was saved." })
      dispose()
    })
  })

  it("navigates non-actionable fallback rows without dispatching fake controls", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, dispatch, failProviderCatalog, setProviderModelQueryRows } = createModal()
      failProviderCatalog()
      setProviderModelQueryRows([
        { modelId: "gpt-5", checked: true, optInAvailable: false, configured: true },
        { modelId: "gpt-4.1", checked: false, optInAvailable: false, configured: true },
      ])
      modal.openAuthModal()
      modals.input({ name: "return" })
      modals.input({ name: "return" })
      await settle()

      modals.input({ name: "down" })
      expect(shownPage(modal)).toMatchObject({ kind: "provider-models", cursor: 1 })
      modals.input({ name: "space" })
      modals.input({ name: "d", ctrl: true })
      await settle()
      expect(dispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

})
