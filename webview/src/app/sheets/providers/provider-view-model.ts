import type { RuntimeAuthStatusSnapshotResult, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ClientContextValue } from "../../client-context.js"
import { authStatusState } from "../../../../../src/protocol/client/auth/auth-status-state.js"
import { serverApiNote } from "../../../../../src/protocol/client/auth/server-copy.js"
import { accountReading, disconnectConsequence, paidUseEvidence } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import { paidModeAwaitsAnswer, subscriptionSpendConsentEnvelopeIds, type SubscriptionSpendConsentMutation } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"

/** Record the setup explanation on this device and return whether to show it. */
export function firstProviderSetup(): boolean {
  const key = "flywheel.provider-setup.explained"
  try {
    if (localStorage.getItem(key)) return false
    localStorage.setItem(key, "1")
  } catch {
    // A device that denies storage cannot remember the explanation.
  }
  return true
}

/** Models can open either sheet on the defaults while another profile owns the chat. Never carry an account id across profiles. */
export function providerSheetSource(client: ClientContextValue) {
  const focus = client.sheetFocus()
  const origin = focus?.kind === "provider-models" ? focus : undefined
  const { sessionId, authStatus, defaultAuthStatus } = client.state()
  const review = focus?.kind === "review-paid-use"
  const scope = origin?.scope ?? (review || sessionId === undefined ? { kind: "defaults" } as const : { kind: "session", sessionId } as const)
  const snapshot = review || origin?.scope.kind === "defaults" ? defaultAuthStatus : authStatus
  const changed = (scope.kind === "session" && scope.sessionId !== sessionId)
    || (origin !== undefined && snapshot !== undefined && origin.profileId !== snapshot.auth.profile.id)
  return { origin, scope, changed, snapshot: changed ? undefined : snapshot }
}

/** The provider list as the Authentication sheet shows it: every model provider,
 *  its accounts, and per account the paid-use modes a person may turn on,
 *  cut from the runtime's auth view. The consent write echoes the exact
 *  snapshot, generation, and envelope set it was reviewed against, so a stale
 *  review cannot enable paid use the runtime has since re-evaluated. */

export interface ProviderViewState {
  readonly profile: { readonly id: string; readonly displayName: string }
  readonly pendingCount: number
  readonly providers: readonly ProviderViewProviderRow[]
}

interface ProviderViewProviderRow {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly source: RuntimeAuthView["providers"][number]["source"]
  readonly detail?: string
  /** The flywheel.toml entry that the card shows, healthy or misconfigured. */
  readonly server?: RuntimeAuthView["providers"][number]["server"]
  /** What keeps the provider from serving and the step that repairs it, such as installing its program. */
  readonly problem?: string
  /** What takes the provider away: Remove for a server whose entry can go, and Disconnect for a credential that the
   *  provider itself holds. Absent when neither applies, such as for a provider whose accounts disconnect one by one. */
  readonly withdrawal?: "Remove" | "Disconnect"
  /** What the provider's Disconnect does, for its confirmation. */
  readonly disconnectDetail: string
  readonly accounts: readonly ProviderViewAccount[]
}

interface ProviderViewAccount {
  readonly id: string
  /** The account's name, with its plan when the provider names one. */
  readonly label: string
  readonly status: string
  /** What keeps the account from serving and the step that repairs it. */
  readonly problem?: string
  /** The button that repairs the account's login, when it needs one. */
  readonly repair?: "Log in again" | "Reconnect"
  /** True when the person can give the account a label; an external login's accounts take none. */
  readonly renamable: boolean
  /** What the account's Disconnect does, for its confirmation. */
  readonly disconnectDetail: string
  readonly billingUrl?: string
  readonly modes: readonly ProviderViewMode[]
}

interface ProviderViewMode {
  readonly envelopeId: string
  readonly label: string
  readonly status: string
  readonly details: readonly string[]
  readonly decision: "unreviewed" | "accepted" | "declined"
  readonly checked: boolean
  readonly pending: boolean
}

