/** The availability owner's contract types: what one client binding may ask
 *  about the accounts it spends from, and the shapes those answers take. The
 *  semantics live with the implementation in `provider-availability.ts`. */

import type { CapacityHold } from "../../../../infra/providers/llm/errors/provider-error-copy.js";
import type { AccessProviderCandidate, AccessProviderId, ProviderSettingValues } from "../../../../infra/providers/llm/access/access-provider.js";
import type { AvailabilityAuthority } from "../../../../infra/providers/llm/access/availability-store.js";
import type { AccessProviderAccountIdentity } from "../../../../infra/providers/auth/provider-account.js";
import type { SubscriptionUsageMetric } from "../../../../infra/providers/llm/usage/subscription-usage.js";
import type { SubscriptionSpendAuthorization } from "../../../../infra/providers/auth/subscription/subscription-spend-consent.js";



/** One probe lease as the winning request holds it: the row (window) it was
 *  claimed on and the fence its conclusion must state. */
export interface QuotaProbe {
  readonly window: string;
  readonly fence: number;
}


/** One provider's terminal quota observation, as this owner projects it. The
 *  reset is the provider-reported one, or the bounded safe recheck moment
 *  when the provider reported none: a suppression always states when it
 *  ends. `hold` names which of these it is, and whether a provider-reported
 *  reset ends a usage limit or a rate limit. */
export interface QuotaExhaustion {
  readonly exhaustedAtMs: number;
  readonly resetsAtMs: number;
  readonly hold: CapacityHold;
}

/** Result of a terminal quota observation. The durable transition itself is
 * the one cross-process presentation claim for this exhaustion window. */
export interface QuotaExhaustionObservation {
  readonly exhaustion: QuotaExhaustion;
  readonly newlyExhausted: boolean;
  readonly reportedResetAtMs: number | undefined;
}

export interface RecheckPending {
  readonly kind: "recheck_pending";
  readonly untilMs: number;
  readonly revision: number;
}

/** What the account states a provider may do right now. `live` admits the
 *  request. `suppressed` skips the candidate until the exhaustion's bound.
 *  Once the bound passes, `probe_due` names the one moment a request may
 *  claim the fleet's recheck, and `recheck_pending` holds every other request
 *  back while a claimed probe is still concluding. */
export type QuotaStanding =
  | { readonly kind: "live" }
  | { readonly kind: "suppressed"; readonly exhaustion: QuotaExhaustion }
  | RecheckPending
  | { readonly kind: "probe_due" };


export type SubscriptionSpendAuthorizationResolver = (candidate: Extract<AccessProviderCandidate, { readonly kind: "subscription" }>) => SubscriptionSpendAuthorization | undefined;

/** Secret-free request-local view of a provider's allowance for one
 *  candidate, as the provider's own admission decided it. `refused` stops the
 *  candidate before any adapter is built with the provider's reason, and its
 *  `resetsAtMs` states when a spent limit that caused it resets, so a request
 *  that no other route serves can wait for it; a finite or pooled view is left
 *  for affordability to price against; `unknown` says the provider states
 *  nothing and the kernel does not gate on allowance. */
export type SubscriptionAllowanceAdmission =
  | { readonly freshness: "fresh" | "stale"; readonly allowance: "finite"; readonly metric?: "premium_interactions" | "ai_credits"; readonly remaining?: number }
  | { readonly freshness: "fresh" | "stale"; readonly allowance: "pooled"; readonly usedCredits: number }
  | { readonly allowance: "refused"; readonly detail: string; readonly resetsAtMs?: number }
  | { readonly allowance: "unknown" };
export type SubscriptionAllowanceResolver = (candidate: AccessProviderCandidate) => SubscriptionAllowanceAdmission;

/** What a provider's allowance admission reads: the request's candidates, the
 *  usage service that holds the provider's observations, and the provider's
 *  own numeric settings for the request's profile. */
