import { createHash } from "node:crypto";
import type { SubscriptionUsageAlert } from "../../../infra/providers/llm/usage/subscription-usage-store-codec.js";
import type { HostedMethods } from "../../../infra/process/workers/worker-methods.js";
import type { SubscriptionUsageAccountRef } from "../../../infra/providers/llm/usage/usage-authority.js";
import type { ServedUsageAuthority } from "../../../infra/providers/llm/usage/usage-authority-host.js";
import type { NotificationEpisodeInput } from "../../../infra/substrate/events/notification-episode.js";
import { usageResetSpan } from "../../../protocol/modules/subscription-usage/windows.js";
import { createBackgroundLane } from "../../../infra/diagnostics/operation-log.js";
import type { OperationLogger } from "../../../infra/diagnostics/operation-log.js";

const MATERIALIZATION_BATCH_SIZE = 32;
/** The alerts of one profile in its usage authority. */
interface ProfileUsageAlerts {
  readonly profileId: string;
  readonly authority: Pick<HostedMethods<Pick<ServedUsageAuthority, "pendingAlerts" | "claimAlert" | "completeAlert" | "close">>, "call">;
}

interface SubscriptionUsageNotificationMaterializerDeps {
  readonly alerts?: ProfileUsageAlerts;
  /** The notify seam (ARCH-STRUCTURE-040): it settles once the journal has committed the episode, and the alert completes only then. */
  readonly notify: (episode: NotificationEpisodeInput) => Promise<void>;
  readonly projectRoot: string;
  readonly owner: string;
  readonly providerName: (providerId: string) => string;
  readonly leaseMs?: number;
  readonly now?: () => number;
  /** Records the failure of a pending batch that no caller awaits. */
  readonly log: OperationLogger;
}

export interface SubscriptionUsageNotificationMaterializer {
  materialize(alertId: string): Promise<boolean>;
  materialize(alerts: ProfileUsageAlerts, alertId: string): Promise<boolean>;
  materializePending(alerts: ProfileUsageAlerts, account: SubscriptionUsageAccountRef): Promise<void>;
  closeAdmission(): void;
  settled(): Promise<void>;
}

function notificationSourceId(profileId: string, alertId: string): string {
  const digest = createHash("sha256").update(profileId, "utf8").update("\0").update(alertId, "utf8").digest("hex");
  return `subscription-usage:${digest}`;
}

function notificationCopy(alert: SubscriptionUsageAlert, providerName: string, nowMs: number): string {
  const account = alert.accountLabel ? ` (${alert.accountLabel})` : "";
  const used = `${Math.round(alert.threshold)}%`;
  // "Weekly limit" reads as a phrase here. A label that starts with a product name, such as "AI Credits", keeps its capitals.
  const reached = alert.distinctWindow === true && alert.metricLabel !== undefined ? `${used} of its ${alert.metricLabel.replace(/^[A-Z][a-z]+ limit/, (limit) => limit.toLowerCase())}` : `${used} usage`;
  const span = alert.resetAtMs === undefined ? undefined : usageResetSpan(alert.resetAtMs, nowMs);
  const reset = alert.resetAtMs === undefined ? "" : span === undefined ? ", reset due" : `, ${span} until reset`;
  return `Your ${providerName} subscription${account} hit ${reached}${reset}.`;
}

/** Serializes raise-before-complete delivery and owns every admitted operation through shutdown. */
export function createSubscriptionUsageNotificationMaterializer(deps: SubscriptionUsageNotificationMaterializerDeps): SubscriptionUsageNotificationMaterializer {
  const now = deps.now ?? Date.now;
  let accepting = true;
  const lane = createBackgroundLane(deps.log, "subscription-usage-notifications");

  async function materializeOne({ profileId, authority }: ProfileUsageAlerts, alertId: string): Promise<boolean> {
    const claim = await authority.call("claimAlert", { alertId, projectRoot: deps.projectRoot, owner: deps.owner, leaseMs: deps.leaseMs });
    if (claim.kind === "lost") return false;
    const alert = claim.alert;
    const providerName = deps.providerName(alert.providerId);
    await deps.notify({ type: "raise", profileId, occurrence: {
      sourceId: notificationSourceId(profileId, alert.id),
      title: `${providerName} usage`,
      message: notificationCopy(alert, providerName, now()),
      severity: "alert",
      action: { kind: "open-usage" },
    } });
    return authority.call("completeAlert", { alertId: alert.id, fence: alert.fence, owner: deps.owner });
  }

  function materialize(alertId: string): Promise<boolean>;
  function materialize(alerts: ProfileUsageAlerts, alertId: string): Promise<boolean>;
  function materialize(alertsOrId: ProfileUsageAlerts | string, suppliedAlertId?: string): Promise<boolean> {
    if (!accepting) return Promise.resolve(false);
    const alerts = typeof alertsOrId === "string" ? deps.alerts : alertsOrId;
    const alertId = typeof alertsOrId === "string" ? alertsOrId : suppliedAlertId;
    if (!alerts || alertId === undefined) return Promise.reject(new Error("subscription usage materialization requires the alerts of a profile and an alert id"));
    return lane.run(() => materializeOne(alerts, alertId));
  }

  /** A full batch can leave more alerts behind it, so it queues the next
   *  batch behind every operation admitted so far. */
  async function materializeBatch(alerts: ProfileUsageAlerts, account: SubscriptionUsageAccountRef): Promise<void> {
    const pending = await alerts.authority.call("pendingAlerts", account, MATERIALIZATION_BATCH_SIZE);
    for (const alert of pending) await materializeOne(alerts, alert.id);
    if (pending.length === MATERIALIZATION_BATCH_SIZE && accepting) lane.runInBackground("pending batch", () => materializeBatch(alerts, account));
  }

  function materializePending(alerts: ProfileUsageAlerts, account: SubscriptionUsageAccountRef): Promise<void> {
    if (!accepting) return Promise.resolve();
    return lane.run(() => materializeBatch(alerts, account));
  }

  // After admission closes nothing joins the lane, so its settlement covers
  // every admitted operation.
  const closeAdmission = (): void => { accepting = false; };
  return {
    materialize,
    materializePending,
    closeAdmission,
    settled: () => {
      closeAdmission();
      return lane.settled();
    },
  };
}
