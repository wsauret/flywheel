import { Redacted } from "effect";
import { isRecord } from "../../../infra/guards/record.js";
import { boundedProviderText, unsupportedSubscriptionUsageOutcome, type SubscriptionUsageJson, type SubscriptionUsageMetric, type SubscriptionUsageReader } from "../../../infra/providers/llm/usage/subscription-usage.js";
import { malformed, readerIdentity, requiredNumber, requiredRecord, usageJson, usageReport, usageRequest, type FetchLike } from "../../../infra/providers/llm/usage/subscription-usage-reader.js";
import { OMP_PASS_V1_BASE } from "../../../infra/providers/llm/access/stencil-cloud.js";

const OMP_PASS_USAGE_URL = `${OMP_PASS_V1_BASE}/usage`;

const HOUR_MS = 60 * 60_000;
const WINDOWS = [
  { key: "rolling5h", label: "5 hours", lengthMs: 5 * HOUR_MS },
  { key: "weekly7d", label: "Weekly", lengthMs: 7 * 24 * HOUR_MS },
] as const;

/** The states that Stencil Cloud gives a window, from best to worst. They are also Flywheel's own status names. */
const STATES = ["ok", "warning", "exhausted"] as const;

function ompPassMetrics(raw: SubscriptionUsageJson) {
  const payload = requiredRecord(raw, "omp pass", "response");
  const windows = requiredRecord(payload.windows, "omp pass", "windows");
  const metrics: SubscriptionUsageMetric[] = [];
  let status: (typeof STATES)[number] = "ok";
  for (const [rank, { key, label, lengthMs }] of WINDOWS.entries()) {
    if (windows[key] === undefined) continue;
    const window = requiredRecord(windows[key], "omp pass", `windows.${key}`);
    const providerStatus = STATES.find((state) => state === window.state);
    if (providerStatus === undefined) throw malformed("omp pass", `windows.${key}.state is invalid`);
    if (STATES.indexOf(providerStatus) > STATES.indexOf(status)) status = providerStatus;
    // A window starts at the first request in it, so an unused window has no reset time.
    const endMs = window.resetsAt === null ? undefined : requiredNumber(window, "resetsAt", "omp pass") * 1_000;
    metrics.push({
      metricKey: key, label, scope: { kind: "account" }, rank, providerStatus,
      usedFraction: Math.min(1, requiredNumber(window, "usedFraction", "omp pass")),
      timing: endMs === undefined ? { kind: "unavailable" } : { kind: "exact", startMs: endMs - lengthMs, endMs },
    });
  }
  const planName = isRecord(payload.plan) && typeof payload.plan.name === "string" ? payload.plan.name : "";
  return { metrics, status, plan: boundedProviderText(`omp pass ${planName}`) };
}

/** Reads the usage windows that Stencil Cloud reports for an omp pass account. */
export function createOmpPassUsageReader(fetchImpl: FetchLike = fetch): SubscriptionUsageReader {
  return async (context) => {
    if (readerIdentity(context) === undefined) return { kind: "identity-unavailable" };
    if (context.account.credential.type !== "api_key") return unsupportedSubscriptionUsageOutcome();
    const response = await usageRequest(fetchImpl, OMP_PASS_USAGE_URL, { accept: "application/json", authorization: `Bearer ${Redacted.value(context.account.credential.key)}` }, context.signal, "unsupported");
    if (!(response instanceof Response)) return response;
    const decoded = await usageJson(response);
    if (decoded.kind === "failed") return decoded.outcome;
    try {
      const { metrics, status, plan } = ompPassMetrics(decoded.value);
      return metrics.length === 0 ? unsupportedSubscriptionUsageOutcome() : usageReport(context, metrics, { plan, status });
    } catch {
      return { kind: "fetch-failure" };
    }
  };
}