interface ProviderAllowanceInput {
  readonly candidates: readonly AccessProviderCandidate[];
  readonly usage: Pick<import("../../../auth/provider-observations/subscription-usage-service.js").SubscriptionUsageService, "metric" | "checkAccounts">;
  readonly settings: ProviderSettingValues;
}
export type ProviderAllowanceFactory = (input: ProviderAllowanceInput) => Promise<SubscriptionAllowanceResolver>;

/** Whether the candidate's account holds an available banked reset in the
 *  usage reading already published in memory when the request was admitted. */
export type SubscriptionBankedResetResolver = (candidate: AccessProviderCandidate) => boolean;

/** When the candidate's account resets its provider's expiring usage window,
 *  as the usage reading already published in memory when the request was
 *  admitted states it. It answers only with a moment after admission;
 *  undefined means no known future reset. */
export type SubscriptionExpiringResetResolver = (candidate: AccessProviderCandidate) => number | undefined;

/** The paid-use consent that request admission reads: the envelopes that
 *  the person of one profile accepted, by account and spend mode. */
export interface SubscriptionSpendConsentEvidence {
  readonly profileId: string;
  readonly authorizations: ReadonlyMap<string, SubscriptionSpendAuthorization>;
}

/** One request's subscription evidence: the profile's paid-use consent and
 *  the allowance and reset readings of its providers. */
export interface SubscriptionAdmissionCapture {
  readonly consent: SubscriptionSpendConsentEvidence;
  readonly subscriptionAllowanceFor: SubscriptionAllowanceResolver;
  readonly bankedResetFor: SubscriptionBankedResetResolver;
  readonly expiringResetFor: SubscriptionExpiringResetResolver;
}

export interface RequestAdmission {
  readonly subscriptionSpendAuthorizationFor: SubscriptionSpendAuthorizationResolver;
  readonly subscriptionAllowanceFor?: SubscriptionAllowanceResolver;
  readonly bankedResetFor?: SubscriptionBankedResetResolver;
  readonly expiringResetFor?: SubscriptionExpiringResetResolver;
}

/** The availability owner as one client sees it: every read and every
 *  observation targets the accounts that client's credentials name. */
