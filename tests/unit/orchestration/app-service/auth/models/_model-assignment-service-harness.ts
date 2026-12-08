import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AuthContext } from "../../../../../../src/infra/providers/auth/auth-context.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { authDir } from "../../../../../../src/infra/platform/files/paths.js"
import { inMemoryEventReader } from "../../../../../helpers/in-memory-event-reader.js"
import { createRuntimeModelAssignmentService } from "../../../../../../src/orchestration/app-service/auth/models/model-assignment-service.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import type { RoleAssignments } from "../../../../../../src/orchestration/session/metadata/schemas.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { FLYWHEEL_DIR_NAME } from "../../../../../../src/infra/platform/files/directory-authorities.js"
import { makeModelsClient, modelInfo } from "../../../../../helpers/model-tier-fixtures.js"
import { chatEntry } from "../../app-service-doubles.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { CONFIG_DEFAULTS } from "../../../../../../src/orchestration/config/schema/schema.js"
import { fakeListingClient } from "../../../../../helpers/fake-listing-client.js"
import { authProviders } from "../../../../../helpers/auth-context.js"
import { AVAILABLE_MODELS, availabilityOwner, pickerEligibility, providerModelCatalogs } from "../../model-assignment-service-fixtures.js"
import { refusingEventWriter } from "../../../../../helpers/event-writer-doubles.js"

export const DEFAULT_ROLES = {
  chat: { model: "gpt-5.5", effort: "medium", provider: "openai_api" },
  "workflow-agent": { model: "gpt-5.5", effort: "high", provider: "openai_api" },
} satisfies RoleAssignments

export const UNUSED_EVENT_READER = inMemoryEventReader([])

export const UNUSED_EVENT_WRITER = refusingEventWriter()

export function transientChatStore() {
  return {
    get: (id: string) => id === "chat-new"
      ? chatEntry({ conversationId: "conv-new", description: "New Chat", outputBlocks: () => [] })
      : undefined,
  }
}

// The chat entry that every service of this file starts with, and the entry of a role with none.
export const SEEDED_CHAT = { kind: "value", value: { model: "gpt-5.5", effort: "medium" } } as const
export const ABSENT = { kind: "absent" } as const
export const MODULES = ["workflows", "skills", "subagents", "learning", "background-commands"] as const
export const FULL_AVAILABILITY = await availabilityOwner(MODULES)

export const AUTH: AuthContext = {
  providers: authProviders({ apiKeys: { openai_api: "[redacted secret]" } }),
  credentialLineages: {}, droppedCredentials: [],
}

export const ASSIGNMENT_MODELS_CLIENT = makeModelsClient({
  "gpt-5.5": modelInfo("openai", "gpt-5.5", "gpt", 5, 30, "2026-04-01"),
  "gpt-5-mini": modelInfo("openai", "gpt-5-mini", "gpt-mini", 0.25, 2, "2026-04-01"),
})

/** A temporary directory maker and the services over it. Call it once at
 *  the top level of a test file, which then removes every directory that its
 *  services made. */
export function modelAssignmentHarness() {
  const temporaryDirectory = temporaryDirectories()
  /** A model-assignment service over a fresh config file with `gpt-5.5` at
   *  medium effort for chat, and the remaining defaults of `DEFAULT_ROLES`. */
  async function compoundService(manager: Parameters<typeof createRuntimeModelAssignmentService>[0]["roleCaptureStore"], prepareModelEligibility?: () => Promise<void>, availability = FULL_AVAILABILITY, eligibility = pickerEligibility(), moduleSelection = () => composeFirstPartyModules(), eventStore = asAsyncEventReadSurface(UNUSED_EVENT_READER)) {
    const dir = temporaryDirectory("flywheel-models-")
    // The account home lives in the case's own directory, not the process-shared
    // test home, because the config owner copies legacy root roles into every
    // profile it finds there, including profiles that other test files create.
    const userDataRoot = join(dir, "account", FLYWHEEL_DIR_NAME)
    const configPath = join(dir, "flywheel.toml")
    writeFileSync(configPath, '[profiles.default.roles.chat]\nmodel = "gpt-5.5"\neffort = "medium"\n')
    const configOwner = await createRuntimeConfigOwner({ userDataRoot, configPath, watch: false })
    const service = createRuntimeModelAssignmentService({
      roleCaptureStore: manager,
      sessionStore: transientChatStore(),
      projectRoot: dir,

      eventStore,
      eventWriter: UNUSED_EVENT_WRITER,
      availability,
      moduleSelection,
      config: () => configOwner.snapshot().config,
      refreshConfig: async () => (await configOwner.refresh()).config,
      materializeDefaults: async () => DEFAULT_ROLES,
      prepareModelEligibility,
      configDepsForScope: () => ({
        userDataRoot,
        authDirectory: () => authDir(userDataRoot, "default"),
        authProfileId: () => "default",
        resolveKey: async () => undefined,
        moduleSelection,
        configPath,
        config: CONFIG_DEFAULTS,
        auth: AUTH,
        availableModels: new Map([...AVAILABLE_MODELS].map(([family, models]) => [family, new Set([...models].filter((model) => eligibility.has(model)))])),
        providerModelEligibility: () => eligibility,
        providerModelCatalogs,
        listingClient: fakeListingClient(AVAILABLE_MODELS),
        modelsClient: ASSIGNMENT_MODELS_CLIENT,
        modelInfos: ASSIGNMENT_MODELS_CLIENT.modelInfos,
      }),
    })
    return { service, configPath, configOwner, userDataRoot }
  }
  return { temporaryDirectory, compoundService }
}
