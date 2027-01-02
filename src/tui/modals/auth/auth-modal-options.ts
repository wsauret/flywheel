import { authProviderSections, compareAuthProviders } from "../../../protocol/client/providers/provider-summary.js"
import type { ProviderModelChoice } from "../../../protocol/client/auth/provider-account-copy.js"
import type { CredentialProviderId } from "../../../infra/providers/auth/store/auth-store-types.js"
import type { AuthFileAttention, AuthProviderAccountStatus, AuthProviderAttention, AuthProviderSource, AuthProviderStatus, AuthServerEntry, RuntimeAuthProfileView, RuntimeAuthLoginQuestion } from "../../../protocol/auth/auth-status-protocol-types.js"
import type { AuthProfileScopeLabel } from "../../hooks/overlays/modals/profile/auth-profile-selection.js"
import type { RuntimeAuthProfileWriteScope } from "../../../protocol/auth/auth-profile-selection-protocol-types.js"
import type { ProviderCatalogDiscovery, ProviderModelRow, ProviderModelTarget, ProviderModelView } from "../../../protocol/auth/provider-model-preference-protocol-types.js"
import { shownOf, type Held } from "../../../protocol/runtime/reading.js"
import type { ProfileDeletionQuestion } from "./profile-deletion-question.js"
import { authStatusPresentation } from "./auth-status-presentation.js"
import type { RuntimeAuthLoginPrompt, RuntimeAuthLoginToken } from "../../../protocol/auth/auth-login-protocol-types.js"

import type { SubscriptionSpendConsentView } from "../../../protocol/auth/subscription-spend-consent-protocol-types.js"

export type SubscriptionCapabilityAccount = Extract<SubscriptionSpendConsentView, { readonly kind: "available" }>["accounts"][number]

export interface ProviderOption {
  id: CredentialProviderId
  label: string
  kind: "subscription" | "singleton" | "connect"
  source: AuthProviderSource
  expired: boolean
  loginMethod: AuthProviderStatus["loginMethod"]
  /** The external program that owns the login, as a person reads it; its accounts take no label. Absent for a stored credential. */
  loginProgram?: string
  group: "model" | "web"
  modelSelectionAvailable: boolean
  accounts: readonly AuthProviderAccountStatus[]
  capabilityAccounts: readonly SubscriptionCapabilityAccount[]
  detail?: string
  /** The flywheel.toml entry that the row shows. */
  server?: AuthServerEntry
  keyHint?: string
  keyPrefix?: string
  catalog?: ProviderCatalogDiscovery
  attention?: AuthProviderAttention
  freeRoutes?: { readonly enabled: boolean; readonly eligibilityRevision: number }
}

/** One step of Add server, or the question before a server's entry is removed. Like a Disconnect, it covers the list
 *  without replacing it, so closing it returns to the list. */
export type ServerDialog =
  | { readonly kind: "address"; readonly phase: "searching" | "ready" | "checking"; readonly found: boolean; readonly error?: string }
  /** The server at `address` asks for a key, which goes into `profile`. The first request for a key is an answer to act
   *  on; a later one is a problem with the key that was sent. */
  | { readonly kind: "key"; readonly address: string; readonly profile: { readonly id: string; readonly displayName: string }; readonly checking: boolean; readonly answer?: { readonly text: string; readonly problem: boolean } }
  | { readonly kind: "added"; readonly id: string; readonly baseUrl: string; readonly models: readonly string[] }
  | { readonly kind: "remove"; readonly server: Pick<AuthServerEntry, "id" | "section">; readonly label: string; readonly removing: boolean; readonly error?: string }

/** A Disconnect target resolved against the published providers. */
export interface DisconnectConfirmation {
  readonly option: ProviderOption
  readonly account?: AuthProviderAccountStatus
}

export type AuthRow =
  | { kind: "profile"; profile: RuntimeAuthProfileView; position: number; total: number; scopeLabel: AuthProfileScopeLabel }
  | { kind: "file-attention"; attention: AuthFileAttention }
  | { kind: "heading"; label: string }
  | { kind: "provider-group"; option: ProviderOption }
  | { kind: "provider"; option: ProviderOption; add?: true; capabilityAccount?: SubscriptionCapabilityAccount }
  | { kind: "account"; option: ProviderOption; account: AuthProviderAccountStatus; capabilityAccount?: SubscriptionCapabilityAccount }
  /** Opens Add server; it ends the Add list. */
  | { kind: "add-server" }

/** A subscription's one compact row and its expanded account row have the same selection identity. */
export function authRowKey(row: AuthRow): string {
  switch (row.kind) {
    case "heading": return row.label
    case "provider": {
      if (row.add) return `add:${row.option.id}`
      const account = soleAccount(row.option)
      return account ? `account:${account.accountCorrelationId}` : `provider:${row.option.id}`
    }
    case "provider-group": return `group:${row.option.id}`
    case "account": return `account:${row.account.accountCorrelationId}`
    default: return row.kind
  }
}

