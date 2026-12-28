import { describe, expect, test } from "bun:test";
import { hostedHere } from "../../../../../src/infra/process/workers/worker-methods.js";
import type { ServedUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority-host.js";
import type { SubscriptionUsageAlert } from "../../../../../src/infra/providers/llm/usage/subscription-usage-store-codec.js";
import { createSubscriptionUsageNotificationMaterializer } from "../../../../../src/orchestration/modules/subscription-usage/notification-materializer.js";
import type { NotificationOccurrence } from "../../../../../src/infra/substrate/events/notification-episode.js";

const alert: SubscriptionUsageAlert = {
  id: "alert-1",
  providerId: "github_copilot",
  instanceId: "account-a",
  subjectDigest: "v1:private-subject",
  metricName: "premium_interactions",
  accountLabel: "Work",
  metricLabel: "Premium interactions",
  distinctWindow: false,
  resetAtMs: 1_700_000_000_000 + 2 * 86_400_000,
  threshold: 70,
  value: 90,
  observedAtMs: 1_700_000_000_000,
  cycleKey: "reset:cycle-1",
  state: "claimed",
  fence: 1,
  claimOwner: "materializer",
  claimExpiresAtMs: 1_700_000_030_000,
  projectRoot: "/project-a",
};
/** The alerts of one profile over `authority`. */
const alertsOver = (authority: Pick<ServedUsageAuthority, "pendingAlerts" | "claimAlert" | "completeAlert">) => ({ profileId: "profile-authority-a", authority: hostedHere({ ...authority, close: () => {} }) });
const quietLog = { debug() {}, info() {}, warn() {}, error() {} };

describe("subscription usage notification materializer", () => {
  test("shutdown waits for the notification append before completing the claimed alert with its fence", async () => {
    const append = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const raised: NotificationOccurrence[] = [];
    const completions: number[] = [];
    const alerts = alertsOver({
      pendingAlerts: () => [],
      claimAlert: () => ({ kind: "won", alert: { ...alert, fence: 7 } }),
      completeAlert: ({ fence }) => { completions.push(fence); return true; },
    });
    const materializer = createSubscriptionUsageNotificationMaterializer({
      notify: async (episode) => {
        if (episode.type !== "raise") throw new Error(`unexpected ${episode.type}`);
        raised.push(episode.occurrence);
        started.resolve();
        await append.promise;
      },
      projectRoot: "/project-a",
      owner: "materializer",
      providerName: () => "Copilot",
      now: () => alert.observedAtMs + 86_400_000,
      log: quietLog,
    });

    const pending = materializer.materialize(alerts, alert.id);
    materializer.closeAdmission();
    let shutdownSettled = false;
    const settled = materializer.settled().then(() => { shutdownSettled = true; });
    await started.promise;
    expect(shutdownSettled).toBe(false);
    expect(completions).toEqual([]);
    append.resolve();
    await settled;
    expect(completions).toEqual([7]);
    expect(await pending).toBe(true);
    expect(raised).toHaveLength(1);
    const notification = raised[0]!;
    expect(notification).toMatchObject({
      title: "Copilot usage",
      message: "Your Copilot subscription (Work) hit 70% usage, 24 hours until reset.",
      severity: "alert",
      action: { kind: "open-usage" },
    });
    expect(notification.sourceId).not.toContain("private-subject");
  });

  test("drains full pending batches through the serialized materialization path", async () => {
    const pending = Array.from({ length: 35 }, (_, index) => ({ ...alert, id: `alert-${String(index).padStart(2, "0")}`, state: "open" as const }));
    const reads: number[] = [];
    const raised: string[] = [];
    const completed = new Set<string>();
    const alerts = alertsOver({
      pendingAlerts: (_account, limit) => {
        reads.push(limit);
        return pending.filter(({ id }) => !completed.has(id)).slice(0, limit);
      },
      claimAlert: ({ alertId }) => ({ kind: "won", alert: { ...pending.find(({ id }) => id === alertId)!, state: "claimed", fence: 1 } }),
      completeAlert: ({ alertId }) => { completed.add(alertId); return true; },
    });
    const materializer = createSubscriptionUsageNotificationMaterializer({ notify: async (episode) => { if (episode.type === "raise") raised.push(episode.occurrence.sourceId); }, projectRoot: "/project-a", owner: "materializer", providerName: () => "Copilot", log: quietLog });

    await materializer.materializePending(alerts, alert);
    await materializer.settled();

    expect(reads).toEqual([32, 32]);
    expect(completed.size).toBe(35);
    expect(raised).toHaveLength(35);
  });

  test("records a failed follow-on batch instead of leaving its rejection unhandled", async () => {
    const pending = Array.from({ length: 32 }, (_, index) => ({ ...alert, id: `alert-${index}`, state: "open" as const }));
    let reads = 0;
    const alerts = alertsOver({
      pendingAlerts: () => {
        reads += 1;
        if (reads > 1) throw new Error("usage store closed");
        return pending;
      },
      claimAlert: ({ alertId }) => ({ kind: "won", alert: { ...pending.find(({ id }) => id === alertId)!, state: "claimed", fence: 1 } }),
      completeAlert: () => true,
    });
    const warnings: string[] = [];
    const log = { ...quietLog, warn: (message?: unknown) => { warnings.push(String(message)); } };
    const materializer = createSubscriptionUsageNotificationMaterializer({ notify: async () => {}, projectRoot: "/project-a", owner: "materializer", providerName: () => "Copilot", log });

    await materializer.materializePending(alerts, alert);
    await materializer.settled();

    expect(reads).toBe(2);
    expect(warnings).toEqual(["subscription-usage-notifications pending batch failed"]);
  });

  test("uses ChatGPT naming, distinct window labels, integer thresholds, and the reset time as Usage states it", async () => {
    const hour = 3_600_000;
    const raised: NotificationOccurrence[] = [];
    const alerts = [
      { ...alert, id: "primary", providerId: "chatgpt", metricName: "primary_window", metricLabel: "5-hour limit", distinctWindow: true, resetAtMs: alert.observedAtMs + 2.5 * hour, threshold: 70, value: 90, accountLabel: undefined },
      { ...alert, id: "secondary", providerId: "chatgpt", metricName: "secondary_window", metricLabel: "Weekly limit", distinctWindow: true, resetAtMs: undefined, threshold: 87, value: 90, accountLabel: undefined },
      { ...alert, id: "product", providerId: "chatgpt", metricName: "product_window", metricLabel: "GPT Spark · Weekly limit", distinctWindow: true, resetAtMs: undefined, threshold: 90, value: 90, accountLabel: undefined },
      { ...alert, id: "weekly", providerId: "chatgpt", distinctWindow: false, resetAtMs: alert.observedAtMs + 73 * hour, threshold: 80, value: 90, accountLabel: undefined },
      { ...alert, id: "passed", providerId: "chatgpt", distinctWindow: false, resetAtMs: alert.observedAtMs - 1, threshold: 95, value: 96, accountLabel: undefined },
    ];
    const materializer = createSubscriptionUsageNotificationMaterializer({
      alerts: alertsOver({
        pendingAlerts: () => alerts,
        claimAlert: ({ alertId }) => ({ kind: "won", alert: alerts.find(({ id }) => id === alertId)! }),
        completeAlert: () => true,
      }),
      notify: async (episode) => { if (episode.type === "raise") raised.push(episode.occurrence); },
      projectRoot: "/project-a",
      owner: "materializer",
      providerName: () => "ChatGPT",
      now: () => alert.observedAtMs,
      log: quietLog,
    });

    await materializer.materialize("primary");
    await materializer.materialize("secondary");
    await materializer.materialize("product");
    await materializer.materialize("weekly");
    await materializer.materialize("passed");

    expect(raised.map(({ message }) => message)).toEqual([
      "Your ChatGPT subscription hit 70% of its 5-hour limit, 3 hours until reset.",
      "Your ChatGPT subscription hit 87% of its weekly limit.",
      "Your ChatGPT subscription hit 90% of its GPT Spark · Weekly limit.",
      "Your ChatGPT subscription hit 80% usage, 4 days until reset.",
      "Your ChatGPT subscription hit 95% usage, reset due.",
    ]);
  });
});
