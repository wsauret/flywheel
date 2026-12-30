import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import type { AuthModalHook } from "../../../../../src/tui/hooks/overlays/modals/auth/auth-modal-types.js"
import type { AuthView } from "../../../../../src/tui/modals/auth/auth-modal-options.js"
import { currentHeld } from "../../../../helpers/current-held.js"

type ProviderModelsView = Extract<AuthView, { kind: "provider-models" }>

/** The page of the modal beside the models that it draws and the highlight of its list. */
export function shownPage(modal: AuthModalHook) {
  const view = modal.authView()
  const cursor = modal.authModalCursor()
  if (view.kind !== "provider-models") return { ...view, cursor }
  const models = shownOf(view.models)
  return { ...view, ...models, rows: models?.rows ?? [], loading: view.models.kind === "reading", cursor }
}

/** A page of models that were read, with what a test names in place of the defaults. */
export function modelsPage({ rows, models, ...view }: Partial<Omit<ProviderModelsView, "models">> & { readonly rows: ProviderModelView["rows"]; readonly models?: Partial<ProviderModelView> }): ProviderModelsView {
  const target = view.target ?? { kind: "singleton", providerId: "openai_api" }
  return { kind: "provider-models", profileId: "default", target, providerTitle: "OpenAI API", query: "", ...view, models: currentHeld<ProviderModelView>({
    profileId: "default", eligibilityRevision: 1, target, providerDisplayName: "OpenAI API", autoEnableNewModels: false, catalog: providerModelView.catalog, rows, ...models,
  }) }
}

export const providerModelView = {
  profileId: "default",
  eligibilityRevision: 7,
  target: { kind: "singleton", providerId: "anthropic_api" },
  autoEnableNewModels: true,
  providerDisplayName: "Anthropic API Key",
  catalog: { kind: "available", provenance: "first-party", liveOutcome: "valid" },
  rows: [{ modelId: "claude-opus-4-1", checked: false, optInAvailable: true, configured: true }, { modelId: "claude-sonnet-4", checked: true, optInAvailable: true, configured: true, unavailableReason: "Allow training routes" }],
  preferenceAvailable: true,
} as const

export const openRouterAuthView = {
  eligibilityRevision: 7,
  providers: [{ providerId: "openrouter", kind: "singleton", source: "stored_key", expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 40, group: "model", displayName: "OpenRouter API Key", accounts: [], freeRoutes: { enabled: false, eligibilityRevision: 7 } }],
  warnings: [],
  profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
  subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
} satisfies RuntimeAuthView
