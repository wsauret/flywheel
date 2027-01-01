/**
 * Access-provider chain for a model client. Every client the factory builds
 * is a chain client; a single-candidate family degenerates to a chain of one.
 *
 * Selection walks authorized candidates in canonical spend-class order.
 * A candidate is skipped or left behind only when it cannot serve the request
 * for its own reasons: spent quota, throttling, saturation, or an outage
 * (`FailoverFailure`). Trouble that another request met, a rate limit of the
 * account or an outage of the provider, never skips a candidate: it only puts
 * the candidate behind the others, so a request with no other route is still
 * sent at once (PI-MODEL-111). A failure the request or the account caused would
 * repeat on every candidate, so it never reaches the walk; the attempt that
 * met it settles the request under that failure's own name.
 *
 * One client serves many requests, and availability is account state that
 * other sessions and workers spend too, so provider selection is
 * request-local: nothing is read, polled, built, or rejected when the client
 * is created. Every request resolves from the head of the chain against the
 * availability owner immediately before its own I/O, and the provider that
 * wins prepares the request it serves. A spent provider serves no further
 * request until its suppression's bound passes; after that, recovery is one
 * probe per fleet: the request that claims the row's lease serves as the
 * recheck, its successful settlement commits the provider live for every
 * process, and every other request keeps holding back until then. An outage
 * is rechecked the same way, by a request that has other routes: the others
 * keep taking their other routes first until then.
 *
 * A candidate is judged only on account state this process could actually
 * read. When the availability owner cannot coordinate - an authority it
 * cannot read, or a meter lease it cannot claim - the request rejects with
 * `QuotaCoordinationError` before any adapter is built, so no provider is
 * sent a request the other processes are not metering.
 *
 * A candidate that throttles, saturates, or loses the connection is retried
 * in place with bounded backoff before the walk leaves it: a dropped socket
 * is seconds of waiting, not a lost turn. The walk reports each retry to the
 * request so the session can show the reconnect, and advances only when the
 * candidate's retries are spent, or when the provider states a wait that is
 * too long to wait out in place. A request that meets an outage itself asks
 * no other account of that provider.
 *
 * Provider selection and failover are silent, with one exception. They are
 * implementation details of the request, while audit records retain the
 * provider used by each attempt. But who pays is the person's concern, so the
 * walk reports the route that served and the routes it passed (`onServed`),
 * and the chat says when a paid key takes over a model from a subscription
 * (PI-MODEL-114).
 * The diagnostics record a routing decision when it changes, not per
 * request: the first request that skips a candidate or fails over records
 * the candidate it chose and why each earlier one was passed, the first that
 * no candidate can serve records why each was refused, and the first that
 * its first candidate serves again records that the route is restored.
 *
 * Classification also decides durable availability evidence: a spent
 * candidate whose last failure the provider itself stated marks the
 * account for a rate limit and the provider for an outage, a spent quota
 * marks the account, and nothing else writes. A
 * lost connection never marks. Local failures, aborts, and coordination
 * failures stop the request.
 */

