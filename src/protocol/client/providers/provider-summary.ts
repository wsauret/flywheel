import { paidModeAwaitsAnswer, type SubscriptionSpendConsentView } from "../../auth/subscription-spend-consent-protocol-types.js"
import { authStatusReading } from "../auth/auth-status-state.js"
import { loginExpired, providerCatalogRequiresReconnect } from "../auth-login.js"
import type { AuthProviderAccountStatus, AuthProviderSource, AuthProviderStatus, RuntimeAuthView } from "../../auth/auth-status-protocol-types.js"

/** When no provider can serve, name the first model login or key to repair. */
export function providerSetupAction(auth: RuntimeAuthView | undefined): string {
  const repair = auth?.providers.find(provider => provider.group === "model" && (loginExpired(provider) || provider.source === "invalid" || providerCatalogRequiresReconnect(provider.catalog) || provider.accounts.length > 0))
  return repair ? `Reconnect ${repair.displayName}` : "Connect a model provider"
}

export const NO_PROVIDER_REFUSAL = "Message not sent. Connect a model provider first."

/** One model provider, as the panel needs to show it. */
export interface ProviderSummary {
  readonly id: string
  readonly displayName: string
  readonly connected: boolean
  readonly expired: boolean
  /** Carried through so the panel can say what is actually wrong. A key the
   *  provider rejected and a config file that failed to load both look like
   *  "not connected" from here, and each needs a different thing done about it. */
  readonly source: AuthProviderSource
  readonly detail?: string
  readonly loginMethod: AuthProviderStatus["loginMethod"]
}

/** The model providers of an auth view, in display order. Non-model providers
 *  (search, tooling) never reach the panel: they are not something a person
 *  connects to get a turn. */
export function summarizeProviders(auth: RuntimeAuthView): readonly ProviderSummary[] {
  return auth.providers
    .filter((provider) => provider.group === "model")
    .map((provider) => ({
      id: provider.providerId,
      displayName: provider.displayName,
      connected: provider.source === "stored_key" || provider.source === "oauth" || provider.source === "keyless",
      expired: loginExpired(provider),
      source: provider.source,
      ...(provider.detail === undefined ? {} : { detail: provider.detail }),
      loginMethod: provider.loginMethod,
    }))
    .toSorted((left, right) => left.displayName.localeCompare(right.displayName))
}

/** Inventory order breaks ties within each section. */
export function compareAuthProviders(left: AuthProviderStatus, right: AuthProviderStatus): number {
  return (left.group === right.group ? 0 : left.group === "model" ? -1 : 1)
    || left.statusRank - right.statusRank || left.displayName.localeCompare(right.displayName)
}

type ListProvider = Pick<AuthProviderStatus, "source" | "kind" | "expired" | "attention" | "catalog" | "server" | "loginMethod" | "accounts"> & { readonly id: string }

/** Every connected provider belongs to one section: a plan that the person subscribes to, or a key or server. The
 *  credential does not decide it, because some subscriptions sign in with a key. */
const CONNECTED_SECTIONS = [
  { label: "Subscriptions", subscription: true },
  { label: "API keys and servers", subscription: false },
] as const

/** Whether the person must repair the provider or one of its logins before it can serve. */
export function providerNeedsAction(provider: Pick<ListProvider, "source" | "expired" | "attention" | "catalog" | "accounts">): boolean {
  return provider.source === "unconfigured" || [provider, ...provider.accounts].some(login => authStatusReading(login).tone === "warning")
}

/** The connected providers by section, without empty sections, and the providers to add.
 *  Pin the initial action order for each open list. New arrivals follow the rows already on screen in their section. */
export function authProviderSections<T extends ListProvider>(providers: readonly T[], consent?: SubscriptionSpendConsentView, order = new Map<string, number>()) {
  const add = providers.filter(provider => provider.loginMethod !== "none" && provider.source !== "misconfigured"
    && (provider.kind === "subscription" || (provider.source === "unconfigured" && provider.server === undefined)))
  const connected = providers.filter(provider => provider.source !== "unconfigured" || provider.server !== undefined
    || provider.accounts.length > 0 || provider.attention !== undefined)
  const capabilities = new Map(consent?.kind === "available" ? consent.accounts.map(row => [row.accountCorrelationId, row] as const) : [])

  function priority(account: AuthProviderAccountStatus): number {
    if (authStatusReading(account).tone === "warning") return 0
    const capability = capabilities.get(account.accountCorrelationId)
    if (capability?.providerStatus === "exhausted") return 1
    if (capability?.providerStatus === "warning" || capability?.modes.some(paidModeAwaitsAnswer)) return 2
    return 3
  }
  function pinned<R>(rows: readonly R[], key: (row: R) => string, rank: (row: R) => number): R[] {
    const arrivals = rows.filter(row => !order.has(key(row)))
    for (const row of arrivals.sort((a, b) => rank(a) - rank(b))) order.set(key(row), order.size)
    // SAFETY: Every key absent on entry was assigned a position in the loop above.
    return rows.toSorted((a, b) => order.get(key(a))! - order.get(key(b))!)
  }

  const ordered = pinned(connected, provider => `provider:${provider.id}`, provider =>
    providerNeedsAction(provider) ? 0 : Math.min(3, ...provider.accounts.map(priority)))
    .map(provider => ({ ...provider, accounts: pinned(provider.accounts, account => `account:${account.accountCorrelationId}`, priority) }))
  return {
    sections: CONNECTED_SECTIONS
      .map(({ label, subscription }) => ({ label, providers: ordered.filter(provider => (provider.kind === "subscription") === subscription) }))
      .filter(section => section.providers.length > 0),
    add: pinned(add, provider => `add:${provider.id}`, provider => provider.accounts.length ? 0 : 1),
  }
}