export type ProviderSettingsTarget =
  | { readonly kind: "provider"; readonly modelTarget: ProviderModelTarget }
  | { readonly kind: "account"; readonly account: AuthProviderAccountStatus; readonly modelTarget: ProviderModelTarget; readonly capability?: SubscriptionCapabilityAccount }

export type AuthView =
  | { kind: "list" }
  | { kind: "login-question"; question: RuntimeAuthLoginQuestion; choice: "login" | "decline"; submitting?: true }
  | { kind: "model-accounts"; profileId?: string; profileName?: string; choices: readonly ProviderModelChoice[] }
  /** One account's models. `error` and `notice` say how the last write ended. */
  | { kind: "provider-models"; profileId: string; profileName?: string; accountDetail?: string; returnTo?: "chooser" | "pop"; target: ProviderModelTarget; providerTitle: string; models: Held<ProviderModelView>; savingAutoEnable?: boolean; rechecking?: boolean; notice?: string; error?: string; query: string }
  | { kind: "provider-settings"; option: ProviderOption; target: ProviderSettingsTarget; attentionPath?: string; freeRoutes?: { readonly enabled: boolean; readonly eligibilityRevision: number; readonly changing: boolean; readonly feedback?: string } }
  /** One account's paid-use question: closing it records an answer (PI-MODEL-018). */
  | { kind: "paid-use-question"; option: ProviderOption; account: AuthProviderAccountStatus; capability: SubscriptionCapabilityAccount; returnTo: "list" | "close" }
  | { kind: "api-key-input"; providerId: CredentialProviderId; label: string; keyPrefix?: string; reconnectInstanceId?: string; ownerLabel?: string }
  | { kind: "rename-input"; profileId: string; providerId: CredentialProviderId; instanceId: string; accountCorrelationId: string; label: string }
  | { kind: "profile-create-input"; scope: RuntimeAuthProfileWriteScope; error?: string }
  | { kind: "profile-rename-input"; id: string; label: string; error?: string }
  | { kind: "profile-deletion"; question: ProfileDeletionQuestion }
  /** A question the provider's login flow asks before it starts; `submitted` once the person answered it. */
  | { kind: "login-prompt"; providerId: CredentialProviderId; label: string; ownerLabel?: string; prompt: RuntimeAuthLoginPrompt; submitted?: true }
  /** The runtime asks before a new paid account replaces the free-plan accounts of its provider (PI-MODEL-069). */
  | { kind: "login-confirmation"; providerId: CredentialProviderId; label: string; ownerLabel?: string; message: string; choice: "replace" | "keep"; submitting?: true }
  | { kind: "device-code"; providerId: CredentialProviderId; label: string; ownerLabel?: string; userCode?: string; url: string; question?: RuntimeAuthLoginQuestion }
  /** A browser login, with the field for the code or address that the provider's page shows; `submitted` once the
   *  person gave one, while the login checks it. With `token`, the field takes a login token too, and `refusal` says
   *  why the runtime did not accept the last one. */
  | { kind: "browser-auth"; providerId: CredentialProviderId; label: string; ownerLabel?: string; url: string; returnMode?: "automatic" | "manual"; token?: RuntimeAuthLoginToken; submitted?: true; refusal?: string; question?: RuntimeAuthLoginQuestion }

/** The provider a nested view belongs to, so a provider that leaves the
 *  published list takes its view with it. */
export function nestedAuthViewProviderId(view: AuthView): string | undefined {
  switch (view.kind) {
    case "provider-models": return view.target.providerId
    case "provider-settings":
    case "paid-use-question": return view.option.id
    case "api-key-input":
    case "login-prompt":
    case "login-confirmation":
    case "device-code":
    case "browser-auth": return view.providerId
    default: return undefined
  }
}

export function filterProviderModelRows(rows: readonly ProviderModelRow[], query: string): readonly ProviderModelRow[] {
  const normalized = query.trim().toLowerCase()
  return normalized.length === 0 ? rows : rows.filter((row) => row.modelId.toLowerCase().includes(normalized))
}

/** Whether ctrl+d can clear the provider's model list. The model list footer shows the shortcut under the same condition. */
export function providerModelsCanDeselect(view: AuthView): boolean {
  const models = view.kind === "provider-models" ? shownOf(view.models) : undefined
  return models?.catalog.kind === "available"
    && models.catalog.liveOutcome !== "authentication-invalid"
    && models.rows.length > 0
}


