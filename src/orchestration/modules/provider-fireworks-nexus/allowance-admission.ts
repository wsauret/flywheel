import { reportedUsageFraction } from "../../../infra/providers/llm/usage/subscription-usage.js";
import type { ProviderAllowanceFactory, SubscriptionAllowanceAdmission } from "../../agent-runtime/llm/routing/provider-availability-types.js";
import { NEXUS_WINDOWS } from "./usage-reader.js";

const PROVIDER_ID = "fireworks_nexus";
/** From this share of a window on, one turn can reach the limit before the next ordinary reading. */
const NEAR_LIMIT = 0.8;
const UNKNOWN_ALLOWANCE = Object.freeze({ allowance: "unknown" } as const);

/** Refuses included use of an account whose plan limit is reached, until the limit resets (PI-MODEL-122). Nexus itself
 *  keeps serving such an account while extra usage is on, and bills it. An account near a limit is read again before
 *  each request, and any other account only when its reading is out of date. An account without a readable limit is
 *  not refused. Paid modes do not read this. */
export const captureNexusAllowance: ProviderAllowanceFactory = async ({ candidates, usage }) => {
  const instanceIds = [...new Set(candidates.flatMap((candidate) => candidate.kind === "subscription" && candidate.providerId === PROVIDER_ID && candidate.spendMode === "included" ? [candidate.instanceId] : []))];
  const windows = (instanceId: string) => NEXUS_WINDOWS.flatMap(({ key }) => {
    const evidence = usage.metric(PROVIDER_ID, instanceId, key);
    return evidence.kind === "unknown" ? [] : [{ fresh: evidence.kind === "fresh", used: reportedUsageFraction(evidence.metric) ?? 0, timing: evidence.metric.timing }];
  });
  const nearLimit: string[] = [];
  const outOfDate: string[] = [];
  for (const instanceId of instanceIds) {
    const known = windows(instanceId);
    if (known.some(({ used }) => used >= NEAR_LIMIT)) nearLimit.push(instanceId);
    else if (known.length === 0 || known.some(({ fresh }) => !fresh)) outOfDate.push(instanceId);
  }
  const accounts = (ids: readonly string[]) => ids.map((instanceId) => ({ providerId: PROVIDER_ID, instanceId }));
  await Promise.all([
    nearLimit.length === 0 ? undefined : usage.checkAccounts(accounts(nearLimit), { forceRefresh: true }),
    outOfDate.length === 0 ? undefined : usage.checkAccounts(accounts(outOfDate)),
  ]);

  const now = Date.now();
  const refusals = new Map<string, SubscriptionAllowanceAdmission>();
  for (const instanceId of instanceIds) {
    const resets = windows(instanceId).flatMap(({ used, timing }) => used >= 1 && timing.kind === "exact" && timing.endMs > now ? [timing.endMs] : []);
    if (resets.length === 0) continue;
    const resetsAtMs = Math.max(...resets);
    refusals.set(instanceId, Object.freeze({ allowance: "refused", detail: `the plan limit is reached until ${new Date(resetsAtMs).toISOString()}.`, resetsAtMs }));
  }
  return Object.freeze((candidate) => candidate.kind === "subscription" && candidate.providerId === PROVIDER_ID && candidate.spendMode === "included"
    ? refusals.get(candidate.instanceId) ?? UNKNOWN_ALLOWANCE
    : UNKNOWN_ALLOWANCE);
};
