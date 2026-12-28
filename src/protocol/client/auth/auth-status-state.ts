import { loginExpired, providerCatalogRequiresReconnect } from "../auth-login.js"
import type { AuthAccountAttention, AuthProviderAttention, AuthProviderSource, RuntimeAuthView } from "../../auth/auth-status-protocol-types.js"
import type { ProviderCatalogDiscovery } from "../../auth/provider-model-preference-protocol-types.js"

/** What the auth view states about one provider or one account. */
export interface AuthStatusInput {
  readonly source: AuthProviderSource
  readonly expired: boolean
  readonly renewable?: true
  readonly accounts?: readonly AuthStatusInput[]
  readonly attention?: AuthProviderAttention | AuthAccountAttention
  readonly catalog?: ProviderCatalogDiscovery
}

function needsAttention(status: AuthStatusInput): boolean {
  return status.attention !== undefined || providerCatalogRequiresReconnect(status.catalog)
}

export const AUTH_READINGS = {
  "needs-attention": { text: "Needs attention", tone: "warning" },
  unconfigured: { text: "Not connected", tone: "muted" },
  misconfigured: { text: "Misconfigured", tone: "warning" },
  expired: { text: "Expired", tone: "warning" },
  keyless: { text: "No key needed", tone: "healthy" },
  connected: { text: "Connected", tone: "healthy" },
  exhausted: { text: "Usage exhausted", tone: "warning" },
  warning: { text: "Usage low", tone: "warning" },
} as const

/** A quota warning never replaces a login problem (PI-MODEL-117). */
export function authStatusReading(status: AuthStatusInput, usage?: "ok" | "warning" | "exhausted" | "unknown") {
  if (needsAttention(status) || status.source === "invalid") return AUTH_READINGS["needs-attention"]
  if (status.source === "unconfigured" || status.source === "misconfigured" || status.source === "keyless") return AUTH_READINGS[status.source]
  if (loginExpired(status)) return AUTH_READINGS.expired
  return usage === "exhausted" || usage === "warning" ? AUTH_READINGS[usage] : AUTH_READINGS.connected
}

/** Settings and the CLI summarize a provider, including problems on individual accounts. */
export function providerStatusReading(provider: AuthStatusInput | undefined) {
  if (!provider) return AUTH_READINGS.unconfigured
  if (provider.accounts?.some(needsAttention)) return AUTH_READINGS["needs-attention"]
  return authStatusReading(provider)
}

/** Settings reports exhaustion only when every usable login has a confirmed exhausted allowance. */
export function accountStateReading(auth: RuntimeAuthView | undefined, providerId: string) {
  const provider = auth?.providers.find(candidate => candidate.providerId === providerId)
  const reading = providerStatusReading(provider)
  const exhausted = auth?.exhaustedAccountIds
  if (!provider || reading !== AUTH_READINGS.connected || !exhausted) return reading
  const accounts = provider.accounts.filter(account => !loginExpired(account))
  return accounts.length > 0 && accounts.every(account => exhausted.includes(account.accountCorrelationId)) ? AUTH_READINGS.exhausted : reading
}
