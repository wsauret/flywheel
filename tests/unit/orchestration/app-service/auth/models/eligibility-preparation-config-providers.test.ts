import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { authDir } from "../../../../../../src/infra/platform/files/paths.js"
import { createEligibilityPreparation } from "../../../../../../src/orchestration/app-service/auth/models/eligibility-preparation.js"
import { createProviderModelPreferenceService } from "../../../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"
import { testAuthContext } from "../../../../../helpers/auth-context.js"
import { unusedProviderModelWrites } from "../../../../../helpers/provider-model-writes.js"
import { diskAuthObservation } from "../../../../../helpers/profile-auth-observation.js"
import { installCustomProviders } from "../../../../../helpers/custom-providers.js"
import { accessProviderAccountKey } from "../../../../../../src/infra/providers/auth/provider-account.js"
import { customProviderById } from "../../../../../../src/infra/providers/llm/custom-provider-registry.js"
import type { CatalogModelOffering } from "../../../../../../src/infra/providers/catalog-model-offering.js"
import type { ResolvedProviderModels } from "../../../../../../src/infra/providers/auth/provider-models/provider-model-preferences.js"
import { resolveProviderModelCatalog, type ResolvedProviderModelCatalogs } from "../../../../../../src/orchestration/config/models/model-assignment-providers.js"
import type { ProviderModelEligibilityState } from "../../../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { clearSharedModelListingClients } from "../../../../../../src/orchestration/config/models/llm-clients.js"
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js"

const DIRECTORIES = testDirectories(process.cwd())
const PROFILE = { id: "work", directory: authDir(DIRECTORIES.userDataRoot, "work") }
const temporaryDirectory = temporaryDirectories()

