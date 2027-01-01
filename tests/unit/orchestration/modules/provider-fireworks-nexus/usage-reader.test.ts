import { expect, test } from "bun:test";
import { Redacted } from "effect";
import type { SubscriptionUsageOutcome, SubscriptionUsageReaderContext } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js";
import { createNexusUsageReader } from "../../../../../src/orchestration/modules/provider-fireworks-nexus/usage-reader.js";

const CONTEXT: SubscriptionUsageReaderContext = {
  providerId: "fireworks_nexus",
  authDir: "/auth",
  signal: new AbortController().signal,
  compareAndSetTokens: async () => false,
  account: { instanceId: "plan", identity: "person", credential: { type: "api_key", key: Redacted.make("fw_secret") } },
};
const MONTHLY = { startTime: "2026-12-20T00:00:00Z", endTime: "2027-01-20T00:00:00Z", usedPercent: 0.0775 };
const ROLLING = { startTime: "2027-01-01T10:00:00Z", endTime: "2027-01-01T15:00:00Z", usedPercent: 40 };
const USAGE = { monthly: MONTHLY, rollingWindow: ROLLING, overageStatus: "OVERAGE_STATUS_ACTIVE" };

interface Service {
  usage: () => Response;
  plans: unknown;
  users: readonly unknown[];
}

/** A reader of one Nexus account whose answers a test changes between reads. */
function nexusReader(answers: Partial<Service> = {}) {
  const service: Service = {
    usage: () => Response.json(USAGE),
    plans: [{ level: "PRO", state: "EXPIRED" }, { level: "MAX", tier: "PRO", state: "ACTIVE" }],
    users: [{ name: "accounts/acme/users/dev" }],
    ...answers,
  };
  const requests: string[] = [];
  const read = createNexusUsageReader(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.fireworks.ai");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${"fw_secret"}`);
    requests.push(url.pathname);
    switch (url.pathname) {
      case "/verifyApiKey": return new Response("ok", { headers: { "x-fireworks-account-id": "acme", "x-fireworks-developer-email": "dev@example.test" } });
      case "/v1/accounts/acme/users":
        expect(url.searchParams.get("filter")).toBe('email="dev@example.test"');
        return Response.json({ users: service.users });
      case "/v1/accounts/acme/nexusPlans": return Response.json({ nexusPlans: service.plans });
      case "/v1/accounts/acme/users/dev/nexusPlanUsage": return service.usage();
      default: throw new Error(`unexpected request ${url.pathname}`);
    }
  }, { preconnect: fetch.preconnect }));
  return { service, requests, read: () => read(CONTEXT) };
}

function assertSuccess(outcome: SubscriptionUsageOutcome): asserts outcome is Extract<SubscriptionUsageOutcome, { kind: "success" }> {
  if (outcome.kind !== "success") throw new Error(`expected success, received ${outcome.kind}`);
}

test("reads the plan, both limits, and the extra usage of a Nexus account, and finds its user once", async () => {
  const { service, requests, read } = nexusReader();
  const used = await read();
  assertSuccess(used);
  expect(used.report).toMatchObject({ plan: "Fireworks Nexus Max", providerStatus: "ok", spendSources: [{ kind: "automatic-billing", enablement: "enabled" }] });
  expect(used.report.metrics).toEqual([
    { metricKey: "rollingWindow", label: "5-hour limit", scope: { kind: "account" }, rank: 0, usedFraction: 0.4, timing: { kind: "exact", startMs: Date.parse(ROLLING.startTime), endMs: Date.parse(ROLLING.endTime) } },
    { metricKey: "monthly", label: "Monthly limit", scope: { kind: "account" }, rank: 1, usedFraction: 0.000775, timing: { kind: "exact", startMs: Date.parse(MONTHLY.startTime), endMs: Date.parse(MONTHLY.endTime) } },
  ]);

  // No 5-hour window has started.
  requests.length = 0;
  service.usage = () => Response.json({ ...USAGE, rollingWindow: null, overageStatus: "OVERAGE_STATUS_DISABLED" });
  service.plans = [{ level: "MAX", state: "ACTIVE" }, { tier: "PRO", state: "CANCELING" }];
  const fresh = await read();
  assertSuccess(fresh);
  expect(requests.toSorted()).toEqual(["/v1/accounts/acme/nexusPlans", "/v1/accounts/acme/users/dev/nexusPlanUsage"]);
  expect(fresh.report.metrics.map(({ metricKey }) => metricKey)).toEqual(["monthly"]);
  // Two different plans of one account do not tell which one this user has.
  expect(fresh.report).toMatchObject({ plan: "Fireworks Nexus", spendSources: [{ kind: "automatic-billing", enablement: "disabled" }] });

  // Extra usage takes a window past its limit.
  service.usage = () => Response.json({ ...USAGE, monthly: { ...MONTHLY, usedPercent: 130 }, overageStatus: "OVERAGE_STATUS_UNSPECIFIED" });
  const spent = await read();
  assertSuccess(spent);
  expect(spent.report).toMatchObject({ providerStatus: "exhausted", spendSources: [{ enablement: "unknown" }], metrics: [{ usedFraction: 0.4 }, { usedFraction: 1 }] });
});

test("never meters an uncertain user, and tells an ended plan from a failed read", async () => {
  for (const users of [[], [{ name: "accounts/acme/users/dev" }, { name: "accounts/acme/users/other" }]]) {
    const { requests, read } = nexusReader({ users });
    expect(await read()).toEqual({ kind: "identity-unavailable" });
    expect(requests).not.toContain("/v1/accounts/acme/users/dev/nexusPlanUsage");
  }
  const { service, read } = nexusReader();
  for (const [status, outcome] of [[401, { kind: "expired-auth" }], [403, { kind: "unsupported" }], [404, { kind: "unsupported" }], [429, { kind: "quota-error", status: 429 }], [500, { kind: "fetch-failure" }]] as const) {
    service.usage = () => new Response("no", { status });
    expect(await read()).toEqual(outcome);
  }
  for (const broken of [{ usedPercent: "1" }, { usedPercent: -1 }, { endTime: "soon" }]) {
    service.usage = () => Response.json({ ...USAGE, monthly: { ...MONTHLY, ...broken } });
    expect(await read()).toEqual({ kind: "fetch-failure" });
  }
});
