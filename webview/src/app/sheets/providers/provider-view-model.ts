import { createMemo } from "solid-js"
import { hold, IDLE, readingOf, shownOf, type Held } from "../../../../../src/protocol/runtime/reading.js"
import type { RuntimeAuthStatusScope, RuntimeAuthStatusSnapshotResult, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ClientContextValue } from "../../client-context.js"
import { authProviderSections, compareAuthProviders } from "../../../../../src/protocol/client/providers/provider-summary.js"
import { authStatusReading } from "../../../../../src/protocol/client/auth/auth-status-state.js"
import { serverApiNote } from "../../../../../src/protocol/client/auth/server-copy.js"
import { accountReading, disconnectConsequence, PAID_USE_MODE_LABELS, paidUseEvidence } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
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

/** The auth snapshot that a provider sheet manages: the shown chat's, or the defaults'. A sheet that Models opened keeps
 *  the kind of scope that was chosen there and follows it when its chat or profile changes. An account that the opener
 *  named belongs to the opener's profile, so `account` is undefined for every other profile. */
export function createProviderSheetSource(client: ClientContextValue) {
  const origin = () => { const focus = client.sheetFocus(); return focus?.kind === "provider-models" ? focus : undefined }
  const scope = (): RuntimeAuthStatusScope => {
    const { sessionId } = client.state()
    const defaults = sessionId === undefined || client.sheetFocus()?.kind === "review-paid-use" || origin()?.scope.kind === "defaults"
    return defaults ? { kind: "defaults" } : { kind: "session", sessionId }
  }
  /** Names the scope, for a reading that depends on this one. */
  const name = createMemo(() => { const wanted = scope(); return wanted.kind === "session" ? `session:${wanted.sessionId}` : "defaults" })
  const held = createMemo<Held<RuntimeAuthStatusSnapshotResult>>((previous) => {
    const { authStatus, defaultAuthStatus } = client.state()
    return hold(previous, name(), scope().kind === "session" ? readingOf(authStatus) : defaultAuthStatus)
  }, IDLE)
  const account = () => { const opener = origin(); return opener?.profileId === shownOf(held())?.auth.profile.id ? opener?.target : undefined }
  return { origin, scope, name, held, account }
}

/** The provider list as the Authentication sheet shows it: every model provider,
 *  its accounts, and per account the paid-use modes a person may turn on,
 *  cut from the runtime's auth view. The consent write echoes the exact
 *  snapshot, generation, and envelope set it was reviewed against, so a stale
 *  review cannot enable paid use the runtime has since re-evaluated. */

export interface ProviderViewState {
  readonly profile: RuntimeAuthView["profile"]
  readonly pendingCount: number
  /** The connected providers under their headings. A section that holds none is absent. */
  readonly sections: readonly { readonly label: string; readonly providers: readonly ProviderViewProviderRow[] }[]
  readonly add: RuntimeAuthView["providers"]
}

interface ProviderViewProviderRow {
  readonly id: string
  readonly name: string
  readonly group: RuntimeAuthView["providers"][number]["group"]
  readonly keyAction?: "Connect" | "Replace key"
  readonly tone: ReturnType<typeof authStatusReading>["tone"]
  readonly status: string
  /** What tells the provider's own key or server apart: the server's API, then what names the key. */
  readonly note?: string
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
  readonly login: RuntimeAuthView["providers"][number]["accounts"][number]
  readonly tone: ReturnType<typeof authStatusReading>["tone"]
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

export function buildProviderViewState(auth: RuntimeAuthView, order?: Map<string, number>): ProviderViewState {
  const consent = auth.subscriptionSpendConsent
  const capabilities = consent.kind === "available" ? consent.accounts : []
  const sorted = auth.providers
    .toSorted(compareAuthProviders)
    .map(provider => ({ ...provider, id: provider.providerId }))
  const { sections: connected, add } = authProviderSections(sorted, auth.subscriptionSpendConsent, order)
  const sections = connected.map(({ label, providers }) => ({ label, providers: providers.map((provider): ProviderViewProviderRow => {
    const accounts = provider.accounts.map((account): ProviderViewAccount => {
      const accountCorrelationId = account.accountCorrelationId
      const capability = capabilities.find((candidate) => candidate.providerId === provider.providerId && candidate.accountCorrelationId === accountCorrelationId)
      const reading = accountReading(provider, account)
      const { repair } = reading
      const state = authStatusReading(reading.status, capability?.providerStatus)
      return {
        id: accountCorrelationId,
        label: reading.title,
        login: account,
        status: state.text,
        tone: state.tone,
        ...(account.attention === undefined ? {} : { problem: account.attention.message }),
        ...(repair === undefined ? {} : { repair }),
        renamable: provider.loginProgram === undefined,
        disconnectDetail: reading.disconnect,
        ...(capability?.billingUrl === undefined ? {} : { billingUrl: capability.billingUrl }),
        modes: capability?.modes.map((mode): ProviderViewMode => ({
          envelopeId: mode.envelopeId,
          label: PAID_USE_MODE_LABELS[mode.mode],
          ...paidUseEvidence(mode.evidence),
          decision: mode.decision,
          checked: mode.decision === "accepted",
          pending: paidModeAwaitsAnswer(mode),
        })) ?? [],
      }
    })
    const holdsCredential = accounts.length === 0 && (provider.source === "stored_key" || provider.source === "oauth" || provider.source === "invalid")
    const withdrawal = provider.server?.removable ? "Remove" as const : holdsCredential ? "Disconnect" as const : undefined
    const state = authStatusReading(provider)
    const note = [serverApiNote(provider.server), provider.keyHint].filter((part) => part !== undefined).join(" · ")
    return {
      id: provider.providerId,
      name: provider.displayName,
      group: provider.group,
      ...(provider.kind === "subscription" || provider.loginMethod !== "api-key" || provider.source === "misconfigured" ? {} : { keyAction: provider.source === "unconfigured" ? "Connect" : "Replace key" }),
      tone: state.tone,
      status: state.text,
      ...(note === "" ? {} : { note }),
      source: provider.source,
      ...(provider.detail === undefined ? {} : { detail: provider.detail }),
      ...(provider.server === undefined ? {} : { server: provider.server }),
      ...(provider.attention === undefined ? {} : { problem: provider.attention.message }),
      ...(withdrawal === undefined ? {} : { withdrawal }),
      disconnectDetail: disconnectConsequence(provider),
      accounts,
    }
  }) }))
  const pendingCount = sections.flatMap(({ providers }) => providers).flatMap(({ accounts }) => accounts).flatMap(({ modes }) => modes).filter((mode) => mode.pending).length
  return { profile: auth.profile, pendingCount, sections, add }
}

/** Builds one paid-mode decision from the saved account view. Returns nothing for a hidden control. */
export function createProviderConsentMutation(snapshot: RuntimeAuthStatusSnapshotResult, providerId: string, accountCorrelationId: string, envelopeId: string, checked: boolean): SubscriptionSpendConsentMutation | undefined {
  const consent = snapshot.auth.subscriptionSpendConsent
  if (consent.kind !== "available") return undefined
  const visibleAccount = buildProviderViewState(snapshot.auth).sections.flatMap(({ providers }) => providers).find((provider) => provider.id === providerId)?.accounts.find((account) => account.id === accountCorrelationId)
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