describe("eligibility preparation of config-declared providers", () => {
  test("prepares again after an edit of the config-declared providers, with no auth or preference change", async () => {
    const service = createProviderModelPreferenceService({ ...unusedProviderModelWrites(), displayName: (id) => id, allowTrainingRoutes: () => false, persist: async () => "next", persistAllDeselected: async () => "next" })
    const modes: string[] = []
    const prepare = createEligibilityPreparation({
      allowTrainingRoutes: () => false,
      userDataRoot: DIRECTORIES.userDataRoot,
      resolveKey: async () => undefined,
      moduleSelection: () => composeFirstPartyModules([]), observeAuth: diskAuthObservation(() => composeFirstPartyModules([])),
      prepare: service.prepare,
      publish: service.publish,
      current: service.state,
      inputRevision: () => ({ auth: "auth-v1", preferences: "preferences-v1" }),
      resolveAuth: async () => testAuthContext(),
      resolveCatalog: async ({ discoveryMode }) => {
        modes.push(discoveryMode ?? "missing")
        return { providers: new Map(), accounts: new Map(), inventoryCandidates: new Map(), modelInfos: new Map(), enabledModels: new Map() }
      },
    })
    try {
      await prepare(PROFILE)
      await prepare(PROFILE)
      expect(modes.filter((mode) => mode === "cached-first")).toHaveLength(1)
      // A new [local_providers] entry changes the providers the next session can use, so the held state is stale.
      installCustomProviders([{ id: "ollama", section: "local_providers", displayName: "Ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, catalogId: undefined, contextLimit: 32_768 }])
      await prepare(PROFILE)
      expect(modes.filter((mode) => mode === "cached-first")).toHaveLength(2)
    } finally {
      installCustomProviders([])
      await prepare.dispose()
      await service.dispose()
    }
  })

  test.each([
    ["local_providers", "saved-only"],
    ["local_providers", "ordinary"],
    ["custom_providers", "saved-only"],
    ["custom_providers", "ordinary"],
  ] as const)("lists a %s entry that declares no models when it appears while the owner runs, after a %s first read, and only that entry (PI-MODEL-097)", async (section, firstRead) => {
    const userDataRoot = temporaryDirectory("fw-eligibility-live-")
    const access = await new AuthProfileStore(userDataRoot).create("work")
    const profile = { id: "work", directory: access.authDirectory }
    // A custom provider sends its stored key; a local provider takes none.
    if (section === "custom_providers") access.writeFile("auth.json", JSON.stringify({ ollama: { type: "api_key", key: "endpoint-key", lineageId: "00000000-0000-4000-8000-000000000009" } }))
    access.close()
    let lineup = ["inkling-2-mini:latest"]
    const requests: { url: string; authorization: string | null }[] = []
    const original = globalThis.fetch
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") })
      return Response.json({ object: "list", data: lineup.map((id) => ({ id, object: "model", owned_by: "library" })) })
    }, { preconnect: original.preconnect })
    const modules = () => composeFirstPartyModules()
    const calls: string[] = []
    const service = createProviderModelPreferenceService({ ...unusedProviderModelWrites(), displayName: (id) => id, allowTrainingRoutes: () => false, persist: async () => "next", persistAllDeselected: async () => "next" })
    const prepare = createEligibilityPreparation({
      allowTrainingRoutes: () => false,
      userDataRoot,
      resolveKey: async (value) => Redacted.make(value),
      moduleSelection: modules, observeAuth: diskAuthObservation(modules),
      prepare: service.prepare,
      publish: service.publish,
      current: service.state,
      inputRevision: () => ({ auth: "auth-v1", preferences: "preferences-v1" }),
      resolveCatalog: (deps) => {
        calls.push([deps.discoveryMode, ...deps.providerIds ?? []].join(":"))
        return resolveProviderModelCatalog(deps)
      },
    })
    const ollama = { id: "ollama", section, displayName: "Ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, catalogId: undefined, contextLimit: 32_768 }
    const declared = { id: "declared", section, displayName: "Declared", baseUrl: "http://localhost:8080/v1", modelIds: new Set(["model-a"]), catalogId: undefined, contextLimit: 32_768 }
    const account = accessProviderAccountKey({ kind: "singleton", providerId: "ollama", spendMode: "direct_api" })
    const settled = async (read: "saved-only" | "ordinary" = "ordinary") => {
      if (read === "saved-only") await prepare.capture(profile, (state) => state, undefined, "saved-only")
      else await prepare(profile)
      await prepare.awaitDiscovery(profile, AbortSignal.timeout(1_000))
      const state = service.state(profile.id)
      if (state === undefined) throw new Error("eligibility was not published")
      return state
    }
    // What a new session can pick from this state.
    const picker = (state: ProviderModelEligibilityState) => [...state.picker.keys()].toSorted()
    const forget = () => {
      calls.length = 0
      requests.length = 0
    }
    try {
      await settled()
      forget()
      installCustomProviders([ollama])
      const added = await settled(firstRead)
      expect(added.inventoryCandidates.get(account)?.catalog).toEqual({ kind: "available", provenance: "first-party", liveOutcome: "valid" })
      expect(picker(added)).toEqual(["inkling-2-mini:latest"])
      // Only the new entry is listed: no listing without scope, and no request to any other endpoint.
      expect(calls).toEqual(["cached-first", "refresh:ollama"])
      expect(requests).toEqual([{ url: "http://localhost:11434/v1/models", authorization: section === "custom_providers" ? "Bearer endpoint-key" : null }])

      // Removal lists nothing and leaves new sessions without the entry's models.
      forget()
      installCustomProviders([])
      const removed = await settled()
      expect(removed.inventoryCandidates.has(account)).toBe(false)
      expect(picker(removed)).toEqual([])
      expect(calls).toEqual(["cached-first"])

      // The same entry added back lists the endpoint again, so a model the server gained meanwhile reaches new sessions.
      forget()
      lineup = ["inkling-2-mini:latest", "inkling-3:latest"]
      installCustomProviders([ollama])
      const readded = await settled(firstRead)
      expect(calls).toEqual(["cached-first", "refresh:ollama"])
      expect(picker(readded)).toEqual(["inkling-2-mini:latest", "inkling-3:latest"])

      // An entry with declared models has nothing to list.
      forget()
      installCustomProviders([ollama, declared])
      await settled()
      expect(calls).toEqual(["cached-first"])
      expect(requests).toEqual([])
    } finally {
      globalThis.fetch = original
      clearSharedModelListingClients()
      installCustomProviders([])
      await prepare.dispose()
      await service.dispose()
    }
  })

  test("lists an entry added during an access audit without waiting for the audit", async () => {
    const service = createProviderModelPreferenceService({ ...unusedProviderModelWrites(), displayName: (id) => id, allowTrainingRoutes: () => false, persist: async () => "next", persistAllDeselected: async () => "next" })
    const audited = { kind: "subscription", providerId: "openai", instanceId: "first", spendMode: "included" } as const
    const local = { kind: "singleton", providerId: "ollama", spendMode: "direct_api" } as const
    const offering: CatalogModelOffering = { wireModelId: "inkling-2-mini:latest", metadata: null, dataUse: "standard", transport: "chat-completions" }
    const audit = Promise.withResolvers<void>()
    const calls: string[] = []
    let saved = false
    const prepare = createEligibilityPreparation({
      allowTrainingRoutes: () => false,
      userDataRoot: DIRECTORIES.userDataRoot,
      resolveKey: async () => undefined,
      moduleSelection: () => composeFirstPartyModules([]), observeAuth: diskAuthObservation(() => composeFirstPartyModules([])),
      prepare: service.prepare,
      publish: service.publish,
      current: service.state,
      inputRevision: () => ({ auth: "auth-v1", preferences: "preferences-v1" }),
      resolveAuth: async () => testAuthContext(),
      resolveCatalog: async ({ discoveryMode, providerIds }) => {
        calls.push([discoveryMode, ...providerIds ?? []].join(":"))
        if (discoveryMode === "audit") await audit.promise
        saved ||= discoveryMode === "refresh" && providerIds?.has(local.providerId) === true
        const empty: ResolvedProviderModels = { catalog: new Set(), curatedDefault: new Set(), enabled: new Set(), disabled: new Set(), effective: new Set() }
        const models = new Map(saved ? [[offering.wireModelId, [offering]]] : [])
        type Candidate = ResolvedProviderModelCatalogs["inventoryCandidates"] extends ReadonlyMap<string, infer Value> ? Value : never
        const candidates = new Map<string, Candidate>([[accessProviderAccountKey(audited), {
          candidate: audited, configured: true, currentConnection: true, enabledOfferings: new Map(), inventoryOfferings: new Map(),
          outcome: { kind: "catalog", provenance: "first-party-cached", liveOutcome: "valid", rows: [] }, audit: { remaining: discoveryMode === "audit" ? 0 : 1, refused: 0 },
        }]])
        if (customProviderById(local.providerId) !== undefined) candidates.set(accessProviderAccountKey(local), {
          candidate: local, configured: true, currentConnection: true, enabledOfferings: saved ? models : null, inventoryOfferings: models,
          outcome: saved ? { kind: "catalog", provenance: "first-party", liveOutcome: "valid", rows: [{ modelId: offering.wireModelId, offerings: [offering] }] } : { kind: "unavailable", reason: "discovery-pending" },
        })
        return { providers: new Map(), accounts: new Map([...candidates.keys()].map((key) => [key, empty])), inventoryCandidates: candidates, modelInfos: new Map(), enabledModels: new Map() }
      },
    })
    try {
      await prepare(PROFILE)
      while (!calls.includes("audit")) await Bun.sleep(1)
      installCustomProviders([{ id: "ollama", section: "local_providers", displayName: "Ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, catalogId: undefined, contextLimit: 32_768 }])
      await prepare(PROFILE)
      // The audit still runs, and the new entry's listing has already published its models.
      await prepare.awaitDiscovery(PROFILE, AbortSignal.timeout(1_000))
      expect(calls).toContain("refresh:ollama")
      expect(service.state(PROFILE.id)?.inventoryCandidates.get(accessProviderAccountKey(local))?.catalog).toEqual({ kind: "available", provenance: "first-party", liveOutcome: "valid" })
    } finally {
      audit.resolve()
      installCustomProviders([])
      await prepare.dispose()
      await service.dispose()
    }
  })
})
