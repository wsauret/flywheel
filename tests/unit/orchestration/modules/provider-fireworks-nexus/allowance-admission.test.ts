import { afterEach, expect, test } from "bun:test";
import type { AccessProviderCandidate } from "../../../../../src/infra/providers/llm/access/access-provider.js";
import type { SubscriptionUsageOutcome } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js";
import type { SubscriptionAllowanceAdmission } from "../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability-types.js";
import { createSubscriptionUsageService } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js";
import { captureNexusAllowance } from "../../../../../src/orchestration/modules/provider-fireworks-nexus/allowance-admission.js";
import { createProfileFixture, definition, registry, report, writeAccounts } from "../../auth/provider-observations/_service-fixtures.js";

const { profile, cleanup } = createProfileFixture();
afterEach(cleanup);

const HOUR_MS = 3_600_000;
const START_MS = Date.now();
const ROLLING_END_MS = START_MS + 2 * HOUR_MS;
const MONTHLY_END_MS = START_MS + 200 * HOUR_MS;
const candidate = (spendMode: "included" | "automatic"): AccessProviderCandidate => ({ kind: "subscription", providerId: "fireworks_nexus", instanceId: "account", spendMode });
const refusedUntil = (resetsAtMs: number): SubscriptionAllowanceAdmission => ({ allowance: "refused", detail: `the plan limit is reached until ${new Date(resetsAtMs).toISOString()}.`, resetsAtMs });

interface NexusAccountState {
  now: number;
  reads: number;
  readable: boolean;
  rolling: number | undefined;
  rollingEndMs: number;
  monthly: number;
}

/** One Nexus account behind the real usage service. Undefined `rolling` is a 5-hour window that has not started. */
function nexusAccount() {
  const provider = definition("fireworks_nexus");
  const directory = profile("nexus-allowance");
  writeAccounts(directory, [provider]);
  const state: NexusAccountState = { now: START_MS, reads: 0, readable: true, rolling: undefined, rollingEndMs: ROLLING_END_MS, monthly: 0 };
  const window = (metricKey: string, rank: number, usedFraction: number, endMs: number) => ({ metricKey, label: metricKey, scope: { kind: "account" as const }, rank, usedFraction, timing: { kind: "exact" as const, startMs: 1, endMs } });
  const service = createSubscriptionUsageService({
    profile: () => ({ id: "default", directory }),
    registry: () => registry([provider], new Map([[provider.id, async (): Promise<SubscriptionUsageOutcome> => {
      state.reads += 1;
      if (!state.readable) return { kind: "fetch-failure" };
      return { kind: "success", report: {
        ...report(provider.id, state.now),
        metrics: [...(state.rolling === undefined ? [] : [window("rollingWindow", 0, state.rolling, state.rollingEndMs)]), window("monthly", 1, state.monthly, MONTHLY_END_MS)],
      } };
    }]])),
    thresholds: () => [], now: () => state.now,
  });
  const admit = () => captureNexusAllowance({ candidates: [candidate("included"), candidate("automatic")], usage: service, settings: {} });
  return { state, service, admit };
}

test("a reached Nexus limit refuses included use until its own reset, and never an accepted paid mode", async () => {
  const { state, service, admit } = nexusAccount();
  expect((await admit())(candidate("included"))).toEqual({ allowance: "unknown" });

  const limits = [
    { rolling: 1, monthly: 0.5, expected: refusedUntil(ROLLING_END_MS) },
    { rolling: undefined, monthly: 1, expected: refusedUntil(MONTHLY_END_MS) },
    { rolling: 1, monthly: 1, expected: refusedUntil(MONTHLY_END_MS) },
    // The window has ended, so its full reading is over.
    { rolling: 1, rollingEndMs: START_MS - 1, monthly: 0.5, expected: { allowance: "unknown" } },
  ] as const;
  for (const { expected, ...reading } of limits) {
    Object.assign(state, { rollingEndMs: ROLLING_END_MS, ...reading });
    state.now += 1;
    await service.check({ forceRefresh: true });
    const allowance = await admit();
    expect(allowance(candidate("included"))).toEqual(expected);
    expect(allowance(candidate("automatic"))).toEqual({ allowance: "unknown" });
  }
  await service.settled();
});

test("usage is read before each request only near a limit, and an unreadable account is not refused", async () => {
  const { state, service, admit } = nexusAccount();
  const readsOfNextAdmission = async () => {
    const before = state.reads;
    state.now += 1;
    await admit();
    return state.reads - before;
  };
  state.monthly = 0.79;
  expect(await readsOfNextAdmission()).toBe(1);
  expect(await readsOfNextAdmission()).toBe(0);
  state.now += 5 * 60_000;
  state.monthly = 0.8;
  expect(await readsOfNextAdmission()).toBe(1);
  expect(await readsOfNextAdmission()).toBe(1);

  // The limit is reached between two requests, and the next request sees it.
  state.monthly = 1;
  state.now += 1;
  expect((await admit())(candidate("included"))).toEqual(refusedUntil(MONTHLY_END_MS));
  // Usage of a window never falls, so its last reading still counts when a later read fails.
  state.readable = false;
  state.now += 1;
  expect((await admit())(candidate("included"))).toEqual(refusedUntil(MONTHLY_END_MS));
  await service.settled();

  const unreadable = nexusAccount();
  unreadable.state.readable = false;
  expect((await unreadable.admit())(candidate("included"))).toEqual({ allowance: "unknown" });
  await unreadable.service.settled();
});