export interface ProviderAvailability {
  /** Reads no authority state. A binding is initialized from one exact snapshot,
   * and later reloads only after its shared revision wait observes change or its
   * lease deadline arrives. */
  refreshProjection(): void;
  /** Waits until the authority revision changes or this lease deadline passes,
   * then reloads only this binding's keys. Concurrent bindings share the owner
   * timer and revision cadence. Aborting detaches only this caller; the last
   * caller leaving cancels the shared wait. Owner disposal rejects all waits. */
  waitForChange(pending: RecheckPending, signal: AbortSignal): Promise<void>;
  /** Folds the rate-limit headers of any ChatGPT response, ok or error,
   *  into the account's per-window rows: a window under its limit or reported
   *  inactive is a live observation, a window at its limit suppresses the
   *  account, and a window the response does not describe states nothing.
   *  Best effort - the response the headers rode in on already carries the
   *  request's outcome. */
  observeChatGptRateHeaders(candidate: AccessProviderCandidate, headers: Headers): void;
  /** Folds a published Usage report of an account into its quota rows, so a
   *  suppression never outlives the provider's own reading: the stated reset
   *  only spares requests while nothing newer is known. Evidence no fresher
   *  than what a row already states says nothing, so a stale poll never
   *  reopens an account a newer response closed. This is how a reset that
   *  the provider grants or a person applies reopens the account: the Usage
   *  refresh that follows it reports the windows below their limits, and no
   *  reset-specific path exists (PI-MODEL-088).
   *
   *  ChatGPT meters two windows, each with its own row, which the rate headers
   *  also feed: a window under its limit is live, and a window at its limit
   *  suppresses the account until its reset. Every other provider has one
   *  row, and one row per spent model, which only a refused request closes,
   *  because its report can meter an allowance that does not gate requests.
   *  A window of one model, such as a weekly window of one Claude model,
   *  spends that model only: the account's spent-limit mark lifts when the
   *  report states at least one window of the whole account and each of them
   *  is below full, whatever the windows of one model state. A spent model's
   *  row, and a stop of the extra-usage guard, lift only when every window
   *  of the report is below full. A full or unreadable window that a row
   *  answers to leaves its mark, and no report touches a rate limit. A
   *  lifted row that is still spent refuses its next request, which closes
   *  it again (PI-MODEL-088).
   *  Best effort - the publication already happened. */
  observeUsage(candidate: AccessProviderCandidate, metrics: readonly SubscriptionUsageMetric[], observedAtMs: number): void;
  observeChatGptQuotaExhausted(candidate: AccessProviderCandidate, resetsAtSeconds: number | undefined): QuotaExhaustionObservation;
  /** Folds the headers of an Anthropic API rate-limit 429 into the account's
   *  rate limit (`rateLimit`), until the latest moment its
   *  `anthropic-ratelimit-*-reset` headers state every limit is full again.
   *  Headers without a future reset state nothing. Best effort. */
  observeAnthropicRateLimit(candidate: AccessProviderCandidate, headers: Headers): void;
  /** The account's standing on ChatGPT, folded over both usage windows: any
   *  suppressed window holds the account, then any claimed recheck holds it,
   *  then any window whose bound has passed admits one probe. */
  chatGptStanding(candidate: AccessProviderCandidate, model?: string): QuotaStanding;
  /** Records a terminal quota failure for a provider whose account state is
   * one row. The suppression holds until the provider-reported reset, or
   * until the bounded safe recheck moment when the provider reported none,
   * and it holds for every process the moment this commits. A landed
   * suppression concludes any probe lease standing on the row. The result
   * identifies the only caller that moved the account into suppression, so
   * presentation needs no second deduplication authority. Throws
   * `QuotaCoordinationError` unless the account's durable row states the
   * provider exhausted afterwards: the caller must not fall back on a
   * suppression only this process knows about. With `model`, the suppression
   * lands on that model's own row of the account, and the account's other
   * models keep serving. A row that becomes newly spent records one INFO. */
  markQuotaExhausted(candidate: AccessProviderCandidate, resetsAtMs?: number, model?: string): QuotaExhaustionObservation;
  /** Records that the Claude engine's extra-usage guard stopped the account, as `markQuotaExhausted` records a spent
   *  account, with the guard's own source: a full window of one model can cause the stop, so a usage report lifts it
   *  only when every window it states is below full (`observeUsage`). */
  markExtraUsageStop(candidate: AccessProviderCandidate, resetsAtMs?: number): QuotaExhaustionObservation;
  quotaExhaustion(candidate: AccessProviderCandidate): QuotaExhaustion | undefined;
  /** The account's standing, and with `model` also that model's own row on the account: either one that is spent
   *  holds the request back. A binding reads the row of a model only when `forCandidates` named it. */
  genericQuotaStanding(candidate: AccessProviderCandidate, model?: string): QuotaStanding;
  /** The rate limit that stands on this exact account and spend mode, or
   *  undefined when none does. Like an outage it only puts the route behind
   *  the others (PI-MODEL-111). It ends at its time and needs no recheck. */
  rateLimit(candidate: AccessProviderCandidate): QuotaExhaustion | undefined;
  /** Records a rate limit that ended a request's in-place retries: until
   *  `untilMs`, or without it for a short hold that grows while the trouble
   *  lasts. A standing rate limit stays as it is. Best effort, never throws. */
  markRateLimited(candidate: AccessProviderCandidate, untilMs?: number): void;
  /** Records that the account served a request. A rate limit whose time has
   *  passed is then over, so the next one starts with a short hold, and a
   *  standing one stays as it is. Best effort, never throws. */
  markServed(candidate: AccessProviderCandidate): void;
  /** The provider's service health standing: whether its last terminal
   *  outage - a failure that said the service could not answer, not that the
   *  account could not pay - still stands. Same algebra as quota, on its own
   *  row, so an outage never rewrites what the account's quota states, but an
   *  outage only orders routes (PI-MODEL-111). Read-only, like
   *  `genericQuotaStanding`. */
  serviceStanding(provider: AccessProviderId): QuotaStanding;
  /** Records a terminal outage: the provider could not answer a request that
   *  had already ended its in-request retries. Until the hold ends, every
   *  request in every process takes its other routes first, and one with no
   *  other route still asks the provider. After the hold, one request of the
   *  fleet rechecks the provider before its other routes
   *  (`claimServiceProbe`). A standing outage stays as it is. Best effort,
   *  never throws: an outage record that could not land must not block the
   *  fallback that unblocks the user's work, and the worst case is other
   *  processes rediscovering the outage themselves. */
  markUnreachable(provider: AccessProviderId): void;
  markReachable(provider: AccessProviderId): void;
  /** Claims the fleet's one outage recheck of a provider whose hold has
   *  passed. Same contract as `claimQuotaProbe`, on the service
   *  row; the winning request concludes it through `markQuotaLive`,
   *  `markUnreachable`, or `releaseQuotaProbe`. */
  claimServiceProbe(provider: AccessProviderId): QuotaProbe | undefined;
  /** Claims the fleet's one recheck of a provider whose suppression bound has
   *  passed. Returns the probe the winning request concludes, or undefined
   *  when another owner holds the lease. Authority failures throw
   *  `QuotaCoordinationError`; they are not lease-held pending state. */
  claimQuotaProbe(candidate: AccessProviderCandidate, model?: string): QuotaProbe | undefined;
  keepQuotaProbeAlive(candidate: AccessProviderCandidate, probe: QuotaProbe): () => void;
  /** Concludes a recheck whose request the provider served: the probe's row becomes live, and so does each
   *  account window and the provider's outage row whose hold has passed. Returns false, and leaves the row as it is,
   *  when the row was suppressed after the claim or another owner's claim superseded this one. */
  markQuotaLive(candidate: AccessProviderCandidate, probe: QuotaProbe): boolean;
  releaseQuotaProbe(candidate: AccessProviderCandidate, probe: QuotaProbe): void;
}

