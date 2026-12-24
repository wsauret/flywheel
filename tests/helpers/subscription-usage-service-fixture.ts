import { openedHere } from "../../src/infra/process/workers/worker-methods.js";
import type { UsageAuthority } from "../../src/infra/providers/llm/usage/usage-authority.js";
import { servedUsageAuthority } from "../../src/infra/providers/llm/usage/usage-authority-host.js";
import type { SubscriptionUsageService } from "../../src/orchestration/auth/provider-observations/subscription-usage-service.js";

/** Creates an inert service with fixed generation and authority values; only check invokes the supplied callback. */
export function createInertSubscriptionUsageService(options: {
  readonly generation?: ReturnType<SubscriptionUsageService["generation"]>;
  readonly authority?: UsageAuthority;
  readonly onCheck?: () => void;
}) {
  return {
    generation: () => options.generation,
    snapshot: () => undefined,
    authority: openedHere(() => {
      if (options.authority === undefined) throw new Error("usage authority is unavailable");
      return servedUsageAuthority(options.authority);
    }),
    currentAccounts: () => [],
    metric: () => ({ kind: "unknown" as const }),
    refresh: async () => options.generation,
    replaceThresholds: async () => options.generation,
    check: async () => { options.onCheck?.(); return undefined; },
    checkAccounts: async () => undefined,
    applyReset: async () => ({ kind: "noCredit" as const }),
    onPublished: () => () => {},
    start() {},
    pause() {},
    closeAdmission() {},
    settled: async () => {},
  };
}
