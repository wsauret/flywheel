import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSubscriptionUsageStore,
  type SubscriptionUsageAccount,
} from "../../../src/infra/providers/llm/usage/subscription-usage-store.js";
import type { SubscriptionUsageOutcome, SubscriptionUsageReport } from "../../../src/infra/providers/llm/usage/subscription-usage.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const account: SubscriptionUsageAccount = { providerId: "github_copilot", instanceId: "account-a", identity: "example-user" };

function success(observedAtMs: number, remaining: number): Extract<SubscriptionUsageOutcome, { kind: "success" }> {
  const report: SubscriptionUsageReport = {
    providerId: account.providerId,
    instanceId: account.instanceId,
    identity: account.identity ?? "",
    providerStatus: "ok",
    observedAtMs,
    metrics: [{ metricKey: "premium_interactions", label: "Premium interactions", scope: { kind: "account" }, rank: 0, timing: { kind: "unavailable" }, remaining: { kind: "count", value: remaining, unit: "interactions", provenance: "provider", precision: "exact" }, limit: { kind: "count", value: 100, unit: "interactions", provenance: "provider", precision: "exact" }, usedFraction: 1 - remaining / 100 }],
  };
  return { kind: "success", report };
}

describe("profile-local subscription usage coordination", () => {
  test("joins same-process refreshes and performs one provider read", async () => {
    const root = mkdtempSync(join(tmpdir(), "subscription-usage-join-"));
    roots.push(root);
    let reads = 0;
    const nowMs = 1_700_000_000_000;
    const store = createSubscriptionUsageStore({ profileDir: root, now: () => nowMs });
    try {
      const first = store.fetch(account, async () => {
        reads += 1;
        return success(nowMs, 40);
      }, { forceRefresh: true });
      const joined = store.fetch(account, async () => {
        reads += 1;
        return success(nowMs + 1, 30);
      }, { forceRefresh: true });

      const [snapshot, shared] = await Promise.all([first, joined]);
      expect(reads).toBe(1);
      expect(snapshot).toMatchObject({ readerGeneration: 1, metrics: [{ remaining: { value: 40 } }] });
      expect(shared).toEqual(snapshot);
      expect(store.current(account)).toEqual(snapshot);
    } finally {
      store.dispose();
    }
  });

  test("applies the same monotonic comparison to direct and leased writes", () => {
    const root = mkdtempSync(join(tmpdir(), "subscription-usage-monotonic-"));
    roots.push(root);
    const nowMs = 1_700_000_000_000;
    const store = createSubscriptionUsageStore({ profileDir: root, now: () => nowMs });
    const key = store.accountKey(account);
    expect(store.record(success(nowMs, 40).report).kind).toBe("committed");
    const revision = store.revision();

    const olderLease = store.claimFetch(key, { nowMs, leaseMs: 100 });
    if (olderLease.kind !== "won") throw new Error("older lease did not win");
    expect(store.completeFetch(olderLease.lease, success(nowMs - 1, 30)).kind).toBe("unchanged");
    expect(store.revision()).toBe(revision);

    const conflictLease = store.claimFetch(key, { nowMs, leaseMs: 100 });
    if (conflictLease.kind !== "won") throw new Error("conflict lease did not win");
    expect(store.completeFetch(conflictLease.lease, success(nowMs, 30)).kind).toBe("conflict");
    expect(store.revision()).toBe(revision);
    expect(store.current(key)?.metrics[0]?.remaining?.value).toBe(40);
    store.dispose();
  });

  test("a displaced reader cannot publish and adopts the replacement's committed generation", async () => {
    const root = mkdtempSync(join(tmpdir(), "subscription-usage-fence-"));
    roots.push(root);
    let nowMs = 1_700_000_000_000;
    const first = createSubscriptionUsageStore({ profileDir: root, now: () => nowMs, freshnessMs: 0 });
    const second = createSubscriptionUsageStore({ profileDir: root, now: () => nowMs, freshnessMs: 0 });
    try {
      const key = first.accountKey(account);
      const lease = first.claimFetch(key, { nowMs, leaseMs: 5 });
      if (lease.kind !== "won") throw new Error("first claim did not win");

      nowMs += 6;
      const replacement = second.claimFetch(key, { nowMs, leaseMs: 1_000 });
      if (replacement.kind !== "won") throw new Error("replacement claim did not win");
      expect(first.completeFetch(lease.lease, success(nowMs, 1)).kind).toBe("rejected");

      const waiting = first.acquireFetch(key, { deadlineMs: nowMs + 1_000 });
      expect(second.completeFetch(replacement.lease, success(nowMs, 40)).kind).toBe("committed");
      expect(await waiting).toBeUndefined();
      expect(first.current(key)).toMatchObject({ readerGeneration: 2, metrics: [{ remaining: { value: 40 } }] });
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  test("threshold alerts are fenced across success, release, expiry, and retry", () => {
    const root = mkdtempSync(join(tmpdir(), "subscription-usage-alert-flow-"));
    roots.push(root);
    let nowMs = 1_700_000_000_000;
    const store = createSubscriptionUsageStore({ profileDir: root, now: () => nowMs });
    store.recordOutcome(success(nowMs, 30), [75]);
    store.recordOutcome(success(++nowMs, 10), [75]);
    const firstAlert = store.alerts(account)[0];
    expect(firstAlert?.threshold).toBe(75);
    if (!firstAlert) throw new Error("threshold alert was not committed");

    const delivered = store.claimAlert({ alertId: firstAlert.id, projectRoot: "/project-a", nowMs, leaseMs: 10, owner: "runtime" });
    expect(delivered.kind).toBe("won");
    if (delivered.kind !== "won") throw new Error("alert claim did not win");
    expect(store.completeAlert({ alertId: firstAlert.id, fence: delivered.alert.fence, owner: "runtime", nowMs })).toBe(true);
    expect(store.alerts(account)[0]?.state).toBe("delivered");

    store.recordOutcome(success(++nowMs, 100), [75]);
    store.recordOutcome(success(++nowMs, 10), [75]);
    const retryAlert = store.alerts(account).find((alert) => alert.state === "open");
    if (!retryAlert) throw new Error("retry alert was not committed");
    const failed = store.claimAlert({ alertId: retryAlert.id, projectRoot: "/project-a", nowMs, leaseMs: 10, owner: "runtime" });
    if (failed.kind !== "won") throw new Error("failed alert claim did not win");
    expect(store.releaseAlert({ alertId: retryAlert.id, fence: failed.alert.fence, owner: "runtime", nowMs })).toBe(true);
    expect(store.alerts(account).find((alert) => alert.id === retryAlert.id)?.state).toBe("open");

    const leased = store.claimAlert({ alertId: retryAlert.id, projectRoot: "/project-a", nowMs, leaseMs: 5, owner: "first-runtime" });
    if (leased.kind !== "won") throw new Error("leased alert claim did not win");
    nowMs += 6;
    const reclaimed = store.claimAlert({ alertId: retryAlert.id, projectRoot: "/project-a", nowMs, leaseMs: 10, owner: "second-runtime" });
    expect(reclaimed.kind).toBe("won");
    if (reclaimed.kind !== "won") throw new Error("expired alert was not reclaimed");
    expect(reclaimed.alert.fence).toBeGreaterThan(leased.alert.fence);
    expect(store.completeAlert({ alertId: retryAlert.id, fence: leased.alert.fence, owner: "first-runtime", nowMs })).toBe(false);
    expect(store.completeAlert({ alertId: retryAlert.id, fence: reclaimed.alert.fence, owner: "second-runtime", nowMs })).toBe(true);
    expect(store.claimAlert({ alertId: retryAlert.id, projectRoot: "/project-b", nowMs: nowMs + 20, owner: "other-project" }).kind).toBe("lost");
    store.dispose();
  });
});
