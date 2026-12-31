/** The availability owner against a durable, account-scoped authority: what
 *  two clients of one process read under two account bindings, what two
 *  processes on one account read from each other, and what each of them is
 *  allowed to conclude when the authority cannot be reached. The Copilot
 *  meter lease two processes contend for is in
 *  `provider-availability-copilot-coordination.test.ts`. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DebugLog, type DebugLogRecordInput } from "../../../../../../src/infra/diagnostics/debug-log.js";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import type { SubscriptionUsageMetric } from "../../../../../../src/infra/providers/llm/usage/subscription-usage.js";
import { accessProviderCandidateKey, type AccessProviderCandidate } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import {
  type AvailabilityAuthority,
  AvailabilityCorruptError,
  type AvailabilityKey,
  type AvailabilityObservation,
} from "../../../../../../src/infra/providers/llm/access/availability-store.js";
import {
  disposeSharedProviderAvailability,
  getSharedProviderAvailability,
} from "../../../../../../src/orchestration/agent-runtime/llm/routing/shared-provider-availability.js";
import { QuotaCoordinationError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js";
import {
  harness,
  NOW_MS,
  SAFE_RECHECK_MS,
  singleton,
  subscription,
  availabilityFixtures,
} from "../_provider-availability-harness.js";
import { CHATGPT_RATE_LIMIT_HEADER_PREFIX } from "../../../../../../src/infra/providers/auth/openai/openai-auth-types.js";

const { tempDbFile, createAuthority: createAvailabilityAuthority } = availabilityFixtures();

/** Every row one account can hold. The authority reads by key, so a test that
 *  asserts what another process would see names the accounts it wrote. */
function rowsFor(authority: AvailabilityAuthority, ...instanceIds: readonly string[]) {
  const keys: AvailabilityKey[] = instanceIds.flatMap((instanceId) => [
    { scope: "account", profileId: "default", provider: "openai_api", candidateKey: accessProviderCandidateKey(subscription("openai_api", instanceId)), window: "account" },
    { scope: "account", profileId: "default", provider: "github_copilot", candidateKey: accessProviderCandidateKey(subscription("github_copilot", instanceId)), window: "account" },
    { scope: "account", profileId: "default", provider: "chatgpt", candidateKey: accessProviderCandidateKey(subscription("chatgpt", instanceId)), window: "primary" },
    { scope: "account", profileId: "default", provider: "chatgpt", candidateKey: accessProviderCandidateKey(subscription("chatgpt", instanceId)), window: "secondary" },
  ]);
  return authority.snapshotFor(keys).rows;
}
type AccountObservation = Extract<AvailabilityObservation, { readonly scope: "account" }>;

