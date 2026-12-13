import { expect, test } from "bun:test"
import { accessProviderAccountKey } from "../../../../src/infra/providers/auth/provider-account.js"
import { createProviderModelPreferenceService } from "../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { subscriptionSpendAccountCorrelationId } from "../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { AuthProfileStore } from "../../../../src/infra/providers/auth/store/auth-profile-store.js"
import { authStoreRevision, loadAuthStoreWithDiagnostics } from "../../../../src/infra/providers/auth/store/auth-store.js"
import { providerModelPreferencesRevision, readProviderModelPreferences } from "../../../../src/infra/providers/auth/provider-models/provider-model-preference-store.js"
import { composeFirstPartyModules, installedCredentialProviderIds, installedCredentialSlotClassifier } from "../../../../src/orchestration/module-contract/module-composition.js"
import { providerModelPreferencePersistence } from "../../../../src/orchestration/app-service/auth/models/provider-model-preference-persistence.js"
import { resolveProviderModelCatalog } from "../../../../src/orchestration/config/models/model-assignment-providers.js"
import { authDir } from "../../../../src/infra/platform/files/paths.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { testAuthContext } from "../../../helpers/auth-context.js"
import { modelInfo } from "../../../helpers/model-tier-fixtures.js"
import { unusedProviderModelWrites } from "../../../helpers/provider-model-writes.js"

const temporaryDirectory = temporaryDirectories()

test.each([1, 2, 4])("the first edit after partial auth preserves v%i choices and provider defaults", async (version) => {
  const root = temporaryDirectory("partial-preferences-")
  const access = await new AuthProfileStore(root).create("work")
  const candidate = { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" } as const
  const service = createProviderModelPreferenceService({
    ...unusedProviderModelWrites(),
    displayName: (id) => id,
    allowTrainingRoutes: () => false,
    ...providerModelPreferencePersistence(() => access.authDirectory),
  })
  try {
    const modelId = "gpt-4.1"
    const wireModelId = "gpt-4.1-2025-04-14"
    const account = { kind: candidate.kind, providerId: candidate.providerId }
    const legacy = JSON.stringify(version === 1 ? { version, providers: { openrouter: { disabled: ["away"] } } }
      : version === 2 ? { version, accounts: [{ account, disabled: [wireModelId] }] }
      : { version, autoEnableNewModels: false, accounts: [] })
    const models = new Map([[modelId, [{
      wireModelId, metadata: null, dataUse: "standard" as const, transport: "chat-completions" as const,
      resolvedMetadata: modelInfo("openai", modelId, modelId, 1, 2, "2025-01-01"),
    }]]])
    access.writeFile("model-preferences.json", legacy)
    access.writeFile("auth.json", JSON.stringify({
      openrouter: { type: "api_key", key: "stored", lineageId: crypto.randomUUID() },
      anthropic_api: { type: "api_key" },
    }))
    const { conditions } = loadAuthStoreWithDiagnostics(access.authDirectory, installedCredentialProviderIds(), installedCredentialSlotClassifier(), false)
    expect(conditions.length).toBeGreaterThan(0)
    const resolve = () => resolveProviderModelCatalog({
      userDataRoot: root, authDirectory: () => access.authDirectory, auth: testAuthContext({ conditions }),
      moduleSelection: () => composeFirstPartyModules(undefined, ["provider-openrouter"]),
      listingClient: {
        recordModelRefusal: async () => false,
        getModelCatalogs: async () => ({
          providers: new Map(), candidates: new Map([[accessProviderAccountKey(candidate), { candidate, models }]]),
        }),
      },
    })
    const resolved = await resolve()
    expect(access.readFile("model-preferences.json", 4096)?.toString()).toBe(legacy)
    expect(access.readFile("model-preferences-v5.json", 4096)).toBeUndefined()
    const state = service.prepare({
      profileId: "work", manualProviders: resolved.manualProviders,
      inputRevision: { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access), migration: resolved.migration },
      catalogs: resolved.providers, accountCatalogs: resolved.accounts, releaseDates: new Map(),
      inventoryCandidates: new Map([...resolved.inventoryCandidates].map(([id, entry]) => [id, {
        ...entry, catalog: { kind: "unavailable" as const, reason: "discovery-pending" as const },
      }])),
    })
    service.publish(state)
    const mutation = { queriedProfileId: "work", queriedEligibilityRevision: state.revision, target: candidate }
    if (version === 4) {
      expect(state.manualProviders).toEqual(new Set(["openrouter", "openai_api", "anthropic_api"]))
      await service.setAutoEnableNewModels({ ...mutation, enabled: true })
      expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(new Set(["openrouter", "anthropic_api"]))
    } else {
      const checked = version === 2
      expect(state.accountCatalogs.get(accessProviderAccountKey(account))?.effective.has(modelId)).toBe(!checked)
      await service.set({ ...mutation, modelId, checked })
      expect((await resolve()).accounts.get(accessProviderAccountKey(account))?.effective.has(modelId)).toBe(checked)
      if (version === 1) {
        const router = accessProviderAccountKey({ kind: "singleton", providerId: "openrouter" })
        expect(readProviderModelPreferences(access, new Map()).accounts.get(router)?.disabled).toEqual(new Set(["away"]))
      }
    }
  } finally {
    await service.dispose()
    access.close()
  }
})

