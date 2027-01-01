import type { UnknownRecord } from "../../../infra/guards/record.js";
import { tokenFingerprint } from "../../../infra/providers/auth/token-fingerprint.js";
import { boundedProviderText, unsupportedSubscriptionUsageOutcome, usageLimitLabel, type SubscriptionUsageMetric, type SubscriptionUsageOutcome, type SubscriptionUsageReader } from "../../../infra/providers/llm/usage/subscription-usage.js";
import { malformed, readerIdentity, requiredNumber, requiredRecord, requiredString, usageReport, type FetchLike } from "../../../infra/providers/llm/usage/subscription-usage-reader.js";
import { deniesNexusPlan, findNexusHolder, fireworksReads, FireworksReplyError, readCurrentNexusPlans, readNexusPlanUsage, type NexusHolder } from "./plan.js";

const PROVIDER = "Fireworks Nexus";

/** The windows that limit a plan, by the field of the plan usage that states each one, which is also its metric key. */
export const NEXUS_WINDOWS = [
  { key: "rollingWindow", label: usageLimitLabel(5 * 60 * 60) },
  { key: "monthly", label: usageLimitLabel("monthly") },
] as const;

const EXTRA_USAGE: ReadonlyMap<unknown, "enabled" | "disabled"> = new Map([["OVERAGE_STATUS_ACTIVE", "enabled"], ["OVERAGE_STATUS_DISABLED", "disabled"]]);

function timeMs(window: UnknownRecord, key: string): number {
  const value = Date.parse(requiredString(window, key, PROVIDER));
  if (!Number.isFinite(value)) throw malformed(PROVIDER, `${key} is not a time`);
  return value;
}

/** Reads the stated windows. The 5-hour window is null until a request starts it. The bounds come from the window
 *  itself, because the month of a trial is shorter. Extra usage can take a window past 100 percent. */
function planMetrics(usage: UnknownRecord): SubscriptionUsageMetric[] {
  return NEXUS_WINDOWS.flatMap(({ key, label }, rank) => {
    if (key === "rollingWindow" && usage[key] === null) return [];
    const window = requiredRecord(usage[key], PROVIDER, key);
    return [{
      metricKey: key, label, scope: { kind: "account" as const }, rank,
      usedFraction: Math.min(1, requiredNumber(window, "usedPercent", PROVIDER) / 100),
      timing: { kind: "exact" as const, startMs: timeMs(window, "startTime"), endMs: timeMs(window, "endTime") },
    }];
  });
}

function failedRead(error: unknown): SubscriptionUsageOutcome {
  if (deniesNexusPlan(error)) return unsupportedSubscriptionUsageOutcome();
  const status = error instanceof FireworksReplyError ? error.status : undefined;
  if (status === 401) return { kind: "expired-auth" };
  return status === 429 ? { kind: "quota-error", status } : { kind: "fetch-failure" };
}

/** Reads the plan name, the limits, and the extra usage of a Nexus account. */
export function createNexusUsageReader(fetchImpl: FetchLike = fetch): SubscriptionUsageReader {
  // A key never changes its user. Near a limit every request waits for this read, so it asks for the user only once.
  const holders = new Map<string, Required<NexusHolder>>();
  return async (context) => {
    const { credential } = context.account;
    if (readerIdentity(context) === undefined) return { kind: "identity-unavailable" };
    if (credential.type !== "api_key") return unsupportedSubscriptionUsageOutcome();
    const get = fireworksReads(fetchImpl, credential.key, context.signal);
    const fingerprint = tokenFingerprint(credential.key);
    try {
      let holder = holders.get(fingerprint);
      if (holder === undefined) {
        const { account, user } = await findNexusHolder(get);
        if (user === undefined) return { kind: "identity-unavailable" };
        holder = { account, user };
        holders.set(fingerprint, holder);
      }
      const [reply, plans] = await Promise.all([
        readNexusPlanUsage(get, holder.user),
        readCurrentNexusPlans(get, holder.account).catch((): readonly string[] => []),
      ]);
      const usage = requiredRecord(reply, PROVIDER, "response");
      // The list covers the whole account, so several different plans do not tell which one this user has.
      const plan = boundedProviderText(`${PROVIDER} ${plans.length === 1 ? plans[0] : ""}`);
      return usageReport(context, planMetrics(usage), {
        plan, spendSources: [{ kind: "automatic-billing", enablement: EXTRA_USAGE.get(usage.overageStatus) ?? "unknown" }],
      });
    } catch (error) {
      return failedRead(error);
    }
  };
}
