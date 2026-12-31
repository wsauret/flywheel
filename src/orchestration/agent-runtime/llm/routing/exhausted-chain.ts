/** The state in which a request walk passed each candidate, and what those states add up to: why a route was passed
 *  when another one served, or the one terminal error when none did. */

import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { accessProviderCandidateKey, candidateProviderId, type AccessProviderCandidate, type AccessProviderId, type PassedRoute } from "../../../../infra/providers/llm/access/access-provider.js";
import { boundProviderDetail, exhaustedProvidersCopy, exhaustedProvidersRecovery, exhaustedRequestFault, waitingClears, type CapacityHold, type CapacityReset, type ProviderUnavailableCause } from "../../../../infra/providers/llm/errors/provider-error-copy.js";
import { AllCandidatesExhaustedError, SUBSCRIPTION_PAID_REVIEW_DETAIL } from "../errors.js";
import { failureCopyCause, providerAnswer, type FailoverFailure } from "../stream/provider-failure.js";
import { SAFE_RECHECK_MS } from "./quota-window-observation.js";
import type { ProviderAvailability, QuotaExhaustion, SubscriptionBankedResetResolver } from "./provider-availability-types.js";

export type UnavailableState = {
  readonly available: false;
  readonly kind: "terminal";
  readonly reason: "quota" | "unavailable" | "ineligible" | FailoverFailure;
  readonly detail: string;
  readonly reset: CapacityReset | undefined;
  /** Set when `reset` is this request's own evidence, such as the wait that a throttled candidate stated to it. No
   *  shared gate repeats that time, so the terminal error reads it from here. */
  readonly ownReset?: true;
};

/** The reset of an exhaustion that a shared gate holds. */
export function resetOf(exhaustion: QuotaExhaustion): CapacityReset {
  return { atMs: exhaustion.resetsAtMs, hold: exhaustion.hold };
}

export interface SkippedCandidate {
  readonly candidate: AccessProviderCandidate;
  readonly wireModelId?: string;
  readonly state: UnavailableState;
}

/** Why the walk passed `skipped`, in the reasons that a capacity wait also states. Flywheel's own recheck moment is
 *  no time at which the route serves again, so it is left out. */
export function passedRoute({ candidate, state: { reason, reset } }: SkippedCandidate): PassedRoute {
  const cause = typeof reason === "string" ? reason : failureCopyCause(reason);
  const throttled = reset?.hold.kind === "rate_limit";
  const stated = throttled || (reset?.hold.kind === "usage_limit" && reset.hold.stated);
  return {
    candidate,
    reason: cause === "quota" ? "spent" : cause === "rate_limit" || throttled ? "rate_limited" : cause === "model_access" ? "not_offered" : "unavailable",
    ...(stated ? { untilMs: reset.atMs } : {}),
  };
}

/** The terminal error of a request that none of the `skipped` candidates served: why each one was passed, when a
 *  later request can try again, and what a person who waits reads. */
