import { describe, expect, test } from "bun:test"
import { authDir } from "../../../../../../src/infra/platform/files/paths.js"
import { createEligibilityPreparation } from "../../../../../../src/orchestration/app-service/auth/models/eligibility-preparation.js"
import { createProviderModelPreferenceService } from "../../../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { testDirectories } from "../../../../../helpers/directories.js"
import { testAuthContext } from "../../../../../helpers/auth-context.js"
import { unusedProviderModelWrites } from "../../../../../helpers/provider-model-writes.js"
import { diskAuthObservation } from "../../../../../helpers/profile-auth-observation.js"
import { installCustomProviders } from "../../../../../helpers/custom-providers.js"

const DIRECTORIES = testDirectories(process.cwd())
const PROFILE = { id: "work", directory: authDir(DIRECTORIES.userDataRoot, "work") }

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
})