describe("durable availability authority", () => {
  const FUTURE_RESET_MS = NOW_MS + 86_400_000;
  const PAST_RESET_MS = 900_000;
  const SUBJECT = "account-one";
  const OTHER_SUBJECT = "account-two";
  const OPENAI = subscription("openai_api", SUBJECT);
  const OTHER_OPENAI = subscription("openai_api", OTHER_SUBJECT);
  const CHATGPT = subscription("chatgpt", SUBJECT);
  const GOOGLE = subscription("google_api", SUBJECT);

  /** A file-backed authority holding the given rows, plus a second handle on
   *  the same file for the other process in a test. */
  function seeded(rows: Array<Omit<AccountObservation, "readGeneration">>) {
    const dbFile = tempDbFile();
    const other = createAvailabilityAuthority({ dbFile });
    for (const row of rows) other.commit({ ...row, readGeneration: 0 });
    return { authority: createAvailabilityAuthority({ dbFile }), other };
  }

  /** Authority double that records commits, and can fail every call the way a
   *  contended or corrupt database does. */
  function recordingAuthority(failWith?: Error) {
    const commits: AvailabilityObservation[] = [];
    const authority: AvailabilityAuthority = {
      snapshotFor: () => {
        if (failWith) throw failWith;
        return { incarnation: "test", revision: commits.length, rows: [] };
      },
      snapshotForAccount: () => {
        if (failWith) throw failWith;
        return { incarnation: "test", revision: commits.length, rows: [] };
      },
      revision: () => {
        if (failWith) throw failWith;
        return commits.length;
      },
      commit: (observation) => {
        commits.push(observation);
        if (failWith) throw failWith;
        return {
          kind: "committed",
          row: { ...observation, generation: observation.readGeneration + 1, fence: observation.fence ?? 0, leaseExpiresAtMs: 0 },
        };
      },
      claimProbe: (claim) => {
        if (failWith) throw failWith;
        return {
          kind: "won",
          row: {
            ...claim,
            state: "probe_due",
            generation: 0,
            observedAtMs: claim.nowMs,
            source: "probe-lease",
            fence: 1,
            leaseExpiresAtMs: claim.nowMs + claim.leaseMs,
          },
          revision: commits.length,
        };
      },
      renewProbe: () => {
        if (failWith) throw failWith;
        return true;
      },
      releaseProbe: () => {
        if (failWith) throw failWith;
      },
      dispose: () => Promise.resolve(),
    };
    return { authority, commits };
  }

  const exhaustedRow = (overrides: Partial<Omit<AccountObservation, "readGeneration">>): Omit<AccountObservation, "readGeneration"> => {
    const provider = overrides.provider ?? "openai_api";
    return {
      scope: "account",
      profileId: overrides.profileId ?? "default",
      provider,
      candidateKey: overrides.candidateKey ?? accessProviderCandidateKey(subscription(provider, SUBJECT)),
      window: "account",
      state: "exhausted",
      observedAtMs: 500_000,
      resetsAtMs: FUTURE_RESET_MS,
      source: "terminal-quota-error",
      ...overrides,
    };
  };

  test("stored suppressions whose reset or safe recheck has passed leave the provider available", () => {
    const { authority } = seeded([
      exhaustedRow({ resetsAtMs: PAST_RESET_MS }),
      exhaustedRow({ provider: "chatgpt", window: "primary", resetsAtMs: undefined, nextProbeAtMs: PAST_RESET_MS }),
    ]);
    const { availability } = harness([], authority, [subscription("openai_api", SUBJECT), subscription("chatgpt", SUBJECT)]);

    availability.refreshProjection();

    expect(availability.quotaExhaustion(OPENAI)).toBeUndefined();
    expect(availability.chatGptStanding(CHATGPT)).toEqual({ kind: "probe_due" });
  });

  test("two accounts active at once read and commit only under their own key", () => {
    const { authority, other } = seeded([
      exhaustedRow({}),
      exhaustedRow({ candidateKey: accessProviderCandidateKey(OTHER_OPENAI), state: "live", resetsAtMs: undefined }),
    ]);
    const { owner } = harness([], authority);
    // Two clients of one process, authenticated as two accounts.
    const one = owner.forCandidates("default", [OPENAI]);
    const two = owner.forCandidates("default", [subscription("openai_api", OTHER_SUBJECT)]);

    one.refreshProjection();
    two.refreshProjection();
    expect(one.quotaExhaustion(OPENAI)).toEqual({ exhaustedAtMs: 500_000, resetsAtMs: FUTURE_RESET_MS, hold: { kind: "usage_limit", stated: true } });
    expect(two.quotaExhaustion(OTHER_OPENAI)).toBeUndefined();

    // A suppression the second account hits never holds the first one back.
    two.markQuotaExhausted(OTHER_OPENAI, FUTURE_RESET_MS + 1_000);

    expect(one.quotaExhaustion(OPENAI)?.resetsAtMs).toBe(FUTURE_RESET_MS);
    expect(two.quotaExhaustion(OTHER_OPENAI)?.resetsAtMs).toBe(FUTURE_RESET_MS + 1_000);
    expect(rowsFor(other, SUBJECT, OTHER_SUBJECT)).toEqual([
      expect.objectContaining({ candidateKey: accessProviderCandidateKey(OPENAI), resetsAtMs: FUTURE_RESET_MS }),
      expect.objectContaining({ candidateKey: accessProviderCandidateKey(OTHER_OPENAI), resetsAtMs: FUTURE_RESET_MS + 1_000 }),
    ]);
  });


  test("leaving exhaustion records a live version of the row rather than deleting it", () => {
    const { authority, other } = seeded([]);
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    const busyHeaders = new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "50",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-reset-at`]: "1704069000",
    });
    const exhaustedHeaders = new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "100",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-reset-at`]: "1704069000",
    });

    availability.observeChatGptRateHeaders(CHATGPT, exhaustedHeaders);
    availability.observeChatGptRateHeaders(CHATGPT, busyHeaders);

    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({
      provider: "chatgpt",
      window: "primary",
      state: "live",
      generation: 2,
    })]);
  });

  test("a fresher usage report reopens the window the headers closed; an older one says nothing", () => {
    const { authority, other } = seeded([]);
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    const primary = (usedFraction: number) => [{ metricKey: "primary_window", label: "Primary window", scope: { kind: "account" as const }, rank: 0, usedFraction, timing: { kind: "exact" as const, startMs: NOW_MS - 1_000, endMs: FUTURE_RESET_MS } }];
    availability.observeChatGptRateHeaders(CHATGPT, new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "100",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-reset-at`]: String(Math.floor(FUTURE_RESET_MS / 1000)),
    }));
    expect(availability.chatGptStanding(CHATGPT).kind).toBe("suppressed");

    availability.observeUsage(CHATGPT, primary(1), NOW_MS - 1);
    expect(availability.chatGptStanding(CHATGPT).kind).toBe("suppressed");

    availability.observeUsage(CHATGPT, primary(0), NOW_MS + 1);
    expect(availability.chatGptStanding(CHATGPT).kind).toBe("live");
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({ window: "primary", state: "live", source: "chatgpt-usage-report", observedAtMs: NOW_MS + 1 })]);

    availability.observeUsage(CHATGPT, primary(1), NOW_MS);
    expect(availability.chatGptStanding(CHATGPT).kind).toBe("live");
  });

  test("the first observation of a window is committed once; restating it commits nothing", () => {
    const { authority, commits } = recordingAuthority();
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    const busyHeaders = new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "50",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-reset-at`]: "1704069000",
    });
    const exhaustedHeaders = new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "100",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-reset-at`]: "1704069000",
    });

    availability.observeChatGptRateHeaders(CHATGPT, busyHeaders);
    availability.observeChatGptRateHeaders(CHATGPT, busyHeaders);
    availability.observeChatGptRateHeaders(CHATGPT, busyHeaders);
    expect(commits).toEqual([expect.objectContaining({ window: "primary", state: "live", readGeneration: 0 })]);

    availability.observeChatGptRateHeaders(CHATGPT, exhaustedHeaders);
    availability.observeChatGptRateHeaders(CHATGPT, exhaustedHeaders);
    expect(commits.slice(1)).toEqual([{
      provider: "chatgpt",
      scope: "account",
      profileId: "default",
      candidateKey: accessProviderCandidateKey(CHATGPT),
      window: "primary",
      state: "exhausted",
      resetsAtMs: 1_704_069_000_000,
      observedAtMs: NOW_MS,
      source: "chatgpt-rate-headers",
      readGeneration: 1,
    }]);

    availability.observeChatGptRateHeaders(CHATGPT, busyHeaders);
    expect(commits).toHaveLength(3);
    expect(commits[2]).toMatchObject({ state: "live", readGeneration: 2 });
  });

  test("a rejected commit adopts the row another process committed", () => {
    const { authority, other } = seeded([]);
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);

    // The other process suppresses the window while this one is mid-request.
    other.commit({ ...exhaustedRow({ provider: "chatgpt", window: "primary" }), readGeneration: 0 });
    availability.observeChatGptRateHeaders(CHATGPT, new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "50",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "300",
    }));

    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({
      kind: "suppressed",
      exhaustion: { resetsAtMs: FUTURE_RESET_MS },
    });
  });

  test("one probe per fleet rechecks an expired generic suppression, and its live commit returns every owner", async () => {
    const { authority, other } = seeded([]);
    const a = harness([], authority, [subscription("openai_api", SUBJECT)]);
    const b = harness([], other, [subscription("openai_api", SUBJECT)]);
    a.availability.markQuotaExhausted(OPENAI);
    b.availability.refreshProjection();
    expect(b.availability.genericQuotaStanding(OPENAI).kind).toBe("suppressed");

    // Past the bound, the recheck belongs to exactly one request.
    a.advance(SAFE_RECHECK_MS + 1);
    b.advance(SAFE_RECHECK_MS + 1);
    expect(a.availability.genericQuotaStanding(OPENAI).kind).toBe("probe_due");
    const probe = a.availability.claimQuotaProbe(OPENAI);
    if (probe === undefined) throw new Error("expected the first claim to win");

    // The loser's claim exposes the lease deadline and authority revision that
    // its transaction observed.
    expect(b.availability.claimQuotaProbe(OPENAI)).toBeUndefined();
    const pending = b.availability.genericQuotaStanding(OPENAI);
    expect(pending).toEqual({
      kind: "recheck_pending",
      untilMs: expect.any(Number),
      revision: 1,
    });
    if (pending.kind !== "recheck_pending") throw new Error("expected pending recheck");

    // The winner's admission commits live, and one commit returns the fleet.
    a.availability.markQuotaLive(OPENAI, probe);
    await b.availability.waitForChange(pending, new AbortController().signal);
    expect(b.availability.genericQuotaStanding(OPENAI)).toEqual({ kind: "live" });
  });

  test("a served recheck leaves the account spent when a stop marked it after the claim, and the recheck after that reset makes it live", () => {
    const claude = subscription("claude_agent_sdk", SUBJECT);
    const { authority, other } = seeded([]);
    const a = harness([], authority, [claude]);
    const b = harness([], other, [claude]);
    a.availability.markQuotaExhausted(claude);
    a.advance(SAFE_RECHECK_MS + 1);
    b.advance(SAFE_RECHECK_MS + 1);
    const probe = a.availability.claimQuotaProbe(claude);
    if (probe === undefined) throw new Error("expected the first claim to win");

    // The Claude engine reports extra usage for the response while the request that it served still settles its audit.
    a.availability.markExtraUsageStop(claude, FUTURE_RESET_MS);
    expect(a.availability.markQuotaLive(claude, probe)).toBe(false);
    a.availability.releaseQuotaProbe(claude, probe);
    b.availability.refreshProjection();
    for (const { availability } of [a, b]) expect(availability.genericQuotaStanding(claude)).toMatchObject({ kind: "suppressed", exhaustion: { resetsAtMs: FUTURE_RESET_MS } });

    a.advance(FUTURE_RESET_MS);
    const afterReset = a.availability.claimQuotaProbe(claude);
    if (afterReset === undefined) throw new Error("expected the recheck after the reset to win");
    expect(a.availability.markQuotaLive(claude, afterReset)).toBe(true);
    expect(a.availability.genericQuotaStanding(claude)).toEqual({ kind: "live" });
  });

  test("a released probe admits the next claimant without waiting the lease out", () => {
    const { authority, other } = seeded([]);
    const a = harness([], authority, [subscription("openai_api", SUBJECT)]);
    const b = harness([], other, [subscription("openai_api", SUBJECT)]);
    a.availability.markQuotaExhausted(OPENAI);
    a.advance(SAFE_RECHECK_MS + 1);
    b.advance(SAFE_RECHECK_MS + 1);

    const probe = a.availability.claimQuotaProbe(OPENAI);
    if (probe === undefined) throw new Error("expected the first claim to win");
    // The probe request died on something that said nothing about quota.
    a.availability.releaseQuotaProbe(OPENAI, probe);

    expect(b.availability.claimQuotaProbe(OPENAI)?.fence).toBeGreaterThan(probe.fence);
  });

  test("a singleton candidate coordinates under its canonical candidate key", () => {
    const { authority, other } = seeded([]);
    const candidate = singleton("openai_api");
    const { availability } = harness([], authority, [candidate]);

    availability.markQuotaExhausted(candidate, FUTURE_RESET_MS);

    expect(availability.quotaExhaustion(candidate)?.resetsAtMs).toBe(FUTURE_RESET_MS);
    expect(other.snapshotFor([{ scope: "account", profileId: "default", provider: "openai_api", candidateKey: accessProviderCandidateKey(candidate), window: "account" }]).rows)
      .toEqual([expect.objectContaining({ candidateKey: accessProviderCandidateKey(candidate), state: "exhausted" })]);
  });

  test("a terminal suppression that did not reach the account blocks the fallback it would license", () => {
    const { authority } = recordingAuthority(new Error("SQLITE_BUSY: database is locked"));
    const { availability } = harness([], authority, [subscription("openai_api", SUBJECT)]);

    // Every other process still believes this account can serve, so serving
    // the request from a second account is not this process's call to make.
    expect(() => { availability.markQuotaExhausted(OPENAI, FUTURE_RESET_MS) })
      .toThrow(QuotaCoordinationError);

    // The observation still stands here: this process does not retry a
    // provider it just watched run out.
    expect(availability.quotaExhaustion(OPENAI))
      .toEqual({ exhaustedAtMs: NOW_MS, resetsAtMs: FUTURE_RESET_MS, hold: { kind: "usage_limit", stated: true } });
  });

  test("a suppression the account rejected to a newer live row lands on the re-offer", () => {
    const { authority, other } = seeded([]);
    const { availability } = harness([], authority, [subscription("openai_api", SUBJECT)]);
    availability.markQuotaExhausted(OPENAI, FUTURE_RESET_MS);

    // Another process observed the account live after this one read it, so
    // this owner's suppression is decided on a generation that has moved. The
    // terminal failure behind it was observed after that live row in provider
    // time, so the re-offer at the adopted generation is the account's newest
    // fact, not a stale conclusion.
    other.commit({ ...exhaustedRow({ state: "live", resetsAtMs: undefined }), readGeneration: 1 });

    availability.markQuotaExhausted(OPENAI, FUTURE_RESET_MS + 1_000);
    expect(availability.quotaExhaustion(OPENAI))
      .toEqual({ exhaustedAtMs: NOW_MS, resetsAtMs: FUTURE_RESET_MS + 1_000, hold: { kind: "usage_limit", stated: true } });
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({
      provider: "openai_api",
      state: "exhausted",
      generation: 3,
    })]);
  });

  test("a terminal ChatGPT frame that did not reach the account blocks the fallback it would license", () => {
    const { authority } = recordingAuthority(new Error("SQLITE_BUSY: database is locked"));
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);

    expect(() => { availability.observeChatGptQuotaExhausted(CHATGPT, undefined) })
      .toThrow(QuotaCoordinationError);
    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({ kind: "suppressed" });
  });

  test("a terminal ChatGPT frame the account rejected to a live window lands on the re-offer", () => {
    const { authority, other } = seeded([exhaustedRow({ provider: "chatgpt", window: "primary" })]);
    const { availability } = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    availability.refreshProjection();

    other.commit({ ...exhaustedRow({ provider: "chatgpt", window: "primary", state: "live", resetsAtMs: undefined }), readGeneration: 1 });

    availability.observeChatGptQuotaExhausted(CHATGPT, FUTURE_RESET_MS / 1000 + 60);
    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({ kind: "suppressed" });
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({
      provider: "chatgpt",
      window: "primary",
      state: "exhausted",
      generation: 3,
    })]);
  });

  test("an availability read the authority refused stops the request before it is routed", () => {
    const { authority } = recordingAuthority(new Error("SQLITE_BUSY: database is locked"));
    const bound = harness([], authority, [subscription("openai_api", SUBJECT)]);
    const unbound = harness([], authority);

    // The candidates this request would filter cannot be judged at all, and
    // provider I/O on a stale projection spends what other processes meter.
    expect(() => { bound.availability.refreshProjection() }).toThrow(QuotaCoordinationError);
    // A binding that names no account coordinates with nobody, so the same
    // failure costs it nothing.
    expect(() => { unbound.availability.refreshProjection() }).not.toThrow();
  });

  test("a claim failure is a coordination error, not pending state", () => {
    const { authority } = recordingAuthority(new Error("SQLITE_BUSY: database is locked"));
    const { availability } = harness([], authority, [subscription("openai_api", SUBJECT)]);

    expect(() => availability.claimQuotaProbe(OPENAI)).toThrow(QuotaCoordinationError);
    expect(availability.genericQuotaStanding(OPENAI)).toEqual({ kind: "live" });
  });


  test("missing headers preserve suppression but an explicit zero-minute window reopens it for other owners", () => {
    const { authority, other } = seeded([exhaustedRow({ provider: "chatgpt", window: "primary" })]);
    const a = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    const b = harness([], other, [subscription("chatgpt", SUBJECT)]);
    a.availability.refreshProjection();
    b.availability.refreshProjection();
    expect(b.availability.chatGptStanding(CHATGPT)).toMatchObject({ kind: "suppressed", exhaustion: { resetsAtMs: FUTURE_RESET_MS } });

    a.availability.observeChatGptRateHeaders(CHATGPT, new Headers({ "content-type": "application/json" }));
    expect(a.availability.chatGptStanding(CHATGPT)).toMatchObject({ kind: "suppressed" });
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({ state: "exhausted", generation: 1 })]);

    // The backend states the window is zero minutes long: it holds the account
    // back no longer, which every other owner must be able to read.
    a.availability.observeChatGptRateHeaders(CHATGPT, new Headers({
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-used-percent`]: "100",
      [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-primary-window-minutes`]: "0",
    }));
    const nextRequest = harness([], other, [subscription("chatgpt", SUBJECT)]).availability;
    nextRequest.refreshProjection();

    expect(a.availability.chatGptStanding(CHATGPT)).toEqual({ kind: "live" });
    expect(nextRequest.chatGptStanding(CHATGPT)).toEqual({ kind: "live" });
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({ window: "primary", state: "live", generation: 2 })]);
  });

  test("confirmed corruption fails closed: the owner stops using the authority and never rebuilds it", () => {
    const corrupt = new AvailabilityCorruptError({
      message: "corrupt",
      at: "reading the availability authority",
      reason: "database disk image is malformed",
    });
    const { authority, commits } = recordingAuthority(corrupt);
    const { availability } = harness([], authority, [subscription("openai_api", SUBJECT), subscription("google_api", SUBJECT)]);

    expect(() => { availability.markQuotaExhausted(OPENAI, FUTURE_RESET_MS) })
      .toThrow(QuotaCoordinationError);
    // The second suppression finds the authority already given up on.
    expect(() => { availability.markQuotaExhausted(GOOGLE, FUTURE_RESET_MS) })
      .toThrow(QuotaCoordinationError);

    expect(commits).toEqual([expect.objectContaining({ provider: "openai_api" })]);
    expect(availability.quotaExhaustion(OPENAI)?.resetsAtMs).toBe(FUTURE_RESET_MS);
  });

  test("a terminal failure repeated after its safe recheck expired renews the suppression", () => {
    const { authority, other } = seeded([]);
    const h = harness([], authority, [subscription("openai_api", SUBJECT)]);
    h.availability.markQuotaExhausted(OPENAI);

    // The bound passes without the provider stating a reset, and the next
    // request finds the account still out.
    h.advance(SAFE_RECHECK_MS);
    h.availability.markQuotaExhausted(OPENAI);

    // An expired bound holds nobody back, so the repeat is news: it renews the
    // suppression rather than leave every process reading one that expired.
    expect(h.availability.quotaExhaustion(OPENAI))
      .toEqual({ exhaustedAtMs: NOW_MS + SAFE_RECHECK_MS, resetsAtMs: NOW_MS + 2 * SAFE_RECHECK_MS, hold: { kind: "usage_limit", stated: false } });
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({
      state: "exhausted",
      generation: 2,
      nextProbeAtMs: NOW_MS + 2 * SAFE_RECHECK_MS,
    })]);
  });

  test("a terminal ChatGPT frame repeated after its safe recheck expired renews the window", () => {
    const { authority, other } = seeded([]);
    const h = harness([], authority, [subscription("chatgpt", SUBJECT)]);
    h.availability.observeChatGptQuotaExhausted(CHATGPT, undefined);
    expect(h.availability.chatGptStanding(CHATGPT).kind).toBe("suppressed");
    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({ state: "exhausted", nextProbeAtMs: NOW_MS + SAFE_RECHECK_MS })]);

    h.advance(SAFE_RECHECK_MS);
    h.availability.observeChatGptQuotaExhausted(CHATGPT, undefined);

    expect(rowsFor(other, SUBJECT)).toEqual([expect.objectContaining({
      window: "primary",
      state: "exhausted",
      generation: 2,
      nextProbeAtMs: NOW_MS + 2 * SAFE_RECHECK_MS,
    })]);
  });
});

describe("the selection linearization point", () => {
  const SUBJECT = "account-one";
  const OPENAI = subscription("openai_api", SUBJECT);

  test("each binding reads only its own rows once and a new binding sees peer commits", () => {
    const dbFile = tempDbFile();
    const backing = createAvailabilityAuthority({ dbFile });
    let snapshots = 0;
    let asked: readonly AvailabilityKey[] = [];
    const counting: AvailabilityAuthority = {
      ...backing,
      snapshotFor: (keys) => {
        snapshots += 1;
        asked = keys;
        return backing.snapshotFor(keys);
      },
    };
    const { availability } = harness([], counting, [subscription("openai_api", SUBJECT)]);
    availability.refreshProjection();
    expect(snapshots).toBe(1);

    availability.refreshProjection();
    availability.refreshProjection();
    expect(snapshots).toBe(1);

    const other = createAvailabilityAuthority({ dbFile });
    for (const instanceId of [SUBJECT, "an-unrelated-account"]) {
      other.commit({
        scope: "account",
        profileId: "default",
        provider: "openai_api",
        candidateKey: accessProviderCandidateKey(subscription("openai_api", instanceId)),
        window: "account",
        state: "exhausted",
        observedAtMs: NOW_MS,
        resetsAtMs: NOW_MS + 3_600_000,
        source: "terminal-quota-error",
        readGeneration: 0,
      });
    }
    const nextRequest = harness([], counting, [OPENAI]).availability;
    nextRequest.refreshProjection();
    expect(snapshots).toBe(2);

    // The unrelated account is another client's business: this binding neither
    // queries nor decodes its row. Its own account reads its quota
    // window, its rate limit, and the provider's service row.
    expect(asked).toEqual([
      { scope: "account", profileId: "default", provider: "openai_api", candidateKey: accessProviderCandidateKey(OPENAI), window: "account" },
      { scope: "account", profileId: "default", provider: "openai_api", candidateKey: accessProviderCandidateKey(OPENAI), window: "rate-limit" },
      { scope: "provider", provider: "openai_api", window: "service" },
    ]);
    expect(nextRequest.quotaExhaustion(OPENAI)?.resetsAtMs).toBe(NOW_MS + 3_600_000);
  });
});

describe("availability owner disposal", () => {


  test("disposing the shared owner is idempotent, and a later request builds a fresh one", async () => {
    const first = getSharedProviderAvailability();
    expect(getSharedProviderAvailability()).toBe(first);

    await disposeSharedProviderAvailability();
    await disposeSharedProviderAvailability();

    expect(getSharedProviderAvailability()).not.toBe(first);
    await disposeSharedProviderAvailability();
  });
});

describe("a spent model of one account", () => {
  const CLAUDE = subscription("claude_agent_sdk", "login-a");
  const OTHER_CLAUDE = subscription("claude_agent_sdk", "login-b");
  const modelKey = (candidate: typeof CLAUDE, model: string): AvailabilityKey =>
    ({ scope: "account", profileId: "default", provider: "claude_agent_sdk", candidateKey: accessProviderCandidateKey(candidate), window: `model:${model}` });
  const records: DebugLogRecordInput[] = [];
  beforeEach(async () => {
    records.length = 0;
    await Log.init({ level: "INFO", forward: (record) => { records.push(record); } });
  });
  afterEach(async () => { await DebugLog.close(); });
  const spentRecords = () => records.filter((record) => record.type === "log.info" && typeof record.payload === "object" && record.payload !== null && "message" in record.payload && record.payload.message === "usage limit spent").map(({ payload }) => payload);
  const belowFull: SubscriptionUsageMetric[] = [{ metricKey: "seven_day", label: "Weekly", scope: { kind: "account" }, rank: 0, usedFraction: 0.3, timing: { kind: "exact", startMs: 0, endMs: NOW_MS + 86_400_000 } }];

  test("is one row of the account that every process reads with that model only, records one INFO per spent window, and reopens on a newer Usage reading below full", () => {
    const dbFile = tempDbFile();
    const writer = harness([], createAvailabilityAuthority({ dbFile }), [CLAUDE]);
    const written = writer.owner.forCandidates("default", [CLAUDE], () => ["fable"]);
    // A reset computed from a stated wait is rounded up to a whole millisecond, so every process decodes the row.
    written.markQuotaExhausted(CLAUDE, NOW_MS + 1_000.4, "fable");
    written.markQuotaExhausted(CLAUDE, NOW_MS + 1_000.4, "fable");

    const reader = harness([], createAvailabilityAuthority({ dbFile }), [CLAUDE]).owner.forCandidates("default", [CLAUDE], () => ["fable", "opus"]);
    reader.refreshProjection();
    expect(reader.genericQuotaStanding(CLAUDE, "fable")).toEqual({ kind: "suppressed", exhaustion: { exhaustedAtMs: NOW_MS, resetsAtMs: NOW_MS + 1_001, hold: { kind: "usage_limit", stated: true } } });
    expect(reader.genericQuotaStanding(CLAUDE, "opus")).toEqual({ kind: "live" });
    expect(reader.genericQuotaStanding(CLAUDE)).toEqual({ kind: "live" });
    expect(spentRecords()).toEqual([expect.objectContaining({ service: "provider-availability", provider: "claude_agent_sdk", candidateKey: accessProviderCandidateKey(CLAUDE), window: "model:fable", resetsAtMs: NOW_MS + 1_001 })]);

    // The same refusal after the reset passed is a new spent window.
    writer.advance(2_000);
    written.markQuotaExhausted(CLAUDE, NOW_MS + 90_000, "fable");
    expect(spentRecords()).toHaveLength(2);

    // A reset that no row can hold falls back to the safe recheck.
    const unbounded = writer.owner.forCandidates("default", [OTHER_CLAUDE], () => ["fable"]);
    expect(unbounded.markQuotaExhausted(OTHER_CLAUDE, Number.MAX_SAFE_INTEGER * 2, "fable").reportedResetAtMs).toBeUndefined();
    // A safe integer past the latest moment that a date holds is no reset either: every reader formats the reset.
    expect(unbounded.markQuotaExhausted(OTHER_CLAUDE, 9_000_000_000_000_000, "opus").reportedResetAtMs).toBeUndefined();
    const other = createAvailabilityAuthority({ dbFile });
    expect(other.snapshotFor([modelKey(OTHER_CLAUDE, "fable")]).rows).toEqual([expect.objectContaining({ state: "exhausted", nextProbeAtMs: NOW_MS + 2_000 + SAFE_RECHECK_MS })]);

    // An owner that never bound the model finds its row, and a reading below full taken after the mark reopens it.
    harness([], createAvailabilityAuthority({ dbFile }), [CLAUDE]).availability.observeUsage(CLAUDE, belowFull, NOW_MS + 3_000);
    expect(other.snapshotFor([modelKey(CLAUDE, "fable")]).rows).toEqual([expect.objectContaining({ state: "live", source: "usage-report" })]);
    expect(other.snapshotFor([modelKey(OTHER_CLAUDE, "fable")]).rows).toEqual([expect.objectContaining({ state: "exhausted" })]);
  });

  test("a renewed account serves again in every process, and another account's mark and an outage of the provider stay", () => {
    const dbFile = tempDbFile();
    const automatic: AccessProviderCandidate = { kind: "subscription", providerId: "claude_agent_sdk", instanceId: "login-a", spendMode: "automatic" };
    const candidates = [CLAUDE, automatic, OTHER_CLAUDE];
    const bound = () => harness([], createAvailabilityAuthority({ dbFile }), candidates).owner.forCandidates("default", candidates, () => ["fable"]);
    const marking = bound();
    marking.markExtraUsageStop(CLAUDE, NOW_MS + 86_400_000);
    marking.markQuotaExhausted(CLAUDE, NOW_MS + 86_400_000, "fable");
    marking.markRateLimited(CLAUDE);
    marking.markQuotaExhausted(automatic, NOW_MS + 86_400_000);
    marking.markQuotaExhausted(OTHER_CLAUDE, NOW_MS + 86_400_000);
    marking.markUnreachable("claude_agent_sdk");

    // The process that runs the login has bound no candidate of the account.
    harness([], createAvailabilityAuthority({ dbFile }), []).owner.renewAccount("default", { kind: "subscription", providerId: "claude_agent_sdk", instanceId: "login-a" });

    const reader = bound();
    reader.refreshProjection();
    expect(reader.genericQuotaStanding(CLAUDE, "fable")).toEqual({ kind: "live" });
    expect(reader.genericQuotaStanding(automatic)).toEqual({ kind: "live" });
    expect(reader.rateLimit(CLAUDE)).toBeUndefined();
    expect(reader.genericQuotaStanding(OTHER_CLAUDE).kind).toBe("suppressed");
    expect(reader.serviceStanding("claude_agent_sdk").kind).toBe("suppressed");
  });

  test("a model's recheck that succeeds leaves the account row's recheck to the request that claimed it", () => {
    const dbFile = tempDbFile();
    const a = harness([], createAvailabilityAuthority({ dbFile }), [CLAUDE]);
    const b = harness([], createAvailabilityAuthority({ dbFile }), [CLAUDE]);
    const fable = a.owner.forCandidates("default", [CLAUDE], () => ["fable"]);
    fable.markQuotaExhausted(CLAUDE);
    fable.markQuotaExhausted(CLAUDE, undefined, "fable");
    a.advance(SAFE_RECHECK_MS + 1);
    b.advance(SAFE_RECHECK_MS + 1);

    // An Opus request in another process claims the account row's recheck, then a Fable request claims its model's.
    const opus = b.owner.forCandidates("default", [CLAUDE]);
    opus.refreshProjection();
    const accountProbe = opus.claimQuotaProbe(CLAUDE);
    const modelProbe = fable.claimQuotaProbe(CLAUDE, "fable");
    expect([accountProbe?.window, modelProbe?.window]).toEqual(["account", "model:fable"]);
    if (accountProbe === undefined || modelProbe === undefined) return;

    expect(fable.markQuotaLive(CLAUDE, modelProbe)).toBe(true);
    const reader = createAvailabilityAuthority({ dbFile });
    const accountRow = { scope: "account", profileId: "default", provider: "claude_agent_sdk", candidateKey: accessProviderCandidateKey(CLAUDE), window: "account" } as const;
    expect(reader.snapshotFor([accountRow]).rows).toEqual([expect.objectContaining({ state: "exhausted", fence: accountProbe.fence, leaseExpiresAtMs: expect.any(Number) })]);
    expect(reader.snapshotFor([accountRow]).rows[0]?.leaseExpiresAtMs).toBeGreaterThan(0);
    // The Opus request concludes its own recheck under its lease.
    expect(opus.markQuotaLive(CLAUDE, accountProbe)).toBe(true);
    expect(reader.snapshotFor([accountRow]).rows).toEqual([expect.objectContaining({ state: "live", leaseExpiresAtMs: 0 })]);
  });
});
