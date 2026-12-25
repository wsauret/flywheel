/** The provider outage (service-row) coordination between processes: what one
 *  process's outage record means to another, how the fleet's one recheck is
 *  arbitrated, and how a sole source publishes an unfenced recovery. The
 *  quota-window coordination lives in
 *  `provider-availability-authority.test.ts`. */

import { describe, expect, test } from "bun:test";
import {
  type AvailabilityAuthority,
  AvailabilityCorruptError,
  type AvailabilityKey,
} from "../../../../../../src/infra/providers/llm/access/availability-store.js";
import { harness, NOW_MS, OUTAGE_HOLD_MS, OUTAGE_MEMORY_MS, SAFE_RECHECK_MS, availabilityFixtures, subscription } from "../_provider-availability-harness.js";

const { tempDbFile, createAuthority: createAvailabilityAuthority } = availabilityFixtures();

describe("provider outage coordination on the service row", () => {
  const ACCOUNT = subscription("openai_api", "account-one");
  const SERVICE_KEY: AvailabilityKey = { scope: "provider", provider: "openai_api", window: "service" };

  test("after the bound one process wins the recheck, the other holds back, and the fenced live commit returns the fleet", async () => {
    const dbFile = tempDbFile();
    const first = harness([], createAvailabilityAuthority({ dbFile }), [ACCOUNT]);
    first.availability.markUnreachable("openai_api");
    const second = harness([], createAvailabilityAuthority({ dbFile }), [ACCOUNT]);
    second.availability.refreshProjection();
    expect(second.availability.serviceStanding("openai_api")).toEqual({
      kind: "suppressed",
      exhaustion: { exhaustedAtMs: NOW_MS, resetsAtMs: NOW_MS + OUTAGE_HOLD_MS, hold: { kind: "recheck" } },
    });
    expect(second.availability.genericQuotaStanding(ACCOUNT)).toEqual({ kind: "live" });

    first.advance(OUTAGE_HOLD_MS + 1);
    second.advance(OUTAGE_HOLD_MS + 1);
    expect(first.availability.serviceStanding("openai_api")).toEqual({ kind: "probe_due" });
    const probe = first.availability.claimServiceProbe("openai_api");
    expect(probe).toMatchObject({ window: "service" });
    if (probe === undefined) throw new Error("expected the claim to win");

    second.availability.refreshProjection();
    expect(second.availability.claimServiceProbe("openai_api")).toBeUndefined();
    const pending = second.availability.serviceStanding("openai_api");
    if (pending.kind !== "recheck_pending") throw new Error("expected pending recheck");

    first.availability.markReachable("openai_api");
    await second.availability.waitForChange(pending, new AbortController().signal);
    expect(second.availability.serviceStanding("openai_api")).toEqual({ kind: "live" });
  });

  test("an outage record the authority refuses never blocks the fallback: markUnreachable keeps the fact in memory", () => {
    const failing = new AvailabilityCorruptError({ message: "corrupt", at: "test", reason: "corrupt" });
    const dbFile = tempDbFile();
    const authority = createAvailabilityAuthority({ dbFile });
    const broken: AvailabilityAuthority = {
      ...authority,
      commit: () => { throw failing },
    };
    const { availability } = harness([], broken, [ACCOUNT]);

    expect(() => availability.markUnreachable("openai_api")).not.toThrow();
    // This process still routes around the outage on its own word.
    expect(availability.serviceStanding("openai_api").kind).toBe("suppressed");
  });

  test("outage backoff resets after unfenced recovery or expiry of outage memory", () => {
    const dbFile = tempDbFile();
    const { availability, advance } = harness([], createAvailabilityAuthority({ dbFile }), [ACCOUNT]);
    const resetsAt = (): number | undefined => {
      const standing = availability.serviceStanding("openai_api");
      return standing.kind === "suppressed" ? standing.exhaustion.resetsAtMs : undefined;
    };

    // One spent candidate is one mark, and a first mark costs the fleet a minute.
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(NOW_MS + OUTAGE_HOLD_MS);

    // A second mark inside the hold, from a chat that met the same outage,
    // moves nothing, so many failing chats never keep the hold from ending.
    advance(10_000);
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(NOW_MS + OUTAGE_HOLD_MS);

    // Each failed recheck doubles the hold, up to the safe recheck bound.
    advance(OUTAGE_HOLD_MS - 10_000 + 1);
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(NOW_MS + OUTAGE_HOLD_MS + 1 + 2 * OUTAGE_HOLD_MS);
    advance(2 * OUTAGE_HOLD_MS + 1);
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(NOW_MS + 3 * OUTAGE_HOLD_MS + 2 + 4 * OUTAGE_HOLD_MS);
    advance(4 * OUTAGE_HOLD_MS + 1);
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(NOW_MS + 7 * OUTAGE_HOLD_MS + 3 + SAFE_RECHECK_MS);

    // A recovery ends the escalation: the next outage starts short again.
    availability.markReachable("openai_api");
    expect(availability.serviceStanding("openai_api")).toEqual({ kind: "live" });
    const peer = createAvailabilityAuthority({ dbFile });
    const second = harness([], peer, [ACCOUNT]);
    second.availability.refreshProjection();
    expect(second.availability.serviceStanding("openai_api")).toEqual({ kind: "live" });
    expect(peer.snapshotFor([SERVICE_KEY]).rows[0]).toMatchObject({ state: "live", source: "provider-recovered" });

    advance(1_000);
    availability.markUnreachable("openai_api");
    const nextReset = NOW_MS + 1_000 + 8 * OUTAGE_HOLD_MS + 3;
    expect(resetsAt()).toBe(nextReset);

    advance(OUTAGE_HOLD_MS + OUTAGE_MEMORY_MS + 1);
    availability.markUnreachable("openai_api");
    expect(resetsAt()).toBe(nextReset + OUTAGE_MEMORY_MS + 1 + OUTAGE_HOLD_MS);
  });

  test("a rate limit holds one account in every process, grows only while it lasts, and ends at a stated time", () => {
    const OTHER = subscription("openai_api", "account-two");
    const dbFile = tempDbFile();
    const first = harness([], createAvailabilityAuthority({ dbFile }), [ACCOUNT, OTHER]);
    const { availability, advance } = first;
    availability.refreshProjection();
    availability.markRateLimited(ACCOUNT);
    expect(availability.rateLimit(ACCOUNT)).toEqual({ exhaustedAtMs: NOW_MS, resetsAtMs: NOW_MS + OUTAGE_HOLD_MS, hold: { kind: "rate_limit" } });
    expect(availability.rateLimit(OTHER)).toBeUndefined();
    expect(availability.serviceStanding("openai_api")).toEqual({ kind: "live" });
    expect(availability.genericQuotaStanding(ACCOUNT)).toEqual({ kind: "live" });
    const second = harness([], createAvailabilityAuthority({ dbFile }), [ACCOUNT]);
    second.availability.refreshProjection();
    expect(second.availability.rateLimit(ACCOUNT)?.resetsAtMs).toBe(NOW_MS + OUTAGE_HOLD_MS);

    // Inside the hold, neither a further failure nor a served request moves it.
    advance(10_000);
    availability.markRateLimited(ACCOUNT, NOW_MS + 600_000);
    availability.markServed(ACCOUNT);
    expect(availability.rateLimit(ACCOUNT)?.resetsAtMs).toBe(NOW_MS + OUTAGE_HOLD_MS);

    // The same limit met again after the hold doubles it.
    advance(OUTAGE_HOLD_MS - 10_000);
    expect(availability.rateLimit(ACCOUNT)).toBeUndefined();
    availability.markRateLimited(ACCOUNT);
    expect(availability.rateLimit(ACCOUNT)?.resetsAtMs).toBe(NOW_MS + 3 * OUTAGE_HOLD_MS);

    // A request that the account served after the hold ends the growth.
    advance(2 * OUTAGE_HOLD_MS);
    availability.markServed(ACCOUNT);
    availability.markRateLimited(ACCOUNT);
    expect(availability.rateLimit(ACCOUNT)?.resetsAtMs).toBe(NOW_MS + 4 * OUTAGE_HOLD_MS);

    advance(OUTAGE_HOLD_MS);
    availability.markRateLimited(ACCOUNT, NOW_MS + 4 * OUTAGE_HOLD_MS + 150_000);
    expect(availability.rateLimit(ACCOUNT)?.resetsAtMs).toBe(NOW_MS + 4 * OUTAGE_HOLD_MS + 150_000);
  });
});
