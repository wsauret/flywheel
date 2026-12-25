/**
 * Process-local projection of exact candidate-mode quota and provider outage
 * observations, backed by the durable availability authority.
 *
 * Admission reads current normalized profile spend sources directly. This
 * owner does not poll providers or retain credit state. Account-mode quota
 * rows and provider-scoped outage rows remain separate authorities.
 */

import { Cause, Effect, Exit } from "effect";
import { abortableSleep, awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import { CHATGPT_RATE_LIMIT_HEADER_PREFIX } from "../../../../infra/providers/auth/openai/openai-auth-types.js";
import { accessProviderCandidateKey, candidateProviderId, type AccessProviderCandidate, type AccessProviderId } from "../../../../infra/providers/llm/access/access-provider.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import type { CapacityHold } from "../../../../infra/providers/llm/errors/provider-error-copy.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { isRecord } from "../../../../infra/guards/record.js";
import {
  AvailabilityCorruptError,
  availabilityKey,
  type AvailabilityKey,
  type AvailabilityObservation,
  AvailabilityProtocolError,
  type AvailabilityRow,
  AvailabilityTransientError,
} from "../../../../infra/providers/llm/access/availability-store.js";
import { QUOTA_CODES, QuotaCoordinationError } from "../errors.js";
import { STREAM_TTFT_TIMEOUT_MS } from "../stream/stream-liveness.js";
import { startProbeLeaseRenewal } from "./probe-lease-renewal.js";
import { bridgeExternalPromise } from "../../external-promise-bridge.js";
import type { SubscriptionUsageMetric } from "../../../../infra/providers/llm/usage/subscription-usage.js";
import type {
  ProviderAvailability,
  ProviderAvailabilityDeps,
  ProviderAvailabilityOwner,
  QuotaExhaustion,
  QuotaExhaustionObservation,
  QuotaStanding,
  RecheckPending,
} from "./provider-availability-types.js";
const log = Log.create({ service: "provider-availability" });


/** Generic providers report one account-level quota, so their durable rows
 *  share one canonical window key. */
const GENERIC_QUOTA_WINDOW = "account";

/** A spent allowance of one model on the account, beside the account's own windows: the provider refused that model
 *  until its reset and still serves the account's other models. The window names the canonical model id, so the
 *  request walk and the model picker read the same row. */
const MODEL_WINDOW_PREFIX = "model:";
const modelWindow = (model: string): string => `${MODEL_WINDOW_PREFIX}${model}`;

/** Service health is its own row per provider, beside the quota windows: an
 *  outage says the service cannot answer, not that the account cannot pay,
 *  and the two facts recover on different evidence. The recheck after an
 *  outage is a request probe for every provider, Copilot included - no meter
 *  can observe whether the service answers requests. */
const SERVICE_WINDOW = "service";

/** An account's rate limit is its own row beside its quota windows: it clears by itself at its time, so it needs no
 *  recheck, and it never holds back a request that has no other route. */
const RATE_LIMIT_WINDOW = "rate-limit";

/** The two windows ChatGPT meters, which is the one provider that meters more
 *  than the account as a whole. */
const CHATGPT_WINDOWS = ["primary", "secondary"] as const;

/** The Anthropic API's rate limits. Every response states, in RFC 3339, when
 *  each one is fully replenished (`anthropic-ratelimit-<limit>-reset`). They
 *  all meter the one account, so they fold into its one rate-limit row. */
const ANTHROPIC_RATE_LIMITS = ["requests", "tokens", "input-tokens", "output-tokens"] as const;

/** The sources of a rate limit: the Anthropic rate-limit headers, and a
 *  request that a rate limit ended. Every other exhausted account row is a
 *  spent usage limit, quota, or credit. */
const ANTHROPIC_RATE_LIMIT_SOURCE = "anthropic-rate-headers";
const RATE_LIMIT_SOURCE = "provider-rate-limit";

/** The source of a spent mark that a provider's refusal or a spent report wrote. */
const SPENT_LIMIT_SOURCE = "terminal-quota-error";

/** Every spend mode of a subscription account. Each one has its own rows. */
const SUBSCRIPTION_SPEND_MODES = ["included", "prepaid", "automatic", "direct_api"] as const;

/** The source of an account row that the Claude engine's extra-usage guard wrote: the account served a request
 *  outside its included usage, which a full window of one model can cause as well as a full window of the account. */
const EXTRA_USAGE_STOP_SOURCE = "extra-usage-stop";

/** How long a suppression the provider stated no reset for holds. It is a
 *  safe recheck bound, not a capacity claim: after it, one request finds out
 *  what the account can actually do, which is the only authority there is. */
export const SAFE_RECHECK_MS = 5 * 60_000;

/** How long a first mark of an outage or a rate limit holds. A mark puts the
 *  route behind the others for every session on this machine, and most
 *  provider trouble is over in a minute, so a mark starts short and only
 *  trouble that a request meets again after it lengthens it, doubling up to
 *  `SAFE_RECHECK_MS`. */
const TROUBLE_HOLD_MS = 60_000;

/** How long after a hold expires a new mark still continues that trouble
 *  rather than starting a fresh short one. A failed recheck can land a probe
 *  lease's length after the bound passed, so the memory must outlast one
 *  probe. */
const TROUBLE_MEMORY_MS = 15 * 60_000;


/** Initial lease for one generic quota recheck. A live request renews it at
 *  half this interval; a crashed process therefore delays the next recheck by
 *  at most one interval without limiting how long a retrying request may run. */
const QUOTA_PROBE_LEASE_MS = STREAM_TTFT_TIMEOUT_MS + 30_000;
const QUOTA_PROBE_RENEW_INTERVAL_MS = Math.floor(QUOTA_PROBE_LEASE_MS / 2);


/** The durable half of an observation: the state it puts the row in and when
 *  that row stops holding the account back. */
type DurableObservation = Pick<AvailabilityObservation, "state" | "resetsAtMs" | "nextProbeAtMs">;

/** One observation, less the account key it is stated about. */
type Observation = DurableObservation
  & Pick<AvailabilityObservation, "observedAtMs" | "source">
  & { readonly fence?: number };

type ObservationResult = { readonly row: AvailabilityRow | undefined; readonly committed: boolean };

interface RevisionWait {
  readonly stop: () => void;
  readonly settled: Promise<Exit.Exit<void>>;
  waiters: number;
}

/** One coordination point's failure. `at` states what could not be
 *  coordinated, in the words that reach the user. */
function coordinationError(provider: string, at: string, reason: unknown): QuotaCoordinationError {
  return new QuotaCoordinationError({
    message: `${at}, so this request cannot be served by another provider: ${errorMessage(reason)}`,
    provider,
    reason: errorMessage(reason),
  });
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** The durable meaning of one response's headers for one window. A window
 *  with no used-percent header was not described, which states nothing. A
 *  window under its limit or reported inactive (zero minutes long) is a live
 *  observation - a new version of the row, never a deletion, so every other
 *  owner recovers from it. A window at its limit suppresses the account. */
function chatGptWindowObservation(headers: Headers, prefix: string, observedAtMs: number): DurableObservation | undefined {
  const usedPercent = headerNumber(headers, `${prefix}-used-percent`);
  if (usedPercent === undefined) return undefined;
  if (headerNumber(headers, `${prefix}-window-minutes`) === 0 || usedPercent < 100) return { state: "live" };
  const resetsAtSeconds = headerNumber(headers, `${prefix}-reset-at`);
  return terminalSuppression(observedAtMs, resetsAtSeconds === undefined ? undefined : resetsAtSeconds * 1000);
}

/** The latest moment that a `Date` holds, which every reader of a suppression formats. It lies within the safe integer
 *  range that a row's decoder accepts. */
const LATEST_DATE_MS = 8_640_000_000_000_000;

/** A suppression that holds to the provider-reported reset, or to a bounded
 *  safe recheck moment when the provider reported none: a suppression always
 *  states when it ends. A reset computed from a stated wait is rounded up to a
 *  whole millisecond, and a reset that no row or date can hold is treated as none, so
 *  every process decodes the row. */
function terminalSuppression(observedAtMs: number, resetsAtMs: number | undefined): DurableObservation {
  const reset = resetsAtMs === undefined ? undefined : Math.ceil(resetsAtMs);
  return reset === undefined || !(reset >= 1 && reset <= LATEST_DATE_MS)
    ? { state: "exhausted", nextProbeAtMs: observedAtMs + SAFE_RECHECK_MS }
    : { state: "exhausted", resetsAtMs: reset };
}


export function createProviderAvailability(deps: ProviderAvailabilityDeps = {}): ProviderAvailabilityOwner {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const authority = deps.authority;

  /** The row this owner last read, committed, or observed, per account key. It
   *  carries the generation every commit is conditioned on and the semantics
   *  that decide whether a new observation says anything at all. */
  const rows = new Map<string, AvailabilityRow>();
  const rowRevisions = new Map<string, number>();
  /** Set when this owner must stop using the authority: confirmed corruption,
   *  a foreign protocol version, or disposal. A durable observation then has
   *  nowhere to land, which a terminal suppression must not pass over. */
  let stopped: Error | undefined;
  let disposal: Promise<void> | undefined;
  const revisionWaits = new Map<string, RevisionWait>();

  function rowKey(key: AvailabilityKey): string {
    return `${key.scope}\u0000${key.provider}\u0000${key.scope === "account" ? `${key.profileId}\u0000${key.candidateKey}` : ""}\u0000${key.window}`;
  }

  function handleAuthorityFailure(error: unknown, at: string): void {
    if (error instanceof AvailabilityCorruptError || error instanceof AvailabilityProtocolError) {
      stopped = error;
      log.error("the availability authority failed closed; this process keeps its own observations and commits none", { at, error: errorMessage(error) });
      return;
    }
    log.warn("the availability authority is unreachable; keeping the in-memory observation only", { at, error: errorMessage(error) });
  }

  /** Until when the row holds, or undefined when it holds no longer: `live`
   *  and `probe_due` never do, and an exhausted row expires at its
   *  provider-reported reset or its safe recheck moment. */
  function suppressedUntilMs(row: AvailabilityRow): number | undefined {
    if (row.state !== "exhausted") return undefined;
    const until = row.resetsAtMs ?? row.nextProbeAtMs;
    return until !== undefined && until > now() ? until : undefined;
  }

  /** The exhaustion that an exhausted row states until `untilMs`, and what holds it. A service row holds an outage
   *  until its recheck. The source of an account row says whether it holds a rate limit or a spent limit, whose reset
   *  the provider stated or not. */
  function exhaustionOf(row: AvailabilityRow, untilMs: number): QuotaExhaustion {
    const hold: CapacityHold = row.scope === "provider" ? { kind: "recheck" }
      : row.source === ANTHROPIC_RATE_LIMIT_SOURCE || row.source === RATE_LIMIT_SOURCE ? { kind: "rate_limit" }
      : { kind: "usage_limit", stated: row.resetsAtMs !== undefined };
    return { exhaustedAtMs: row.observedAtMs, resetsAtMs: untilMs, hold };
  }

  /** How long a new mark of an outage or a rate limit holds, given the
   *  expired row it lands on. A mark soon after the last hold is the same
   *  trouble, so it doubles, up to the safe bound, while a mark long after it
   *  starts a new short one. A row that a recovery or a stated reset last
   *  wrote starts short. */
  function troubleHoldMs(row: AvailabilityRow | undefined, nowMs: number): number {
    if (row?.state !== "exhausted" || row.nextProbeAtMs === undefined) return TROUBLE_HOLD_MS;
    if (nowMs - row.nextProbeAtMs > TROUBLE_MEMORY_MS) return TROUBLE_HOLD_MS;
    return Math.min((row.nextProbeAtMs - row.observedAtMs) * 2, SAFE_RECHECK_MS);
  }

  /** Whether the row already states this observation and still stands by it.
   *  A suppression whose reset or safe recheck moment has passed holds the
   *  account back no longer, so the same terminal failure observed after it is
   *  news: the bound must be renewed rather than leave every process reading a
   *  suppression that expired and never re-arms. */
  function stillStates(row: AvailabilityRow, observation: Observation): boolean {
    if (row.state !== observation.state || row.resetsAtMs !== observation.resetsAtMs) return false;
    return row.state !== "exhausted" || suppressedUntilMs(row) !== undefined;
  }

  /** Folds one durable row into this owner's projection. */
  function fold(row: AvailabilityRow, observedRevision?: number): void {
    const key = rowKey(availabilityKey(row));
    rows.set(key, row);
    if (observedRevision !== undefined) rowRevisions.set(key, observedRevision);
  }

  /** Drops what this owner concluded about a key the account states no row
   *  for: an observation that never landed is not the account's word. */
  function forget(key: AvailabilityKey): void {
    const keyName = rowKey(key);
    rows.delete(keyName);
    rowRevisions.delete(keyName);
  }

  /** The account's exhaustion entry while its row still holds it back. */
  function liveExhaustion(key: AvailabilityKey): QuotaExhaustion | undefined {
    const row = rows.get(rowKey(key));
    if (!row) return undefined;
    const until = suppressedUntilMs(row);
    return until === undefined ? undefined : exhaustionOf(row, until);
  }


  /** The row this owner would hold if the observation were the account's last
   *  word: what a memory-only account states, and what this owner keeps when
   *  the authority could not be reached. */
  function projectedRow(key: AvailabilityKey, known: AvailabilityRow | undefined, observation: Observation): AvailabilityRow {
    return {
      ...key,
      state: observation.state,
      generation: known?.generation ?? 0,
      observedAtMs: observation.observedAtMs,
      source: observation.source,
      fence: known?.fence ?? 0,
      leaseExpiresAtMs: 0,
      ...(observation.resetsAtMs === undefined ? {} : { resetsAtMs: observation.resetsAtMs }),
      ...(observation.nextProbeAtMs === undefined ? {} : { nextProbeAtMs: observation.nextProbeAtMs }),
    };
  }

  /** Commits one observation under the generation this owner read, unless the
   * row already states it. `committed` is true only when this caller advanced
   * the durable row; a rejected or semantic no-op commit adopts the winner and
   * returns false. */
  function observe(key: AvailabilityKey, observation: Observation, forceAuthority = false): ObservationResult {
    const known = rows.get(rowKey(key));
    if (!forceAuthority && observation.fence === undefined && known && stillStates(known, observation)) {
      return { row: known, committed: false };
    }
    if (!authority) {
      const projected = projectedRow(key, known, observation);
      rows.set(rowKey(key), projected);
      return { row: projected, committed: true };
    }
    if (stopped) {
      rows.set(rowKey(key), projectedRow(key, known, observation));
      // oxlint-disable-next-line eslint/no-throw-literal -- boundary: `stopped` is the typed authority failure this owner latched; rethrowing it keeps the caller's reason exact.
      throw stopped;
    }
    try {
      const result = authority.commit({ ...observation, ...key, readGeneration: known?.generation ?? 0 });
      if (result.kind === "rejected") {
        if (!result.current) {
          rows.delete(rowKey(key));
          return { row: undefined, committed: false };
        }
        fold(result.current);
        return { row: result.current, committed: false };
      }
      rows.set(rowKey(key), result.row);
      return { row: result.row, committed: result.kind === "committed" };
    } catch (error) {
      handleAuthorityFailure(error, "committing an availability observation");
      rows.set(rowKey(key), projectedRow(key, known, observation));
      throw error;
    }
  }

  /** An observation whose durability is worth having but not worth failing a
   *  request over: header folds and meter results, which the next observation
   *  supersedes anyway. */
  function observeBestEffort(key: AvailabilityKey, observation: Observation): void {
    try {
      observe(key, observation);
    } catch {
      // observe classified and logged the failure, and the projection kept the
      // observation: only its durability was lost.
    }
  }

  /** Commits a terminal suppression and proves the account adopted it. The
   * returned transition is also the one presentation claim for this active
   * exhaustion window. Reset-only updates do not claim again. */
  function suppress(provider: AccessProviderId, key: AvailabilityKey, observation: Observation): QuotaExhaustionObservation {
    const known = rows.get(rowKey(key));
    // A suppression whose bound passed holds nothing back, so a new one is a new exhaustion window.
    let wasExhausted = known !== undefined && suppressedUntilMs(known) !== undefined;
    let result: ObservationResult;
    try {
      result = observe(key, observation, true);
      if (result.row !== undefined && result.row.state !== "exhausted") {
        wasExhausted = false;
        result = observe(key, { ...observation, fence: undefined }, true);
      }
    } catch (error) {
      throw coordinationError(provider, `the ${provider} quota suppression did not reach the account's availability authority`, error);
    }
    const current = result.row;
    const resetsAtMs = current?.resetsAtMs ?? current?.nextProbeAtMs;
    if (current?.state === "exhausted" && resetsAtMs !== undefined) {
      return {
        exhaustion: exhaustionOf(current, resetsAtMs),
        newlyExhausted: result.committed && !wasExhausted,
        reportedResetAtMs: current.resetsAtMs,
      };
    }
    throw coordinationError(
      provider,
      `the account did not adopt the ${provider} quota suppression`,
      current === undefined ? "the account states no row" : `the account states ${current.state}`,
    );
  }

  /** Marks an outage or a rate limit until `statedMs`, or for a hold that grows while the trouble lasts. A failure
   *  inside a standing hold is the same trouble and moves nothing, so the hold measures the trouble and never the
   *  number of sessions that meet it. Best effort: a mark only orders routes, and another process that never reads it
   *  meets the trouble itself. */
  function markTrouble(key: AvailabilityKey, source: string, statedMs?: number): void {
    const known = rows.get(rowKey(key));
    if (known !== undefined && suppressedUntilMs(known) !== undefined) return;
    const observedAtMs = now();
    const { provider, window } = key;
    try {
      const { exhaustion, newlyExhausted } = suppress(provider, key, {
        observedAtMs, source,
        ...(statedMs === undefined ? { state: "exhausted", nextProbeAtMs: observedAtMs + troubleHoldMs(known, observedAtMs) } : terminalSuppression(observedAtMs, statedMs)),
      });
      if (newlyExhausted) log.info("provider trouble marked", { provider, window, source, untilMs: exhaustion.resetsAtMs, stated: statedMs !== undefined });
    } catch (error) {
      log.warn("a provider trouble mark did not reach the availability authority; other processes meet the trouble themselves", { provider, window, error: errorMessage(error) });
    }
  }

  async function sharedRevisionWait(pending: RecheckPending, signal: AbortSignal): Promise<void> {
    if (!authority) return;
    const key = `${pending.revision}\u0000${pending.untilMs}`;
    while (true) {
      signal.throwIfAborted();
      // oxlint-disable-next-line eslint/no-throw-literal -- boundary: preserve the authority's original typed failure when admission is closed.
      if (stopped) throw stopped;
      let wait = revisionWaits.get(key);
      if (wait?.waiters === 0) {
        // A new caller can arrive while the last caller's cancelled sleep is
        // still unwinding. Keep that work owned until it settles.
        await awaitWithAbortSignal(wait.settled, signal);
        continue;
      }
      if (!wait) {
        const bridge = bridgeExternalPromise(async (internalSignal) => {
          while (true) {
            internalSignal.throwIfAborted();
            if (authority.revision() !== pending.revision || now() >= pending.untilMs) return;
            await sleep(Math.min(250, pending.untilMs - now()), internalSignal);
          }
        });
        wait = {
          stop: bridge.stop,
          settled: Effect.runPromiseExit(bridge.owned).finally(() => revisionWaits.delete(key)),
          waiters: 0,
        };
        revisionWaits.set(key, wait);
      }
      wait.waiters += 1;
      try {
        const exit = await awaitWithAbortSignal(wait.settled, signal);
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return;
      } finally {
        wait.waiters -= 1;
        if (wait.waiters === 0) wait.stop();
      }
    }
  }


  function forCandidates(profileId: string, candidates: readonly AccessProviderCandidate[], modelsOf: (candidate: AccessProviderCandidate) => readonly string[] = () => []): ProviderAvailability {
    const accountKey = (candidate: AccessProviderCandidate, window: string): Extract<AvailabilityKey, { scope: "account" }> => ({
      scope: "account",
      provider: candidateProviderId(candidate),
      profileId,
      candidateKey: accessProviderCandidateKey(candidate),
      window,
    });
    const serviceKey = (provider: AccessProviderId): AvailabilityKey => ({ scope: "provider", provider, window: SERVICE_WINDOW });
    /** The rows that decide whether `candidate` serves `model`: the model's own row first, so the fleet's recheck of
     *  a spent model claims that row, and then the account's windows. */
    const windowKeysFor = (candidate: AccessProviderCandidate, model?: string): readonly AvailabilityKey[] => [
      ...(model === undefined ? [] : [accountKey(candidate, modelWindow(model))]),
      ...(candidateProviderId(candidate) === "chatgpt" ? CHATGPT_WINDOWS : [GENERIC_QUOTA_WINDOW]).map((window) => accountKey(candidate, window)),
    ];
    const boundKeys: readonly AvailabilityKey[] = [
      ...candidates.flatMap((candidate) => [
        ...windowKeysFor(candidate),
        accountKey(candidate, RATE_LIMIT_WINDOW),
        ...modelsOf(candidate).map((model) => accountKey(candidate, modelWindow(model))),
      ]),
      ...[...new Set(candidates.map(candidateProviderId))].map(serviceKey),
    ];
    const coordinatedProviders = authority === undefined ? [] : [...new Set(candidates.map(candidateProviderId))];
    let revision = 0;
    let initialized = false;

    function standingFor(candidate: AccessProviderCandidate, model?: string): QuotaStanding {
      return standingOver(windowKeysFor(candidate, model));
    }

    /** The keys of the spent-model rows that the account states, read in one range read of the account's rows. */
    function statedModelKeys(candidate: AccessProviderCandidate): readonly AvailabilityKey[] {
      return accountRows(accountKey(candidate, GENERIC_QUOTA_WINDOW)).filter((row) => row.window.startsWith(MODEL_WINDOW_PREFIX)).map(availabilityKey);
    }

    function standingOver(keys: readonly AvailabilityKey[]): QuotaStanding {
      const exhausted = keys.flatMap((key) => {
        const row = rows.get(rowKey(key));
        return row?.state === "exhausted" ? [row] : [];
      });
      const suppressed = exhausted.flatMap((row) => {
        const until = suppressedUntilMs(row);
        return until === undefined ? [] : [exhaustionOf(row, until)];
      });
      if (suppressed.length > 0) {
        const latest = suppressed.reduce((held, entry) => entry.resetsAtMs > held.resetsAtMs ? entry : held);
        return {
          kind: "suppressed",
          exhaustion: { ...latest, exhaustedAtMs: Math.max(...suppressed.map((entry) => entry.exhaustedAtMs)) },
        };
      }
      if (exhausted.length === 0) return { kind: "live" };
      if (!authority) return { kind: "live" };
      const leasedRows = exhausted.filter((row) => row.leaseExpiresAtMs > now());
      if (leasedRows.length > 0) {
        const leasedUntilMs = Math.min(...leasedRows.map((row) => row.leaseExpiresAtMs));
        const leaseRows = leasedRows.filter((row) => row.leaseExpiresAtMs === leasedUntilMs);
        const observedRevision = Math.max(...leaseRows.map((row) => rowRevisions.get(rowKey(availabilityKey(row))) ?? revision));
        return { kind: "recheck_pending", untilMs: leasedUntilMs, revision: observedRevision };
      }
      return { kind: "probe_due" };
    }

    /** Claims the fleet's one recheck of `target`, quota and service rows alike. */
    function claimProbeOn(target: AvailabilityKey): ReturnType<ProviderAvailability["claimQuotaProbe"]> {
      if (!authority) return undefined;
      try {
        const claim = authority.claimProbe({ ...target, nowMs: now(), leaseMs: QUOTA_PROBE_LEASE_MS });
        fold(claim.row, claim.revision);
        return claim.kind === "won" ? { window: target.window, fence: claim.row.fence } : undefined;
      } catch (error) {
        handleAuthorityFailure(error, "claiming a recheck probe");
        throw coordinationError(target.provider, `the ${target.provider} recheck lease could not be claimed`, error);
      }
    }

    function markSpent(candidate: AccessProviderCandidate, window: string, source: string, resetsAtMs: number | undefined): QuotaExhaustionObservation {
      const provider = candidateProviderId(candidate);
      const exhaustedAtMs = now();
      const key = accountKey(candidate, window);
      const observation = suppress(provider, key, { observedAtMs: exhaustedAtMs, source, ...terminalSuppression(exhaustedAtMs, resetsAtMs) });
      if (observation.newlyExhausted) {
        log.info("usage limit spent", {
          provider, candidateKey: key.candidateKey, window: key.window, source,
          ...(observation.reportedResetAtMs === undefined ? { recheckAtMs: observation.exhaustion.resetsAtMs } : { resetsAtMs: observation.reportedResetAtMs }),
        });
      }
      return observation;
    }

    function reloadBoundKeys(): void {
      if (!authority || boundKeys.length === 0) return;
      const snapshot = authority.snapshotFor(boundKeys);
      const stated = new Map(snapshot.rows.map((row) => [rowKey(availabilityKey(row)), row]));
      for (const key of boundKeys) {
        const row = stated.get(rowKey(key));
        if (row) fold(row, snapshot.revision);
        else forget(key);
      }
      revision = snapshot.revision;
    }
    /** The first selection reads one exact snapshot. Later normal selections are
     * projection-only; pending waits own every additional authority read. */
    function sync(): void {
      if (initialized || !authority || boundKeys.length === 0) return;
      initialized = true;
      reloadBoundKeys();
    }

    return {
      refreshProjection() {
        try {
          sync();
        } catch (error) {
          if (coordinatedProviders.length === 0) return;
          throw coordinationError(coordinatedProviders.join(", "), "the accounts this request would spend from could not be read from the availability authority", error);
        }
      },
      async waitForChange(pending: RecheckPending, signal: AbortSignal) {
        if (!authority || boundKeys.length === 0) return;
        try {
          await sharedRevisionWait(pending, signal);
          // oxlint-disable-next-line eslint/no-throw-literal -- boundary: disposal may begin after the shared wait settles but before this binding resumes.
          if (stopped) throw stopped;
          reloadBoundKeys();
        } catch (error) {
          if (signal.aborted) throw error;
          handleAuthorityFailure(error, "waiting for an availability change");
          throw coordinationError(coordinatedProviders.join(", "), "the availability authority could not be watched for a change", error);
        }
      },


      observeChatGptRateHeaders(candidate, headers) {
        if (candidate.spendMode !== "included") return;
        const observedAtMs = now();
        for (const window of CHATGPT_WINDOWS) {
          const durable = chatGptWindowObservation(headers, `${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-${window}`, observedAtMs);
          if (durable) observeBestEffort(accountKey(candidate, window), { observedAtMs, source: "chatgpt-rate-headers", ...durable });
        }
      },

      observeUsage(candidate, metrics, observedAtMs) {
        if (candidate.spendMode !== "included") return;
        sync();
        if (candidateProviderId(candidate) !== "chatgpt") {
          const free = (stated: readonly SubscriptionUsageMetric[]) => stated.length > 0 && stated.every((metric) => metric.usedFraction !== undefined && metric.usedFraction < 1);
          const everyWindowFree = free(metrics);
          // A full window of one model, such as a weekly window of one Claude model, spends that model only, so the
          // account's spent mark answers to the windows of the whole account. A model's own row and a stop of the
          // extra-usage guard answer to every window that the reading states.
          const accountWindowsFree = free(metrics.filter((metric) => metric.scope.kind === "account"));
          if (!everyWindowFree && !accountWindowsFree) return;
          const lifts = (row: AvailabilityRow): boolean => row.source === EXTRA_USAGE_STOP_SOURCE ? everyWindowFree
            : row.source === SPENT_LIMIT_SOURCE && (row.window === GENERIC_QUOTA_WINDOW ? accountWindowsFree : everyWindowFree);
          for (const key of [accountKey(candidate, GENERIC_QUOTA_WINDOW), ...statedModelKeys(candidate)]) {
            const known = rows.get(rowKey(key));
            if (known?.state !== "exhausted" || known.observedAtMs >= observedAtMs || !lifts(known)) continue;
            observeBestEffort(key, { observedAtMs, source: "usage-report", state: "live" });
          }
          return;
        }
        for (const window of CHATGPT_WINDOWS) {
          const metric = metrics.find((entry) => entry.scope.kind === "account" && entry.metricKey === `${window}_window`);
          if (metric?.usedFraction === undefined) continue;
          const key = accountKey(candidate, window);
          const known = rows.get(rowKey(key));
          if (known !== undefined && known.observedAtMs >= observedAtMs) continue;
          const resetsAtMs = metric.timing.kind === "exact" ? metric.timing.endMs : metric.timing.resetAtMs;
          observeBestEffort(key, { observedAtMs, source: "chatgpt-usage-report", ...(metric.usedFraction < 1 ? { state: "live" as const } : terminalSuppression(observedAtMs, resetsAtMs)) });
        }
      },

      observeChatGptQuotaExhausted(candidate, resetsAtSeconds) {
        const observedAtMs = now();
        return suppress("chatgpt", accountKey(candidate, "primary"), {
          observedAtMs,
          source: "chatgpt-quota-frame",
          ...terminalSuppression(observedAtMs, resetsAtSeconds === undefined ? undefined : resetsAtSeconds * 1000),
        });
      },

      observeAnthropicRateLimit(candidate, headers) {
        const observedAtMs = now();
        const resets = ANTHROPIC_RATE_LIMITS.flatMap((limit) => {
          const resetsAtMs = Date.parse(headers.get(`anthropic-ratelimit-${limit}-reset`) ?? "");
          return Number.isFinite(resetsAtMs) && resetsAtMs > observedAtMs ? [resetsAtMs] : [];
        });
        if (resets.length > 0) markTrouble(accountKey(candidate, RATE_LIMIT_WINDOW), ANTHROPIC_RATE_LIMIT_SOURCE, Math.max(...resets));
      },

      chatGptStanding: standingFor,

      markQuotaExhausted(candidate, resetsAtMs, model) {
        return markSpent(candidate, model === undefined ? GENERIC_QUOTA_WINDOW : modelWindow(model), SPENT_LIMIT_SOURCE, resetsAtMs);
      },

      markExtraUsageStop(candidate, resetsAtMs) {
        return markSpent(candidate, GENERIC_QUOTA_WINDOW, EXTRA_USAGE_STOP_SOURCE, resetsAtMs);
      },

      quotaExhaustion(candidate) {
        return liveExhaustion(accountKey(candidate, GENERIC_QUOTA_WINDOW));
      },

      genericQuotaStanding: standingFor,

      serviceStanding(provider) {
        return standingOver([serviceKey(provider)]);
      },

      rateLimit(candidate) {
        return liveExhaustion(accountKey(candidate, RATE_LIMIT_WINDOW));
      },

      markRateLimited(candidate, untilMs) {
        markTrouble(accountKey(candidate, RATE_LIMIT_WINDOW), RATE_LIMIT_SOURCE, untilMs);
      },

      markServed(candidate) {
        const key = accountKey(candidate, RATE_LIMIT_WINDOW);
        const row = rows.get(rowKey(key));
        if (row?.state === "exhausted" && suppressedUntilMs(row) === undefined) observeBestEffort(key, { observedAtMs: now(), source: "account-served", state: "live" });
      },

      markUnreachable(provider) {
        markTrouble(serviceKey(provider), "provider-outage");
      },

      markReachable(provider) {
        observeBestEffort(serviceKey(provider), { observedAtMs: now(), source: "provider-recovered", state: "live" });
      },

      claimQuotaProbe(candidate, model) {
        const due = windowKeysFor(candidate, model).find((key) => {
          const row = rows.get(rowKey(key));
          return row?.state === "exhausted" && suppressedUntilMs(row) === undefined;
        });
        const target = due ?? (candidateProviderId(candidate) === "chatgpt" ? undefined : accountKey(candidate, GENERIC_QUOTA_WINDOW));
        return target ? claimProbeOn(target) : undefined;
      },

      claimServiceProbe(provider) {
        return claimProbeOn(serviceKey(provider));
      },

      keepQuotaProbeAlive(candidate, probe) {
        if (!authority) return () => {};
        const provider = candidateProviderId(candidate);
        const key = probe.window === SERVICE_WINDOW ? serviceKey(provider) : accountKey(candidate, probe.window);
        return startProbeLeaseRenewal({
          intervalMs: QUOTA_PROBE_RENEW_INTERVAL_MS,
          isStopped: () => stopped !== undefined,
          renew: () => authority.renewProbe({ ...key, fence: probe.fence, nowMs: now(), leaseMs: QUOTA_PROBE_LEASE_MS }),
          onFailure: (error) => handleAuthorityFailure(error, "renewing a quota recheck probe"),
        });
      },

      markQuotaLive(candidate, probe) {
        const provider = candidateProviderId(candidate);
        const key = probe.window === SERVICE_WINDOW ? serviceKey(provider) : accountKey(candidate, probe.window);
        const observedAtMs = now();
        let landed: boolean;
        try {
          landed = observe(key, { observedAtMs, source: "quota-probe", state: "live", fence: probe.fence }).row?.state === "live";
        } catch {
          return false;
        }
        if (!landed) return false;
        // A sibling row can be another request's probe, such as the account row beside a model's row. Its lease is that
        // request's, so the sibling is concluded only under the fence this owner last read: a claim advances the fence,
        // so a claim this owner has not seen rejects the write, and a claim it has seen is skipped.
        for (const sibling of [...windowKeysFor(candidate), serviceKey(provider)]) {
          if (rowKey(sibling) === rowKey(key)) continue;
          const row = rows.get(rowKey(sibling));
          if (row?.state === "exhausted" && suppressedUntilMs(row) === undefined && row.leaseExpiresAtMs <= observedAtMs) {
            observeBestEffort(sibling, { observedAtMs, source: "quota-probe", state: "live", fence: row.fence });
          }
        }
        return true;
      },

      releaseQuotaProbe(candidate, probe) {
        if (!authority) return;
        const provider = candidateProviderId(candidate);
        const key = probe.window === SERVICE_WINDOW ? serviceKey(provider) : accountKey(candidate, probe.window);
        try {
          authority.releaseProbe({ ...key, fence: probe.fence });
          const row = rows.get(rowKey(key));
          if (row && row.fence === probe.fence) fold({ ...row, leaseExpiresAtMs: 0 });
        } catch (error) {
          handleAuthorityFailure(error, "releasing a quota recheck probe");
        }
      },

    };
  }

  /** The rows that the account of `key` states, whatever their window, in one range read. */
  function accountRows(key: Extract<AvailabilityKey, { scope: "account" }>): readonly AvailabilityRow[] {
    if (authority === undefined) {
      return [...rows.values()].filter((row) => row.scope === "account" && row.provider === key.provider && row.profileId === key.profileId && row.candidateKey === key.candidateKey);
    }
    const snapshot = authority.snapshotForAccount(key);
    for (const row of snapshot.rows) fold(row, snapshot.revision);
    return snapshot.rows;
  }

  return {
    forCandidates,

    renewAccount(profileId, account) {
      const observedAtMs = now();
      try {
        const held = SUBSCRIPTION_SPEND_MODES.flatMap((spendMode) => accountRows({
          scope: "account", provider: account.providerId, profileId, candidateKey: accessProviderCandidateKey({ ...account, spendMode }), window: GENERIC_QUOTA_WINDOW,
        })).filter((row) => row.state === "exhausted");
        for (const row of held) observeBestEffort(availabilityKey(row), { observedAtMs, source: "account-renewed", state: "live" });
        if (held.length > 0) log.info("account renewed", { provider: account.providerId, instanceId: account.instanceId, windows: held.map(({ window }) => window) });
      } catch (error) {
        handleAuthorityFailure(error, "reading the rows of a renewed account");
      }
    },

    subscribeRevision(listener) {
      if (!authority) return () => {};
      const controller = new AbortController();
      void (async () => {
        let revision = authority.revision();
        while (true) {
          await sharedRevisionWait({ kind: "recheck_pending", revision, untilMs: Number.POSITIVE_INFINITY }, controller.signal);
          revision = authority.revision();
          listener();
        }
      })().catch((error: unknown) => {
        if (!controller.signal.aborted && disposal === undefined) handleAuthorityFailure(error, "watching the availability authority for a change");
      });
      return () => { controller.abort(); };
    },

    dispose() {
      if (disposal) return disposal;
      stopped = new AvailabilityTransientError({
        message: "The availability owner is disposed",
        at: "using a disposed availability owner",
        reason: "disposed",
      });
      disposal = (async () => {
        const waits = [...revisionWaits.values()];
        for (const wait of waits) wait.stop();
        await Promise.all(waits.map((wait) => wait.settled));
        await authority?.dispose();
      })();
      return disposal;
    },
  };
}

/** Folds a terminal ChatGPT quota frame into the owner's windows. ChatGPT
 *  states a spent allowance on the HTTP error body, which `openai-chatgpt.ts`
 *  reads at the fetch boundary, and on the stream frames the transports carry
 *  instead of that body: `response.failed` puts the payload on
 *  `response.error`, an `error` frame nests it under `error` (real backend
 *  frames carry the quota discriminator on `error.type` with no `code`,
 *  as in the Codex CLI fixtures `client_websockets.rs:1472-1480`), and legacy frames
 *  put the fields at the top level. Frames that name no terminal quota code
 *  record nothing. */
export function observeChatGptQuotaFrame(
  frame: unknown,
  candidate: AccessProviderCandidate,
  availability: Pick<ProviderAvailability, "observeChatGptQuotaExhausted">,
): QuotaExhaustionObservation | undefined {
  if (!isRecord(frame)) return undefined;
  const carried = isRecord(frame.payload) ? frame.payload : frame;
  const response = isRecord(carried.response) ? carried.response : undefined;
  for (const payload of [response?.error, carried.error, carried]) {
    if (!isRecord(payload)) continue;
    const code = typeof payload.code === "string" ? payload.code : payload.type;
    if (typeof code !== "string" || !QUOTA_CODES.has(code)) continue;
    const resetsAt = payload.resets_at;
    return availability.observeChatGptQuotaExhausted(candidate, typeof resetsAt === "number" ? resetsAt : undefined);
  }
  return undefined;
}