test("preserves pending selections through policy changes and audit publications without admitting them", async () => {
  const root = temporaryDirectory("pending-preferences-")
  const access = await new AuthProfileStore(root).create("work", "Work")
  const candidate = { kind: "subscription", providerId: "supergrok", instanceId: "primary", spendMode: "included" } as const
  const target = { kind: "subscription", providerId: "supergrok", accountCorrelationId: subscriptionSpendAccountCorrelationId("work", "supergrok", "primary") } as const
  const second = { ...candidate, instanceId: "second" }
  const secondTarget = { ...target, accountCorrelationId: subscriptionSpendAccountCorrelationId("work", "supergrok", "second") }
  const other = { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" } as const
  const offering = (id: string) => [{
    wireModelId: id, metadata: null, dataUse: "standard" as const, transport: "chat-completions" as const,
    resolvedMetadata: modelInfo("openai", id, id, 1, 2, "2025-01-01"),
  }]
  const visible = new Map(["verified", "pending", "unselected", "untouched", "declined"].map((id) => [id, offering(id)]))
  let verified = new Map([["verified", offering("verified")]])
  const secondModels = new Map([["second", offering("second")]])
  const otherModels = new Map([["other", offering("other")]])
  const service = createProviderModelPreferenceService({ ...unusedProviderModelWrites(),
    displayName: (id) => id,
    allowTrainingRoutes: () => false,
    ...providerModelPreferencePersistence((id) => authDir(root, id)),
  })
  const refresh = async () => {
    const resolved = await resolveProviderModelCatalog({
      userDataRoot: root, authDirectory: () => authDir(root, "work"), auth: testAuthContext(),
      listingClient: { recordModelRefusal: async () => false, async getModelCatalogs() {
        const outcome = { kind: "catalog", provenance: "models-dev-bundled", liveOutcome: "valid", rows: [] } as const
        const entries = [
          { candidate, models: verified, visibleModels: visible, audit: { remaining: visible.size - verified.size, refused: 0 }, outcome },
          { candidate: second, models: secondModels, outcome },
          { candidate: other, models: otherModels, outcome },
        ]
        return {
          providers: new Map([["supergrok", new Set([...verified.keys(), ...secondModels.keys()])], ["openai_api", new Set(otherModels.keys())]]),
          candidates: new Map(entries.map((entry) => [accessProviderAccountKey(entry.candidate), entry])),
        }
      } },
    })
    service.publish(service.prepare({
      profileId: "work", manualProviders: resolved.manualProviders,
      inputRevision: { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) },
      catalogs: resolved.providers, accountCatalogs: resolved.accounts,
      inventoryCandidates: new Map([...resolved.inventoryCandidates].map(([id, entry]) => [id, {
        ...entry, catalog: { kind: "available" as const, provenance: "models-dev-bundled" as const, liveOutcome: "valid" as const },
      }])), releaseDates: new Map(),
    }))
  }
  const mutation = () => ({ queriedProfileId: "work", queriedEligibilityRevision: service.state("work")!.revision })
  const assertPending = async (checked: boolean) => {
    expect((await service.query("work", target)).rows.find((row) => row.modelId === "pending")).toMatchObject({ checked, optInAvailable: true })
    expect(service.state("work")!.picker.has("pending")).toBe(false)
    expect(service.state("work")!.worker.candidateModelUnavailableReason(candidate, "pending")).toContain("cannot serve")
    expect(service.state("work")!.worker.candidateOfferings(candidate, "pending", false)[0]).toBeUndefined()
  }
  try {
    await refresh()
    await assertPending(false)
    await service.set({ ...mutation(), target, modelId: "pending", checked: true })
    await assertPending(true)
    await refresh()
    await assertPending(true)
    for (const checked of [false, true]) {
      await service.set({ ...mutation(), target, modelId: "verified", checked })
      expect(service.state("work")!.picker.has("verified")).toBe(checked)
      await assertPending(true)
    }
    await service.set({ ...mutation(), target, modelId: "declined", checked: true })
    await service.set({ ...mutation(), target, modelId: "declined", checked: false })
    for (const enabled of [false, true]) {
      await service.setAutoEnableNewModels({ ...mutation(), target, enabled })
      expect((await service.query("work", secondTarget)).autoEnableNewModels).toBe(enabled)
      expect((await service.query("work", other)).autoEnableNewModels).toBe(true)
      await assertPending(true)
      const added = enabled ? "new-on" : "new-off"
      secondModels.set(added, offering(added))
      otherModels.set(`other-${added}`, offering(`other-${added}`))
      await refresh()
      const state = service.state("work")!
      expect(state.catalogs.get("supergrok")?.effective.has(added)).toBe(enabled)
      expect(state.picker.has(added)).toBe(enabled)
      expect(state.picker.has("new-off")).toBe(false)
      expect(state.picker.has("second")).toBe(true)
      expect(state.picker.has(`other-${added}`)).toBe(true)
      expect((await service.query("work", secondTarget)).autoEnableNewModels).toBe(enabled)
      await assertPending(true)
    }
    verified.set("untouched", offering("untouched"))
    verified.set("declined", offering("declined"))
    await refresh()
    expect(service.state("work")!.picker.has("untouched")).toBe(true)
    expect(service.state("work")!.picker.has("declined")).toBe(false)
    await service.deselectAll({ ...mutation(), target })
    await assertPending(false)
    await refresh()
    await assertPending(false)
    await service.set({ ...mutation(), target, modelId: "pending", checked: true })
    await assertPending(true)
    verified = visible
    await refresh()
    expect(service.state("work")!.picker.has("pending")).toBe(true)
    expect(service.state("work")!.picker.has("unselected")).toBe(false)
    expect(service.state("work")!.worker.candidateModelUnavailableReason(candidate, "pending")).toBeUndefined()
  } finally {
    await service.dispose()
    access.close()
  }
})
