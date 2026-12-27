import { expect, test } from "bun:test";
import { Redacted } from "effect";
import type { SubscriptionUsageJson, SubscriptionUsageOutcome, SubscriptionUsageReaderContext } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js";
import { createOmpPassUsageReader } from "../../../../../src/orchestration/modules/provider-omp-pass/usage-reader.js";

const CONTEXT: SubscriptionUsageReaderContext = {
  providerId: "omp_pass",
  authDir: "/auth",
  signal: new AbortController().signal,
  compareAndSetTokens: async () => false,
  account: { instanceId: "pass", identity: "person", credential: { type: "api_key", key: Redacted.make("sk-omp-secret") } },
};

function assertSuccess(outcome: SubscriptionUsageOutcome): asserts outcome is Extract<SubscriptionUsageOutcome, { kind: "success" }> {
  if (outcome.kind !== "success") throw new Error(`expected success, received ${outcome.kind}`);
}

test("reads the OMP Pass windows that the reply states and rejects a malformed one", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const read = (windows: SubscriptionUsageJson, plan: SubscriptionUsageJson = { status: "active", tier: "t1", name: "Core" }) => createOmpPassUsageReader(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return Response.json({ workspaceId: "wrk_x", plan, windows, resets: { available: 0, redeemable: 0, credits: [] } });
  }, { preconnect: fetch.preconnect }))(CONTEXT);
  const unused = { usedFraction: 0, resetsAt: null, state: "ok" };
  const rolling = { usedFraction: 0.25, resetsAt: 1_797_936_390, state: "ok" };
  const weekly = { usedFraction: 0.9, resetsAt: 1_798_523_190, state: "warning" };

  const used = await read({ rolling5h: rolling, weekly7d: weekly });
  expect(requests).toEqual([{ url: "https://cloud.stencil.so/v1/usage", authorization: "Bearer sk-omp-secret" }]);
  assertSuccess(used);
  expect(used.report).toMatchObject({ plan: "OMP Pass Core", providerStatus: "warning", spendSources: [] });
  // Both windows opened at the first request, 1797918390.
  expect(used.report.metrics).toEqual([
    { metricKey: "rolling5h", label: "5-hour limit", scope: { kind: "account" }, rank: 0, usedFraction: 0.25, providerStatus: "ok", timing: { kind: "exact", startMs: 1_797_918_390_000, endMs: 1_797_936_390_000 } },
    { metricKey: "weekly7d", label: "Weekly limit", scope: { kind: "account" }, rank: 1, usedFraction: 0.9, providerStatus: "warning", timing: { kind: "exact", startMs: 1_797_918_390_000, endMs: 1_798_523_190_000 } },
  ]);

  const fresh = await read({ rolling5h: unused, weekly7d: unused }, null);
  assertSuccess(fresh);
  expect(fresh.report).toMatchObject({ plan: "OMP Pass", providerStatus: "ok" });
  expect(fresh.report.metrics.map(({ usedFraction, timing }) => ({ usedFraction, timing }))).toEqual([{ usedFraction: 0, timing: { kind: "unavailable" } }, { usedFraction: 0, timing: { kind: "unavailable" } }]);

  const spent = await read({ rolling5h: { ...rolling, usedFraction: 1.2, state: "exhausted" }, weekly7d: weekly });
  assertSuccess(spent);
  expect(spent.report.providerStatus).toBe("exhausted");
  expect(spent.report.metrics.map(({ usedFraction, providerStatus }) => ({ usedFraction, providerStatus }))).toEqual([{ usedFraction: 1, providerStatus: "exhausted" }, { usedFraction: 0.9, providerStatus: "warning" }]);

  const weeklyOnly = await read({ weekly7d: weekly });
  assertSuccess(weeklyOnly);
  expect(weeklyOnly.report.metrics.map(({ metricKey, rank }) => ({ metricKey, rank }))).toEqual([{ metricKey: "weekly7d", rank: 1 }]);

  expect(await read({})).toEqual({ kind: "unsupported" });
  for (const broken of [{ state: "paused" }, { usedFraction: "0.2" }, { usedFraction: -0.1 }, { resetsAt: "soon" }]) {
    expect(await read({ rolling5h: { ...rolling, ...broken }, weekly7d: weekly })).toEqual({ kind: "fetch-failure" });
  }
});