export interface ProviderAvailabilityOwner {
  /** Binds one effective auth profile and the exact candidates it can spend
   * from. Profile identity separates account rows while provider outages stay
   * process-global. `modelsOf` names, for each candidate, the canonical models
   * whose own rows on that account the binding reads with it, in the same
   * snapshot: only the pairs that a request or a listing can serve. */
  forCandidates(profileId: string, candidates: readonly AccessProviderCandidate[], modelsOf?: (candidate: AccessProviderCandidate) => readonly string[]): ProviderAvailability;
  /** States that `account` now spends from another credential, such as a new Claude setup token under the same account
   *  id. What the account's rows held back, in every spend mode, is live again for every process: its spent limits, its
   *  spent models, and its rate limit all described the credential that it no longer holds. A new credential that is
   *  spent too refuses its next request, which closes its row again. An outage of the provider stays. Best effort,
   *  never throws, and a renewal that lifts a row records one INFO. */
  renewAccount(profileId: string, account: Extract<AccessProviderAccountIdentity, { readonly kind: "subscription" }>): void;
  /** Calls `listener` after each move of the durable authority's revision, which any process's commit makes, until
   *  the returned stop runs. It reads the revision once now, so a commit after this call is a move, and then shares the
   *  owner's revision polling with `waitForChange`. A memory-only owner never calls it. An authority failure ends the
   *  subscription with one record; disposal ends it quietly. */
  subscribeRevision(listener: () => void): () => void;
  /** Stops wait admission, cancels and joins polling, then closes the authority.
   * Repeated calls await the same disposal. */
  dispose(): Promise<void>;
}

export interface ProviderAvailabilityDeps {
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Durable availability authority. Optional so memory-only folds and their
   *  tests need no file. */
  readonly authority?: AvailabilityAuthority;
}