export function exhaustedChainError(model: string, skipped: readonly SkippedCandidate[], shortName: (provider: AccessProviderId) => string, availability: ProviderAvailability, bankedResetFor: SubscriptionBankedResetResolver | undefined, speed?: "fast"): AllCandidatesExhaustedError {
  // Workflow control parses this legacy message, whose contract is the last
  // reason per candidate. Typed display retains every request-local route.
  const legacy = [...new Map(skipped.map((entry) => [accessProviderCandidateKey(entry.candidate), entry])).values()];
  // One account fills several spend modes, and one outage covers every
  // account of the provider, so identical lines are one fact stated once.
  const reasons = [...new Set(legacy
    .map((entry) => `${shortName(candidateProviderId(entry.candidate))}: ${entry.state.detail}`))]
    .join(" ");
  const resets = legacy
    .flatMap((candidate) => candidate.state.reset === undefined ? [] : [candidate.state.reset.atMs]);
  const earliestResetsAtMs = resets.length === 0 ? undefined : Math.min(...resets);
  // String-only consumers retain the legacy reset channel. Current terminal
  // presentation uses the typed copy and never classifies this wrapper.
  const reset = earliestResetsAtMs === undefined ? "" : ` Capacity returns at ${new Date(earliestResetsAtMs).toISOString()}.`;
  const message = `No access provider can run "${model}" right now. ${reasons}${reset}`.trim();
  const detail = legacy.some((entry) => entry.state.detail === SUBSCRIPTION_PAID_REVIEW_DETAIL)
    ? SUBSCRIPTION_PAID_REVIEW_DETAIL
    : undefined;
  // A route that waiting can help but that no shared gate holds, such as one
  // that lost its connection or whose recheck claim did not land, is checked
  // again after the safe recheck interval, so a chain of spent routes always
  // states when to try again (PI-MODEL-039). The bound lives on this
  // request's recovery alone: it marks nothing that other sessions read.
  const recheckAtMs = Date.now() + SAFE_RECHECK_MS;
  // Every shared gate must reopen, including for an earlier free route, and the wait that the provider stated to this
  // request must end. When nothing holds the candidate now, such as when its bound passed during the walk, what held it
  // when the walk passed it still names its hold: a spent limit is still a spent limit and a rate limit still a rate
  // limit, and a recheck must not stand in for either.
  const candidateReset = (entry: SkippedCandidate, cause: ProviderUnavailableCause, holds: readonly QuotaExhaustion[]): CapacityReset => {
    const { reset: observedReset, ownReset } = entry.state;
    const standing = [...holds.map(resetOf), ...(ownReset === true && observedReset !== undefined && observedReset.atMs > Date.now() ? [observedReset] : [])];
    if (standing.length === 0) {
      const observed: CapacityHold = observedReset?.hold ?? (cause === "quota" ? { kind: "usage_limit", stated: false } : { kind: "recheck" });
      // The recheck moment is no reset that the provider stated.
      return { atMs: recheckAtMs, hold: observed.kind === "usage_limit" ? { kind: "usage_limit", stated: false } : observed };
    }
    return standing.reduce((held, next) => next.atMs > held.atMs ? next : held);
  };
  const candidates = skipped.map((entry) => {
    const provider = candidateProviderId(entry.candidate);
    const cause = typeof entry.state.reason === "string" ? entry.state.reason : failureCopyCause(entry.state.reason);
    const quota = provider === "chatgpt" ? availability.chatGptStanding(entry.candidate, model) : availability.genericQuotaStanding(entry.candidate, model);
    const rateLimit = availability.rateLimit(entry.candidate);
    const holds = [
      ...[availability.serviceStanding(provider), quota].flatMap((standing) => standing.kind === "suppressed" ? [standing.exhaustion] : []),
      ...(rateLimit === undefined ? [] : [rateLimit]),
    ];
    return {
      provider: `${shortName(provider)}${entry.wireModelId === undefined ? "" : ` (free route ${entry.wireModelId})`}`,
      cause,
      detail: typeof entry.state.reason === "string" ? entry.state.detail : errorMessage(entry.state.reason.cause),
      // A cause that only a person clears states no reset.
      reset: waitingClears(cause) ? candidateReset(entry, cause, holds) : undefined,
      bankedReset: bankedResetFor?.(entry.candidate) === true,
      // A shared gate holds the candidate now, or held it when the walk passed it.
      held: holds.length > 0 || entry.state.reset !== undefined,
    };
  });
  // A change of access or of Fast can open a route even when no admitted account has an allowance now.
  const recovery = speed === "fast" && candidates.every(({ cause }) => cause === "ineligible")
    ? { kind: "at", atMs: recheckAtMs, hold: { kind: "recheck" } } as const
    : exhaustedProvidersRecovery(candidates);
  const requestFault = exhaustedRequestFault(candidates);
  const unservedReason = recovery.kind !== "at" ? "unavailable" : recovery.hold.kind === "usage_limit" ? "spent" : recovery.hold.kind === "rate_limit" ? "rate_limited" : "unavailable";
  // A model that waits for a spent limit names no trouble of another route.
  const answers = unservedReason === "spent" ? [] : skipped.flatMap(({ candidate, state: { reason } }) => {
    const answer = typeof reason === "string" ? undefined : providerAnswer(reason);
    return answer === undefined ? [] : [`${shortName(candidateProviderId(candidate))}: ${answer}`];
  });
  return new AllCandidatesExhaustedError({
    message,
    copy: exhaustedProvidersCopy(candidates),
    recovery,
    unserved: { model, reason: unservedReason, ...(speed === undefined ? {} : { speed }), ...(answers.length === 0 ? {} : { answer: boundProviderDetail([...new Set(answers)].join(" ")) }) },
    // A network fault beside held candidates leaves a run whose fresh attempts are spent waiting for capacity
    // (PI-AGENT-118).
    ...(requestFault === undefined ? {} : { requestFault, ...(candidates.some((candidate) => candidate.held) ? { heldRoutes: true as const } : {}) }),
    ...(detail === undefined ? {} : { detail }),
  });
}