import { abortableSleep, awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import { accessProviderCandidateKey, candidateProviderId, type AccessProviderCandidate, type AccessProviderCandidateAttribution, type AccessProviderId, type LoginWaitAnswer } from "../../../../infra/providers/llm/access/access-provider.js";
import type { ModelFamily } from "../../../../infra/providers/llm/models/model-family.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { extractProviderErrorDetail, type CapacityReset } from "../../../../infra/providers/llm/errors/provider-error-copy.js";
import { providerOptionsUnservableReason, type ProviderRequestOptions } from "../../../../infra/providers/llm/access/provider-options.js";
import { ModelAccessRefusedError, QuotaExhaustedError, SUBSCRIPTION_PAID_REVIEW_DETAIL } from "../errors.js";
import type { ModelRefusal } from "../../../../infra/providers/auth/provider-models/provider-model-catalog-store.js";
import type { AuthStoreCondition } from "../../../../infra/providers/auth/store/auth-store.js";
import { isFailoverFailure, isProviderAttributedFailure, normalizeProviderAttemptFailure, RETRY_AFTER_MAX_MS, type FailoverFailure, type ProviderFailure } from "../stream/provider-failure.js";
import { exhaustedChainError, passedRoute, resetOf, type SkippedCandidate, type UnavailableState } from "./exhausted-chain.js";
import type { ProviderAvailability, QuotaProbe, RecheckPending, RequestAdmission, SubscriptionAllowanceResolver, SubscriptionSpendAuthorizationResolver } from "./provider-availability-types.js";
import type {
  ModelClient,
  ModelRequestKind,
  AdmittedModelRequestPreparation,
  AdmittedModelRequestRun,
  PreparedCandidate,
  RequestKind,
  ServingCandidate,
  RepetitionGuard,
  StagedProviderClient,
} from "../types.js";
import type { ProviderAffordabilityCapability } from "./provider-affordability.js";
import type { PassedCandidate, RoutingDecisions } from "./routing-decisions.js";
import { accessProviderAccountKey } from "../../../../infra/providers/auth/provider-account.js";


export interface ProviderChainDeps<Kind extends RequestKind = ModelRequestKind> {
  /** Normalized model name, as the adapters receive it. */
  readonly model: string;
  readonly family: ModelFamily;
  readonly speed?: "fast" | undefined;
  /** Immutable candidate order captured by the request admission owner. */
  readonly candidateAttributions: readonly AccessProviderCandidateAttribution[] | (() => readonly AccessProviderCandidateAttribution[]);
  /** The account key (`accessProviderAccountKey`) that each request tries first among its provider's accounts in one
   *  spend mode, read when the request captures its candidates: the login of the chat tree's live shared host
   *  (`SharedTree.login`). In included use a sooner expiring-window reset still goes first, so the login only breaks
   *  ties. Within that order the walk's eligibility and failover decide when the request leaves the login. */
  readonly preferredAccount?: () => string | undefined;
  /** The providers whose accounts never rotate (`AccessProviderDefinition.accountRotation`, PI-MODEL-094). The request
   *  captured one account of each, so a login of that account that stays refused hands the request to the next
   *  candidate, which is another provider. A refused login of any other provider ends the request. */
  readonly singleAccountProviders?: ReadonlySet<AccessProviderId>;
  readonly build: (attribution: AccessProviderCandidateAttribution) => Promise<StagedProviderClient<Kind>>;
  readonly affordability?: Pick<ReadonlyMap<AccessProviderId, ProviderAffordabilityCapability<Kind["prepared"]>>, "get">;
  readonly requestAdmission?: RequestAdmission;
  readonly shortName?: (provider: AccessProviderId) => string;
  /** The subscription account of a candidate as a person reads it, for `AdmittedModelRequestRun.onServed`. */
  readonly accountLabel?: (candidate: AccessProviderCandidate) => string | undefined;
  /** The availability owner bound to the accounts this client's credentials
   *  name. Selection and every observation this chain makes target those
   *  accounts, so a second client on other credentials shares none of it. */
  readonly availability: ProviderAvailability;
  /** Profile-local Copilot ceiling. Provider observations own allowance classification and use. */
  /** Current provider-native Copilot allowance captured for each exact account. */
  readonly subscriptionAllowanceFor?: SubscriptionAllowanceResolver;
  /** Exact, immutable accepted-envelope lookup captured before this chain was admitted. */
  readonly subscriptionSpendAuthorizationFor?: SubscriptionSpendAuthorizationResolver;
  readonly credentialLineage?: (candidate: AccessProviderCandidate) => string | undefined;
  /** Secret-free storage conditions captured with this request's credentials. */
  readonly conditions?: readonly AuthStoreCondition[];
  /** Publishes a strict mutation refusal only after its provider attempt settles. */
  readonly observeAuthConditions?: (conditions: readonly AuthStoreCondition[]) => void;
  /** Records that a candidate's account refused the model or its extended window. It returns at once and never
   *  fails: the walk moves to the next candidate without waiting for the record. */
  readonly recordModelRefusal?: (attribution: AccessProviderCandidateAttribution, refusal: ModelRefusal) => void;
  /** Interactive compositions wait for this exact account's login. Headless callers omit it. */
  readonly awaitLogin?: (candidate: AccessProviderCandidate, signal: AbortSignal) => Promise<LoginWaitAnswer>;
  /** The request settles now: it neither waits for a recheck that another request holds nor retries a candidate in
   *  place. One failed attempt corroborates no outage, so such a request marks a spent quota but never the provider. */
  readonly settlesAtOnce?: true;
  /** The wait between in-place retries. Injectable so a suite asserts the
   *  schedule without living through it. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The routing decisions of every request the admitted client makes, held
   *  with the client so a decision records when it changes, not per request. */
  readonly routing: RoutingDecisions;
}

/** In-place retries one candidate gets before the walk gives up on it. Four
 *  attempts in a row is the corroboration one request can offer: a dropped
 *  socket costs seconds, and only a failure that outlasts every retry, or
 *  that states a wait too long for one, can leave a mark that reorders the
 *  routes of other sessions. */
const CANDIDATE_RETRY_LIMIT = 3;
const RETRY_BACKOFF_BASE_MS = 1_000;
const RETRY_BACKOFF_MAX_MS = 30_000;
/** Fresh samples one model response gets after its reasoning repeated itself. The attempt after the last resample
 *  runs without reasoning and without detection, so a response is never stopped more than this many times and a
 *  model that keeps looping cannot loop without bound on the attempt that is accepted. */
const REPETITION_RESAMPLE_LIMIT = 2;
/** How long one request, in all, holds back its paid candidates for the pending quota recheck of an included account.
 *  A short recheck then saves the paid request, and a long one costs only this delay. The lease of the recheck is no
 *  bound: it outlasts the first-output timeout. */
const INCLUDED_RECHECK_WAIT_MS = 5_000;

function repetitionGuard(resamples: number): RepetitionGuard {
  return resamples < REPETITION_RESAMPLE_LIMIT ? "detect" : "reasoning_off";
}

/** The wait that the provider declared with a rate limit or an outage. */
function declaredWaitMs(failure: FailoverFailure): number | undefined {
  return "retryAfterMs" in failure && failure._tag !== "QuotaExhaustedFailure" ? failure.retryAfterMs : undefined;
}

/** Whether the provider declared a wait that is too long to wait out in place. */
function outlastsRetries(failure: FailoverFailure): boolean {
  return (declaredWaitMs(failure) ?? 0) > RETRY_AFTER_MAX_MS;
}

/** The declared wait as this request's own reset, which no shared gate repeats. */
function declaredReset(failure: FailoverFailure): Pick<UnavailableState, "reset" | "ownReset"> | undefined {
  const waitMs = declaredWaitMs(failure);
  return waitMs === undefined ? undefined : { reset: { atMs: Date.now() + waitMs, hold: { kind: failure._tag === "RateLimitFailure" ? "rate_limit" : "recheck" } }, ownReset: true };
}

/** How long retry number `retry` waits: the provider's own backoff when it
 *  declared one, else exponential from one second with jitter so concurrent
 *  sessions do not retry in lockstep. */
function retryDelayMs(retry: number, failure: FailoverFailure): number {
  const declaredMs = declaredWaitMs(failure);
  if (declaredMs !== undefined) return declaredMs;
  const base = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (retry - 1), RETRY_BACKOFF_MAX_MS);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

/** What the availability owner states about one provider's ability to pay for
 *  the next request. `detail` states the cap or reset in user-facing words
 *  and never carries a credential; `reset` is the machine-readable moment the
 *  candidate can serve again and what held it when the walk passed it, so the
 *  terminal error can name the earliest recovery across the whole chain. `probe`
 *  marks the request as the fleet's one recheck of a provider whose
 *  suppression bound passed: the request must conclude it. */
type QuotaState =
  | { readonly available: true; readonly probe?: QuotaProbe; readonly probeDue?: true }
  | UnavailableState
  | { readonly available: false; readonly kind: "pending"; readonly pending: RecheckPending };

const UNMETERED: QuotaState = { available: true };

/** The passed candidates of a routing record. With `kindsOnly`, each reason is the kind of the failure without the
 *  provider's own words. */
function passedCandidates(skipped: readonly SkippedCandidate[], kindsOnly: boolean): PassedCandidate[] {
  return skipped.map(({ candidate, state: { reason, detail } }) => ({
    provider: candidateProviderId(candidate),
    reason: !kindsOnly ? detail : typeof reason === "string" ? reason : reason._tag,
  }));
}

type Selection<Kind extends RequestKind> = {
  readonly candidate: AccessProviderCandidate;
  readonly attribution: AccessProviderCandidateAttribution;
  readonly servingAttempt: Kind["attempt"];
  /** The fleet rechecks this request must conclude - the quota row's, the
   *  service row's, or both when both bounds passed at once. Each concludes
   *  the same way: live on admission, re-suppressed on the matching terminal
   *  failure, released on anything that said nothing about it. */
  readonly probes: readonly QuotaProbe[];
} & (
  /** `passed` holds the candidates that the walk passed when it chose this one, at `chosenAtMs`. */
  | { readonly connected: true; readonly client: Kind["client"]; readonly prepared: Kind["prepared"]; readonly passed: readonly SkippedCandidate[]; readonly chosenAtMs: number }
  | { readonly connected: false }
);


/** Whether a walk backs a real request, the preparation of one that nothing sends yet, or a planning read. Only a
 *  serving walk may take a probe lease or record its routing choice, because only a request can conclude a lease and
 *  only a request is routed. A preparing walk otherwise selects, builds, checks, and connects as a serving walk does,
 *  and waits on a pending recheck as it does. */
type WalkMode = "serves" | "prepares" | "plans";

/** A candidate that this request passes because another request holds the recheck of its spent quota. */
function recheckedElsewhere({ attribution, recheck }: { readonly attribution: AccessProviderCandidateAttribution; readonly recheck: RecheckPending }): SkippedCandidate {
  return { candidate: attribution.candidate, state: { available: false, kind: "terminal", reason: "unavailable", detail: "another request is checking whether it can serve again.", reset: { atMs: recheck.untilMs, hold: { kind: "recheck" } }, ownReset: true } };
}

/** What live state says about one candidate serving a request now. `ready`
 *  can serve; its due flags name the fleet rechecks that a serving request
 *  must claim before it sends. `troubled` can be asked, but a request asks
 *  every other route first, because another request found the account rate
 *  limited or the provider down. `pending` waits on a quota recheck another
 *  request holds. `refused` cannot serve, with the reason. */
export type CandidateReadiness =
  | { readonly kind: "ready"; readonly quotaProbeDue: boolean; readonly serviceProbeDue: boolean }
  | { readonly kind: "troubled"; readonly quotaProbeDue: boolean; readonly state: UnavailableState }
  | { readonly kind: "pending"; readonly pending: RecheckPending }
  | { readonly kind: "refused"; readonly state: UnavailableState };

/** The live state that decides candidate readiness. */
export interface CandidateReadinessInputs {
  readonly availability: ProviderAvailability;
  /** The canonical model of the request, whose own spent row on an account holds that account back for it. */
  readonly model?: string;
  readonly family: ModelFamily;
  readonly providerOptions?: ProviderRequestOptions;
  /** Read at each call, so a condition recorded during a walk applies to the candidates after it. */
  readonly conditions: readonly AuthStoreCondition[];
  readonly credentialLineage?: (candidate: AccessProviderCandidate) => string | undefined;
  readonly subscriptionSpendAuthorizationFor?: SubscriptionSpendAuthorizationResolver;
  readonly subscriptionAllowanceFor?: SubscriptionAllowanceResolver;
}

/** Decides from state alone whether `candidate` can serve now: storage
 *  conditions, request options, the spend mode's admission, the account's
 *  quota rows, the provider's outage row, and the account's rate limit, in
 *  that order. It claims no probe and builds no adapter, so the request walk
 *  and a read-only view such as the model picker reach the same answer. The
 *  caller refreshes `availability` first. */
export function candidateReadiness(candidate: AccessProviderCandidate, inputs: CandidateReadinessInputs): CandidateReadiness {
  const provider = candidateProviderId(candidate);
  const refused = (reason: UnavailableState["reason"], detail: string, reset?: CapacityReset): CandidateReadiness =>
    ({ kind: "refused", state: { available: false, kind: "terminal", reason, detail, reset } });
  const conditioned = inputs.conditions.some((condition) =>
    condition.scope === "provider"
      ? condition.providerId === provider
      : inputs.credentialLineage?.(candidate) !== undefined);
  if (conditioned) return refused("ineligible", "authentication storage needs attention.");
  const unservable = providerOptionsUnservableReason(provider, inputs.family, inputs.providerOptions);
  if (unservable !== undefined) return refused("ineligible", unservable);
  const admission = spendModeState(candidate, inputs.subscriptionSpendAuthorizationFor, inputs.subscriptionAllowanceFor);
  const quota = admission.available ? standingQuotaState(candidate, inputs.availability, "plans", inputs.model) : admission;
  if (!quota.available) return quota.kind === "pending" ? { kind: "pending", pending: quota.pending } : { kind: "refused", state: quota };
  const quotaProbeDue = quota.probeDue === true;
  const troubled = (detail: string, reset: CapacityReset): CandidateReadiness =>
    ({ kind: "troubled", quotaProbeDue, state: { available: false, kind: "terminal", reason: "unavailable", detail, reset } });
  const service = inputs.availability.serviceStanding(provider);
  if (service.kind === "suppressed") return troubled(`unreachable until a recheck at ${new Date(service.exhaustion.resetsAtMs).toISOString()}.`, resetOf(service.exhaustion));
  if (service.kind === "recheck_pending") return troubled("unreachable; another request is rechecking it.", { atMs: service.untilMs, hold: { kind: "recheck" } });
  const rateLimit = inputs.availability.rateLimit(candidate);
  if (rateLimit !== undefined) return troubled(`rate limited until ${new Date(rateLimit.resetsAtMs).toISOString()}.`, resetOf(rateLimit));
  return { kind: "ready", quotaProbeDue, serviceProbeDue: service.kind === "probe_due" };
}


/** Owns request-local selection and publishes availability only after execution settles. */
export function createFailoverClient<Kind extends RequestKind = ModelRequestKind>(deps: ProviderChainDeps<Kind>): ModelClient<Kind> {
  const availability = deps.availability;
  const shortName = deps.shortName ?? ((provider: AccessProviderId) => provider);
  const sleep = deps.sleep ?? abortableSleep;
  const captureAttributions = (): readonly AccessProviderCandidateAttribution[] => {
    const captured = typeof deps.candidateAttributions === "function" ? deps.candidateAttributions() : deps.candidateAttributions;
    const preferred = deps.preferredAccount?.();
    const resetFor = deps.requestAdmission?.expiringResetFor;
    // Runs of one provider's accounts in one spend mode keep their order, so
    // class and rank still decide first (PI-MODEL-058). Inside a run, included
    // use spends the account whose quota expires soonest first, and the tree's
    // login, which pins an account and never a spend mode, breaks ties.
    const runs: AccessProviderCandidateAttribution[][] = [];
    for (const attribution of captured) {
      const run = runs.at(-1);
      const head = run?.[0]?.candidate;
      if (run !== undefined && head?.spendMode === attribution.candidate.spendMode && head.providerId === attribution.candidate.providerId) run.push(attribution);
      else runs.push([attribution]);
    }
    const reset = (attribution: AccessProviderCandidateAttribution) => (attribution.candidate.spendMode === "included" ? resetFor?.(attribution.candidate) : undefined) ?? Number.MAX_SAFE_INTEGER;
    const sticky = (attribution: AccessProviderCandidateAttribution) => accessProviderAccountKey(attribution.candidate) === preferred ? 0 : 1;
    return Object.freeze(runs.flatMap((run) => run.toSorted((left, right) => reset(left) - reset(right) || sticky(left) - sticky(right))));
  };



  /** Concludes won probes when the provider admits the request. */
  function admit(serving: Selection<Kind>): void {
    for (const probe of serving.probes) {
      if (!availability.markQuotaLive(serving.candidate, probe)) availability.releaseQuotaProbe(serving.candidate, probe);
    }
  }

  /** Hands back probes this request could not conclude: the failure said
   *  nothing about their rows, or the request was abandoned before its first
   *  event, so the next request rechecks at once. A probe a suppression's
   *  commit already concluded releases as a harmless no-op. */
  function releaseProbes(serving: Selection<Kind>): void {
    for (const probe of serving.probes) availability.releaseQuotaProbe(serving.candidate, probe);
  }

  function keepProbesAlive(serving: Selection<Kind>): () => void {
    const stops = serving.probes.map((probe) => availability.keepQuotaProbeAlive(serving.candidate, probe));
    return () => { for (const stop of stops) stop() };
  }

  /** Pending candidates remain unresolved while ready candidates serve, but a
   * paid candidate first waits a bounded time for a pending included one. Each
   * exact candidate is attempted once; planning never claims a probe. */
  function requestWalk(candidateAttributions: readonly AccessProviderCandidateAttribution[], mode: WalkMode, providerOptions?: ProviderRequestOptions, signal?: AbortSignal, prepare?: AdmittedModelRequestPreparation<Kind>["prepare"], omitsProviderWords = (): boolean => false) {
    const spent: SkippedCandidate[] = [];
    const attempted = new Set<string>();
    /** When this request stops holding back its paid candidates, set by the first such wait. */
    let paidHeldUntilMs: number | undefined;
    /** The outage of each provider that this request met itself. It covers the provider's other accounts too. */
    const down = new Map<AccessProviderId, UnavailableState>();
    const waitSignal = signal ?? new AbortController().signal;
    const conditions = [...deps.conditions ?? []];
    const routeKey = (attribution: AccessProviderCandidateAttribution): string =>
      `${accessProviderCandidateKey(attribution.candidate)}\0${attribution.wireModelId}`;
    const recordSpent = (entry: SkippedCandidate): void => {
      const index = spent.findIndex((current) =>
        accessProviderCandidateKey(current.candidate) === accessProviderCandidateKey(entry.candidate)
        && current.wireModelId === entry.wireModelId
      );
      if (index < 0) spent.push(entry);
      else spent[index] = entry;
    };

    async function affordable(attribution: AccessProviderCandidateAttribution, prepared: Kind["prepared"]): Promise<boolean> {
      const provider = candidateProviderId(attribution.candidate);
      const capability = deps.affordability?.get(provider);
      if (capability === undefined) return true;
      if (deps.requestAdmission === undefined) throw new Error(`Provider ${provider} affordability has no request admission capture`);
      const decision = await capability.evaluate({
        attribution, admission: deps.requestAdmission, request: prepared,
        ...(signal === undefined ? {} : { signal }),
      });
      if (decision.kind === "eligible") return true;
      recordSpent({ candidate: attribution.candidate, state: { available: false, kind: "terminal", reason: "ineligible", detail: decision.detail, reset: undefined } });
      return false;
    }

    function select(attribution: AccessProviderCandidateAttribution, servingAttempt: Kind["attempt"], client: Kind["client"], prepared: Kind["prepared"], probes: readonly QuotaProbe[], passed: readonly SkippedCandidate[]): Selection<Kind> {
      attempted.add(routeKey(attribution));
      return { connected: true, candidate: attribution.candidate, attribution, client, servingAttempt, prepared, probes, passed, chosenAtMs: Date.now() };
    }

    function coalescedPending(entries: readonly RecheckPending[]): RecheckPending {
      return {
        kind: "recheck_pending",
        revision: Math.max(...entries.map((entry) => entry.revision)),
        untilMs: Math.min(...entries.map((entry) => entry.untilMs)),
      };
    }

    const readinessInputs: CandidateReadinessInputs = {
      availability,
      model: deps.model,
      family: deps.family,
      conditions,
      ...(providerOptions === undefined ? {} : { providerOptions }),
      ...(deps.credentialLineage === undefined ? {} : { credentialLineage: deps.credentialLineage }),
      ...(deps.subscriptionSpendAuthorizationFor === undefined ? {} : { subscriptionSpendAuthorizationFor: deps.subscriptionSpendAuthorizationFor }),
      ...(deps.subscriptionAllowanceFor === undefined ? {} : { subscriptionAllowanceFor: deps.subscriptionAllowanceFor }),
    };

    function recordAuthConditions(next: readonly AuthStoreCondition[]): void {
      conditions.push(...next);
      deps.observeAuthConditions?.(next);
    }

    async function selectNext(): Promise<Selection<Kind>> {
      routes: for (;;) {
        if (mode !== "plans") waitSignal.throwIfAborted();
        availability.refreshProjection();
        const pending: { readonly attribution: AccessProviderCandidateAttribution; readonly recheck: RecheckPending }[] = [];
        // A troubled candidate goes to the end of the scan once, so it is asked only when no other route serves, and
        // the troubled ones keep the fixed order among themselves.
        const scan = [...candidateAttributions];
        const deferred = new Map<AccessProviderCandidateAttribution, SkippedCandidate>();
        for (const attribution of scan) {
          const candidate = attribution.candidate;
          const key = accessProviderCandidateKey(candidate);
          if (attempted.has(routeKey(attribution)) || spent.some((entry) =>
            accessProviderCandidateKey(entry.candidate) === key
            && (entry.wireModelId === undefined || entry.wireModelId === attribution.wireModelId)
          )) continue;
          const provider = candidateProviderId(candidate);
          const readiness = candidateReadiness(candidate, readinessInputs);
          if (readiness.kind === "refused") {
            recordSpent({ candidate, state: readiness.state });
            continue;
          }
          const outage = down.get(provider);
          if (outage !== undefined) {
            recordSpent({ candidate, state: outage });
            continue;
          }
          if (readiness.kind === "pending") {
            pending.push({ attribution, recheck: readiness.pending });
            continue;
          }
          const last = deferred.has(attribution);
          const defer = (state: UnavailableState): void => {
            deferred.set(attribution, { candidate, state });
            scan.push(attribution);
          };
          if (readiness.kind === "troubled" && !last) {
            defer(readiness.state);
            continue;
          }
          if (mode !== "plans" && deps.settlesAtOnce !== true && candidate.spendMode !== "included" && attribution.routeKind !== "free") {
            const included = pending.filter((entry) => entry.attribution.candidate.spendMode === "included");
            if (included.length > 0) {
              paidHeldUntilMs ??= Date.now() + INCLUDED_RECHECK_WAIT_MS;
              // A change of any other account also ends one wait, so the walk waits again until the bound.
              if (Date.now() < paidHeldUntilMs) {
                const recheck = coalescedPending(included.map((entry) => entry.recheck));
                await availability.waitForChange({ ...recheck, untilMs: Math.min(recheck.untilMs, paidHeldUntilMs) }, waitSignal);
                continue routes;
              }
            }
          }
          // A stop that landed while an earlier candidate awaited claims nothing more.
          if (mode !== "plans") waitSignal.throwIfAborted();
          // A planning read predicts what a request would do - probe - without
          // a lease it could never conclude.
          const probes: QuotaProbe[] = [];
          // The candidate owns every probe it claims until a Selection takes them; every other exit hands them back.
          let handedOff = false;
          try {
            if (mode === "serves" && readiness.quotaProbeDue) {
              const state = standingQuotaState(candidate, availability, mode, deps.model);
              if (!state.available) {
                if (state.kind === "pending") {
                  pending.push({ attribution, recheck: state.pending });
                } else {
                  recordSpent({ candidate, state });
                }
                continue;
              }
              if (state.probe !== undefined) probes.push(state.probe);
            }
            if (mode === "serves" && readiness.kind === "ready" && readiness.serviceProbeDue) {
              const probe = availability.claimServiceProbe(provider);
              if (probe !== undefined) probes.push(probe);
              else if (!last) {
                defer({ available: false, kind: "terminal", reason: "unavailable", detail: "unreachable; another request is rechecking it.", reset: undefined });
                continue;
              }
            }
            try {
              const staged = await awaitWithAbortSignal(deps.build(attribution), waitSignal);
              if (prepare === undefined) {
                attempted.add(routeKey(attribution));
                handedOff = true;
                return { connected: false, candidate, attribution, servingAttempt: staged.attempt, probes };
              }
              const prepared = await prepare(staged.attempt);
              if (!await affordable(attribution, prepared)) continue;
              waitSignal.throwIfAborted();
              const client = await staged.connect();
              // A request stopped while its candidate connected is neither served nor prepared.
              waitSignal.throwIfAborted();
              const passed = [...(last ? spent : [...spent, ...deferred.values()]), ...pending.map(recheckedElsewhere)];
              if (mode === "serves") deps.routing.record({ kind: "served", model: deps.model, chosen: provider, passed: passedCandidates(passed, omitsProviderWords()) });
              handedOff = true;
              return select(attribution, staged.attempt, client, prepared, probes, passed);
            } catch (error) {
              // A construction that the caller's abort cut ends on that abort,
              // never on the failure that the abort caused, as the stream
              // attempt does.
              if (waitSignal.aborted) throw waitSignal.reason;
              // Construction fails under the same rule as serving: a spent or
              // unreachable account hands the request on, anything else ends it.
              // Every adapter's construction failure is typed here, as the stream
              // attempt types its serving failure (ARCH-PROVIDERS-090).
              const { failure } = normalizeProviderAttemptFailure(error);
              if (!isFailoverFailure(failure)) throw error;
              if (failure._tag === "AuthConditionFailure") recordAuthConditions(failure.conditions);
              recordSpent({
                candidate,
                ...(attribution.routeKind === "free" ? { wireModelId: attribution.wireModelId } : {}),
                state: { available: false, kind: "terminal", reason: failure, detail: errorMessage(error), reset: undefined },
              });
            }
          } finally {
            if (!handedOff) for (const held of probes) availability.releaseQuotaProbe(candidate, held);
          }
        }
        const [firstPending] = pending;
        if (firstPending !== undefined && deps.settlesAtOnce !== true) {
          if (mode === "plans") {
            const { attribution } = firstPending;
            const staged = await awaitWithAbortSignal(deps.build(attribution), waitSignal);
            return { connected: false, candidate: attribution.candidate, attribution, servingAttempt: staged.attempt, probes: [] };
          }
          await availability.waitForChange(coalescedPending(pending.map(({ recheck }) => recheck)), waitSignal);
          continue;
        }
        for (const entry of pending) recordSpent(recheckedElsewhere(entry));
        if (mode === "serves") deps.routing.record({ kind: "refused", model: deps.model, passed: passedCandidates(spent, omitsProviderWords()) });
        throw exhaustedChainError(deps.model, spent, shortName, availability, deps.requestAdmission?.bankedResetFor, deps.speed);
      }
    }

    return {
      start(): Promise<Selection<Kind>> {
        return selectNext();
      },
      /** The candidate's attempts ended on one rate limit, outage, or lost
       *  connection. The durable mark rests on the last failure's evidence: a
       *  provider-stated failure marks, the account for a rate limit and the
       *  provider for an outage, and a lost connection never does. */
      publishTrouble(failed: Selection<Kind>, failure: FailoverFailure, attempts: number): void {
        const { candidate, attribution } = failed;
        const provider = candidateProviderId(candidate);
        const throttled = failure._tag === "RateLimitFailure";
        const marks = attribution.routeKind !== "free" && isProviderAttributedFailure(failure);
        // The retries already waited out a short declared wait in place, and the trouble outlasted it. So a short wait
        // bounds no mark, and a route without a mark waits for the safe recheck.
        const declared = marks || outlastsRetries(failure) ? declaredReset(failure) : undefined;
        if (marks && throttled) availability.markRateLimited(candidate, outlastsRetries(failure) ? declared?.reset?.atMs : undefined);
        else if (marks) availability.markUnreachable(provider);
        const service = availability.serviceStanding(provider);
        const standing = throttled ? availability.rateLimit(candidate) : service.kind === "suppressed" ? service.exhaustion : undefined;
        const state: UnavailableState = {
          available: false,
          kind: "terminal",
          reason: failure,
          detail: `unreachable after ${attempts} ${attempts === 1 ? "attempt" : "attempts"} (${extractProviderErrorDetail(errorMessage(failure.cause)).replace(/\.\s*$/, "")}).`,
          ...(declared ?? { reset: standing === undefined ? undefined : resetOf(standing) }),
        };
        if (marks && !throttled) down.set(provider, state);
        recordSpent({ candidate, ...(attribution.routeKind === "free" ? { wireModelId: attribution.wireModelId } : {}), state });
      },
      selectNext,
      affordable,
      recordAuthConditions,
      /** The account's login stays refused: only a person's new login clears it, so waiting does not. */
      recordLoginRefused(failed: Selection<Kind>, failure: Extract<ProviderFailure, { readonly _tag: "AuthFailure" }>): void {
        recordSpent({
          candidate: failed.candidate,
          state: { available: false, kind: "terminal", reason: "ineligible", detail: extractProviderErrorDetail(failure.message).replace(/\.\s*$/, ""), reset: undefined },
        });
      },
      recordProviderFailure(failed: Selection<Kind>, failure: FailoverFailure): void {
        const standing = failure._tag !== "QuotaExhaustedFailure" || failed.attribution.routeKind === "free"
          ? undefined
          : candidateProviderId(failed.candidate) === "chatgpt"
            ? availability.chatGptStanding(failed.candidate, deps.model)
            : availability.genericQuotaStanding(failed.candidate, deps.model);
        recordSpent({
          candidate: failed.candidate,
          ...(failed.attribution.routeKind === "free" ? { wireModelId: failed.attribution.wireModelId } : {}),
          state: {
            available: false,
            kind: "terminal",
            reason: failure,
            detail: extractProviderErrorDetail(errorMessage(failure.cause)).replace(/\.\s*$/, ""),
            ...(declaredReset(failure) ?? { reset: standing?.kind === "suppressed" ? resetOf(standing.exhaustion) : undefined }),
          },
        });
      },
    };
  }


  /** Resolves an authorized ready candidate without publishing observations or claiming probes. */
  async function plannedAttempt(providerOptions?: ProviderRequestOptions): Promise<Kind["attempt"]> {
    const selected = await requestWalk(captureAttributions(), "plans", providerOptions).start();
    return selected.servingAttempt;
  }

  function admittedRequest(candidateAttributions: readonly AccessProviderCandidateAttribution[]) {
    const capturedAttributions = Object.freeze([...candidateAttributions]);
    async function run<T>(request: AdmittedModelRequestRun<T, Kind>): Promise<T> {
      const walk = requestWalk(capturedAttributions, "serves", request.providerOptions, request.signal, request.prepare, request.omitsProviderWords);
      const waitSignal = request.signal ?? new AbortController().signal;
      // Counted across candidates: the budget belongs to the model response, not to the candidate that serves it.
      let resamples = 0;
      let selection = await walk.start();
      for (;;) {
        const attempt = selection;
        let concluded = attempt.probes.length === 0;
        const stopProbeRenewal = keepProbesAlive(attempt);
        try {
          // Inside the try, so a stop that lands before the first attempt still hands the Selection's probes back.
          request.signal?.throwIfAborted();
          // The candidate's own attempts: one wire attempt, then in-place
          // retries of its transient failures. A probe lease stays alive
          // across them, because the recheck is concluded by the candidate's
          // outcome, not by its first try.
          let retries = 0;
          if (!attempt.connected) throw new Error("Serving selection has no connected provider client");
          let prepared = attempt.prepared;
          let historyRepair: ServingCandidate["historyRepair"];
          for (;;) {
            const result = await request.execute(Object.freeze({
              attempt: attempt.servingAttempt, client: attempt.client, prepared,
              sample: resamples + 1, repetitionGuard: repetitionGuard(resamples), historyRepair,
            }));
            request.signal?.throwIfAborted();
            if (result.kind === "thinking_prefix_mismatch") {
              // Keep this candidate and its prepared revision. The next attempt audits the repair before dispatch.
              if (historyRepair) return result.value;
              historyRepair = "omit-replayed-thinking";
              continue;
            }
            if (result.kind === "repetition") {
              // The provider served the request and a fresh sample almost always recovers: the same request goes to
              // the same candidate at once, with no backoff, no outage mark, and no failover. The attempt recorded
              // the trip itself (`model.reasoning.repetition_detected`).
              resamples += 1;
              request.onResample?.({ attempt: resamples, maxAttempts: REPETITION_RESAMPLE_LIMIT, nextAttemptDisablesReasoning: repetitionGuard(resamples) === "reasoning_off" });
              continue;
            }
            if (result.kind === "success") {
              if (attempt.attribution.routeKind !== "free") availability.markServed(attempt.candidate);
              if (!concluded) {
                concluded = true;
                admit(attempt);
              }
              const accountLabel = deps.accountLabel?.(attempt.candidate);
              request.onServed?.({
                model: deps.model, attribution: attempt.attribution, ...(accountLabel === undefined ? {} : { accountLabel }),
                passed: attempt.passed.map(passedRoute), chosenAtMs: attempt.chosenAtMs,
              });
              return result.value;
            }
            if (result.kind === "login_refused") {
              let answer: LoginWaitAnswer = "declined";
              if (deps.awaitLogin !== undefined) {
                request.onLoginWait?.(true);
                try {
                  answer = await deps.awaitLogin(attempt.candidate, waitSignal);
                  waitSignal.throwIfAborted();
                } finally {
                  request.onLoginWait?.(false);
                }
              }
              if (answer !== "declined") continue;
              if (deps.singleAccountProviders?.has(candidateProviderId(attempt.candidate)) !== true) return result.value;
              walk.recordLoginRefused(attempt, result.failure);
              break;
            }
            const failure = result.failure;
            if (failure._tag === "AuthConditionFailure") {
              walk.recordAuthConditions(failure.conditions);
              walk.recordProviderFailure(attempt, failure);
              break;
            }
            if (failure._tag === "ModelAccessFailure") {
              // The account, not the provider, refused: no retry, no outage mark, and no quota mark.
              if (failure.cause instanceof ModelAccessRefusedError) deps.recordModelRefusal?.(attempt.attribution, failure.cause.refusal);
              walk.recordProviderFailure(attempt, failure);
              break;
            }
            if (failure._tag === "RouteUnavailableFailure") {
              // The route cannot run on this machine, and another start meets the same machine: no retry, no outage mark.
              walk.recordProviderFailure(attempt, failure);
              break;
            }
            if (failure._tag === "QuotaExhaustedFailure") {
              const alreadyRecordedObservation = failure.cause instanceof QuotaExhaustedError
                ? failure.cause.quotaObservation
                : undefined;
              if (alreadyRecordedObservation === undefined && attempt.attribution.routeKind !== "free") {
                // A stated wait refused the request's model on the account until it ends, not the account's other models.
                if (failure.retryAfterMs !== undefined) availability.markQuotaExhausted(attempt.candidate, Date.now() + failure.retryAfterMs, deps.model);
                else if (candidateProviderId(attempt.candidate) === "chatgpt") availability.observeChatGptQuotaExhausted(attempt.candidate, undefined);
                else availability.markQuotaExhausted(attempt.candidate);
              }
              walk.recordProviderFailure(attempt, failure);
              break;
            }
            if (deps.settlesAtOnce === true) {
              walk.recordProviderFailure(attempt, failure);
              break;
            }
            if (retries < CANDIDATE_RETRY_LIMIT && !outlastsRetries(failure)) {
              retries += 1;
              const delayMs = retryDelayMs(retries, failure);
              request.onRetry?.({ attempt: retries, maxAttempts: CANDIDATE_RETRY_LIMIT, delayMs, failure });
              await sleep(delayMs, waitSignal);
              prepared = await request.prepare(attempt.servingAttempt);
              if (!await walk.affordable(attempt.attribution, prepared)) break;
              request.signal?.throwIfAborted();
              continue;
            }
            walk.publishTrouble(attempt, failure, retries + 1);
            break;
          }
        } finally {
          stopProbeRenewal();
          if (!concluded) releaseProbes(attempt);
        }
        selection = await walk.selectNext();
      }
    }
    async function prepare(request: AdmittedModelRequestPreparation<Kind>): Promise<PreparedCandidate<Kind>> {
      const selected = await requestWalk(capturedAttributions, "prepares", request.providerOptions, request.signal, request.prepare).start();
      if (!selected.connected) throw new Error("Prepared selection has no connected provider client");
      return Object.freeze({ attempt: selected.servingAttempt, client: selected.client, prepared: selected.prepared });
    }
    return Object.freeze({
      candidateAttributions: capturedAttributions,
      run,
      prepare,
      plannedAttempt: (providerOptions?: ProviderRequestOptions) => requestWalk(capturedAttributions, "plans", providerOptions).start().then((selected) => selected.servingAttempt),
    });
  }
  return {
    model: deps.model,
    modelFamily: deps.family,
    async admitRequest() { return admittedRequest(captureAttributions()); },
    plannedAttempt,
  };
}


/** Durable quota suppression is exact to the candidate mode. Once its bound
 * passes, one request per fleet claims the row's probe lease. */
function standingQuotaState(candidate: AccessProviderCandidate, availability: ProviderAvailability, mode: WalkMode, model: string | undefined): QuotaState {
  const standing = candidateProviderId(candidate) === "chatgpt" ? availability.chatGptStanding(candidate, model) : availability.genericQuotaStanding(candidate, model);
  if (standing.kind === "live") return UNMETERED;
  if (standing.kind === "suppressed") {
    return { available: false, kind: "terminal", reason: "quota", detail: `out of quota until ${new Date(standing.exhaustion.resetsAtMs).toISOString()}.`, reset: resetOf(standing.exhaustion) };
  }
  if (standing.kind === "recheck_pending") return { available: false, kind: "pending", pending: standing };
  if (mode !== "serves") return { available: true, probeDue: true };
  const probe = availability.claimQuotaProbe(candidate, model);
  if (probe !== undefined) return { available: true, probe };
  const afterClaim = candidateProviderId(candidate) === "chatgpt" ? availability.chatGptStanding(candidate, model) : availability.genericQuotaStanding(candidate, model);
  if (afterClaim.kind === "recheck_pending") return { available: false, kind: "pending", pending: afterClaim };
  return { available: false, kind: "terminal", reason: "unavailable", detail: "the quota recheck could not be coordinated.", reset: undefined };
}

function spendModeState(
  candidate: AccessProviderCandidate,
  authorizationFor: SubscriptionSpendAuthorizationResolver | undefined,
  subscriptionAllowanceFor: SubscriptionAllowanceResolver | undefined,
): QuotaState {
  if (candidate.spendMode === "included") {
    const allowance = subscriptionAllowanceFor?.(candidate);
    if (allowance?.allowance !== "refused") return UNMETERED;
    const { detail, resetsAtMs } = allowance;
    return resetsAtMs === undefined
      ? { available: false, kind: "terminal", reason: "ineligible", detail, reset: undefined }
      : { available: false, kind: "terminal", reason: "quota", detail, reset: { atMs: resetsAtMs, hold: { kind: "usage_limit", stated: true } }, ownReset: true };
  }
  if (candidate.kind === "singleton" || candidate.spendMode === "direct_api") return UNMETERED;
  const authorized = (() => {
    const authorization = authorizationFor?.(candidate);
    return authorization !== undefined
      && authorization.envelope.providerId === candidate.providerId
      && authorization.envelope.instanceId === candidate.instanceId
      && authorization.envelope.mode === candidate.spendMode;
  })();
  if (!authorized) return { available: false, kind: "terminal", reason: "ineligible", detail: SUBSCRIPTION_PAID_REVIEW_DETAIL, reset: undefined };
  return UNMETERED;
}