export function buildProviderViewState(auth: RuntimeAuthView): ProviderViewState {
  const consent = auth.subscriptionSpendConsent
  const capabilities = consent.kind === "available" ? consent.accounts : []
  const providers = auth.providers
    .filter((provider) => provider.group === "model")
    .toSorted((left, right) => left.statusRank - right.statusRank || left.displayName.localeCompare(right.displayName))
    .map((provider): ProviderViewProviderRow => {
      const accounts = provider.accounts.map((account): ProviderViewAccount => {
        const accountCorrelationId = account.accountCorrelationId
        const capability = capabilities.find((candidate) => candidate.providerId === provider.providerId && candidate.accountCorrelationId === accountCorrelationId)
        const reading = accountReading(provider, account)
        const { repair } = reading
        const state = authStatusState(reading.status)
        return {
          id: accountCorrelationId,
          label: reading.title,
          status: state === "needs-attention" ? "Needs attention" : capability === undefined ? (state === "expired" ? "Expired" : "Connected") : includedQuotaStatus(capability.providerStatus),
          ...(account.attention === undefined ? {} : { problem: account.attention.message }),
          ...(repair === undefined ? {} : { repair }),
          renamable: provider.loginProgram === undefined,
          disconnectDetail: reading.disconnect,
          ...(capability?.billingUrl === undefined ? {} : { billingUrl: capability.billingUrl }),
          modes: capability?.modes.map((mode): ProviderViewMode => ({
            envelopeId: mode.envelopeId,
            label: mode.mode === "prepaid" ? "Prepaid" : "Automatic billing",
            ...paidUseEvidence(mode.evidence),
            decision: mode.decision,
            checked: mode.decision === "accepted",
            pending: paidModeAwaitsAnswer(mode),
          })) ?? [],
        }
      })
      const holdsCredential = accounts.length === 0 && (provider.source === "stored_key" || provider.source === "oauth" || provider.source === "invalid")
      const withdrawal = provider.server?.removable ? "Remove" as const : holdsCredential ? "Disconnect" as const : undefined
      const apiNote = serverApiNote(provider.server)
      return {
        id: provider.providerId,
        name: provider.displayName,
        status: [providerStatus(provider), ...(apiNote === undefined ? [] : [apiNote]), ...(provider.keyHint === undefined ? [] : [provider.keyHint])].join(" · "),
        source: provider.source,
        ...(provider.detail === undefined ? {} : { detail: provider.detail }),
        ...(provider.server === undefined ? {} : { server: provider.server }),
        ...(provider.attention === undefined ? {} : { problem: provider.attention.message }),
        ...(withdrawal === undefined ? {} : { withdrawal }),
        disconnectDetail: disconnectConsequence(provider),
        accounts,
      }
    })
  const pendingCount = providers.reduce((total, provider) => total + provider.accounts.reduce((accountTotal, account) => accountTotal + account.modes.filter((mode) => mode.pending).length, 0), 0)
  return { profile: auth.profile, pendingCount, providers }
}

/** Builds one paid-mode decision from the saved account view. Returns nothing for a hidden control. */
export function createProviderConsentMutation(snapshot: RuntimeAuthStatusSnapshotResult, providerId: string, accountCorrelationId: string, envelopeId: string, checked: boolean): SubscriptionSpendConsentMutation | undefined {
  const consent = snapshot.auth.subscriptionSpendConsent
  if (consent.kind !== "available") return undefined
  const visibleAccount = buildProviderViewState(snapshot.auth).providers.find((provider) => provider.id === providerId)?.accounts.find((account) => account.id === accountCorrelationId)
  if (visibleAccount === undefined) return undefined
  const mode = visibleAccount.modes.find((candidate) => candidate.envelopeId === envelopeId)
  if (mode === undefined) return undefined
  return {
    type: "subscription_spend_consent.save",
    profileId: consent.profileId,
    usageGeneration: consent.usageGeneration,
    authorityIncarnation: consent.authorityIncarnation,
    authorityRevision: consent.authorityRevision,
    clientSnapshotPosition: snapshot.snapshotPosition,
    envelopeIds: subscriptionSpendConsentEnvelopeIds(consent),
    reviewedEnvelopeIds: [envelopeId],
    acceptedEnvelopeIds: checked ? [envelopeId] : [],
  }
}

/** The web client's words for the shared auth status state (`authStatusState`). */
function providerStatus(provider: RuntimeAuthView["providers"][number]): string {
  switch (authStatusState(provider)) {
    case "needs-attention": return "Needs attention"
    case "invalid": return "Invalid credential"
    case "unconfigured": return "Not configured"
    case "misconfigured": return "Misconfigured"
    case "expired": return "Expired"
    case "keyless": return "No key needed"
    case "stored": case "connected": return "Connected"
  }
}

function includedQuotaStatus(status: "ok" | "warning" | "exhausted" | "unknown"): string {
  if (status === "ok") return "Included quota: Healthy"
  if (status === "warning") return "Included quota: Limited"
  if (status === "exhausted") return "Included quota: Exhausted"
  return "Included quota: Unknown"
}