export function buildProviderOptions(statuses: readonly AuthProviderStatus[], consent?: SubscriptionSpendConsentView): ProviderOption[] {
  return statuses.toSorted(compareAuthProviders).map((status): ProviderOption => ({
    id: status.providerId,
    label: status.displayName,
    kind: status.kind,
    source: status.source,
    expired: status.expired,
    loginMethod: status.loginMethod,
    ...(status.loginProgram === undefined ? {} : { loginProgram: status.loginProgram }),
    group: status.group,
    modelSelectionAvailable: status.modelCapable,
    accounts: status.accounts,
    capabilityAccounts: consent?.kind === "available" ? (consent.accounts ?? []).filter((account) => account.providerId === status.providerId) : [],
    ...(status.detail === undefined ? {} : { detail: status.detail }),
    ...(status.server === undefined ? {} : { server: status.server }),
    ...(status.keyHint === undefined ? {} : { keyHint: status.keyHint }),
    ...(status.keyPrefix === undefined ? {} : { keyPrefix: status.keyPrefix }),
    ...(status.catalog === undefined ? {} : { catalog: status.catalog }),
    ...(status.attention === undefined ? {} : { attention: status.attention }),
    ...(status.freeRoutes === undefined ? {} : { freeRoutes: status.freeRoutes }),
  }))
}

export function buildAuthRows(providers: readonly ProviderOption[], profile?: RuntimeAuthProfileView, scopeLabel: AuthProfileScopeLabel = "New sessions", consent?: SubscriptionSpendConsentView, fileAttention?: AuthFileAttention, order?: Map<string, number>): AuthRow[] {
  const profileIndex = profile?.availableProfiles.findIndex((candidate) => candidate.id === profile.id) ?? -1
  const profileRow: AuthRow[] = profile === undefined ? [] : [{
    kind: "profile",
    profile,
    position: Math.max(0, profileIndex) + 1,
    total: Math.max(1, profile.availableProfiles.length),
    scopeLabel,
  }]
  const { sections, add } = authProviderSections(providers, consent, order)
  const rows: AuthRow[] = [...profileRow]
  if (fileAttention) rows.push({ kind: "file-attention", attention: fileAttention })
  for (const { label, providers: options } of sections) rows.push({ kind: "heading", label }, ...options.flatMap(option => providerRows(option, consent)))
  rows.push({ kind: "heading", label: "Add a provider" })
  for (const option of add) rows.push({ kind: "provider", option, add: true })
  rows.push({ kind: "add-server" })
  return rows
}

function providerRows(option: ProviderOption, consent?: SubscriptionSpendConsentView): AuthRow[] {
  const capabilityFor = (account: AuthProviderAccountStatus): SubscriptionCapabilityAccount | undefined => consent?.kind === "available"
    ? consent.accounts.find((candidate) => candidate.providerId === option.id && candidate.accountCorrelationId === account.accountCorrelationId)
    : undefined
  if (option.accounts.length > 1) {
    return [
      { kind: "provider-group", option },
      ...option.accounts.map((account): AuthRow => ({ kind: "account", option, account, ...(capabilityFor(account) === undefined ? {} : { capabilityAccount: capabilityFor(account) }) })),
    ]
  }
  const [account] = option.accounts
  const sole = account === undefined ? undefined : capabilityFor(account)
  return [{ kind: "provider", option, ...(sole === undefined ? {} : { capabilityAccount: sole }) }]
}

export function soleAccount(option: ProviderOption): AuthProviderAccountStatus | undefined {
  return option.accounts.length === 1 ? option.accounts[0] : undefined
}

/** The settings page with the published account that it is about, or the list when that account left. The page keeps its
 *  own free routes, which can be newer than the publication, until `anotherProfile` is the one that is published. */
export function refreshProviderSettings(view: Extract<AuthView, { kind: "provider-settings" }>, providers: readonly ProviderOption[], anotherProfile: boolean): AuthView {
  const { freeRoutes: own, ...page } = view
  const routesOf = (published: ProviderOption["freeRoutes"]) => {
    const freeRoutes = anotherProfile ? published && { ...published, changing: false } : own
    return freeRoutes === undefined ? {} : { freeRoutes }
  }
  const option = providers.find((candidate) => candidate.id === view.option.id)
  if (option === undefined) return { kind: "list" }
  if (view.target.kind === "provider") return { ...page, option, ...routesOf(option.freeRoutes) }
  const target = view.target
  const account = option.accounts.find((candidate) => candidate.instanceId === target.account.instanceId)
  if (account === undefined) return { kind: "list" }
  const capabilityId = target.capability?.accountCorrelationId
  const capability = capabilityId === undefined ? undefined : option.capabilityAccounts.find((candidate) => candidate.accountCorrelationId === capabilityId)
  return { ...page, option, ...routesOf(account.freeRoutes), target: { ...target, account, ...(capability === undefined ? {} : { capability }) } }
}

export function statusText(option: ProviderOption): string {
  return authStatusPresentation(option).text
}

export function isConfigured(option: ProviderOption): boolean {
  return authStatusPresentation(option).configured
}
