import type { HeadlessBenchmarkExecution } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";

type Evidence = HeadlessBenchmarkExecution["evidence"];

/** The providers that a trial's `provider` setting lists: one name, or several names separated by commas. */
export function listedProviders(setting: string): readonly string[] {
  return setting.split(",");
}

/** How many requests each provider served in the whole session tree, or null when the run left no evidence. The usage
 *  ledger has no entry for a request that a provider refused, such as at its limit, so a refused request is not counted. */
export function requestsByProvider(evidence: Evidence): { readonly [provider: string]: number } | null {
  if (evidence.kind !== "observed") return null;
  const counts: { [provider: string]: number } = {};
  for (const { attribution } of evidence.value.sessions.flatMap(session => session.usageEntries)) {
    counts[attribution.providerId] = (counts[attribution.providerId] ?? 0) + 1;
  }
  return counts;
}

/** Whether a provider that the setting does not list served the root chat, which makes the trial invalid. */
export function servedByUnlistedProvider(evidence: Evidence, setting: string): boolean {
  if (evidence.kind !== "observed") return false;
  const listed = listedProviders(setting);
  const { rootSessionId, sessions } = evidence.value;
  return sessions.some(session => session.sessionId === rootSessionId
    && session.usageEntries.some(({ attribution }) => !listed.includes(attribution.providerId)));
}
