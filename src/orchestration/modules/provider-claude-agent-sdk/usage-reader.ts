import type { LauncherScope } from "../../../infra/process-supervisor.js";
import { normalizeSubscriptionUsageReport, type SubscriptionUsageOutcome, type SubscriptionUsageReader, type SubscriptionUsageReaderContext } from "../../../infra/providers/llm/usage/subscription-usage.js";
import { processUsageReadings, usageMetrics, usageReplyWindows, type UsageWindows } from "./account-usage.js";
import { cliLaunch, observationsOf, type ClaudeAgentSdkSeams } from "./cli-launch.js";
import { cliLogin } from "./login/cli-login.js";

/** The account's plan windows and when a source stated them, with no windows for a login that has none, or the
 *  outcome of a read that failed. */
type WindowsRead = { readonly windows: UsageWindows | undefined; readonly observedAtMs: number } | Exclude<SubscriptionUsageOutcome, { readonly kind: "success" }>;

/**
 * Asks the CLI that holds the account's login for the usage of the login, at background priority in a scope of the
 * runtime's launch authority that closes with the read, so a check never competes with a request or a project that
 * opens. The CLI reads the plan's usage with its own token, which Flywheel never sees. A CLI that cannot start, or an
 * unreadable reply fails the read, so the account's last reading stays on view. A valid reply without allowance
 * windows keeps its billing evidence and reports no meters. The model windows that a reply states name the model
 * window of the account's later rate-limit reports, and stay on view when a later reply leaves them out
 * (`UsageReadings`).
 */
async function askCli(context: SubscriptionUsageReaderContext, seams: ClaudeAgentSdkSeams): Promise<WindowsRead> {
  const scope = context.launcher?.open({ priority: "background" });
  try {
    return await askCliIn(scope, context, seams);
  } finally {
    await scope?.close();
  }
}

async function askCliIn(launcher: LauncherScope | undefined, context: SubscriptionUsageReaderContext, seams: ClaudeAgentSdkSeams): Promise<WindowsRead> {
  const launch = cliLaunch(context.account.credential, launcher, seams);
  if (launch.kind !== "ready") return { kind: "fetch-failure" };
  try {
    // The Agent SDK loads only when a usage check asks a CLI, so a process that never does keeps it out of its start.
    const readUsage = seams.readUsage ?? (await import("./engine/query-launcher.js")).readCliUsage;
    const usage = await readUsage(launch.config, context.signal);
    if (!usage.loggedIn) return { kind: "expired-auth" };
    const login = { configDir: launch.config.configDir, accountId: context.account.instanceId };
    if (usage.plan !== undefined) observationsOf(seams).recordPlan(login, usage.plan);
    const reply = usageReplyWindows(usage.reply);
    if (reply.kind === "unreadable") return { kind: "fetch-failure" };
    if (reply.kind !== "windows") return { windows: undefined, observedAtMs: Date.now() };
    const observedAtMs = Date.now();
    return { windows: { ...reply.windows, models: processUsageReadings.recordModels(login, reply.windows.models, observedAtMs) }, observedAtMs };
  } catch {
    return { kind: "fetch-failure" };
  }
}

/**
 * The usage reader of the Claude accounts, which needs no Claude token. Its meters are the account's five-hour and
 * all-models seven-day plan windows, and the seven-day window of each model that has one. While the account serves
 * requests in this process, the windows come from the latest rate-limit report of its CLI (`UsageReadings`), so no
 * check starts a CLI; otherwise the reader asks the CLI that holds the login. A setup token can only make model
 * requests, so no CLI can read its usage: its last report stands, and without one, as after a renewal, its usage is unknown. The account's automatic-billing source
 * states whether Claude extra usage can bill it, from the CLI's token-free config, so the paid-use question can ask
 * about it (PI-MODEL-018) and the walk admits the account's paid route only after the person allows it. A login that
 * now holds another account states nothing about this one.
 */
export function claudeUsageReader(seams: ClaudeAgentSdkSeams): SubscriptionUsageReader {
  return async (context) => {
    const { providerId, account } = context;
    if (account.credential.type !== "external" || account.identity === undefined) return { kind: "identity-unavailable" };
    const configDir = account.credential.configDir;
    const login = cliLogin(configDir);
    if (login?.account.accountId !== account.instanceId) return { kind: "identity-unavailable" };
    const holder = { configDir, accountId: account.instanceId, token: login.account.token };
    const read = login.account.token === undefined ? processUsageReadings.recent(holder, Date.now()) ?? await askCli(context, seams)
      : processUsageReadings.latest(holder, Date.now()) ?? { windows: undefined, observedAtMs: Date.now() };
    if ("kind" in read) return read;
    const plan = login.account.plan ?? observationsOf(seams).plan(holder);
    return { kind: "success", report: normalizeSubscriptionUsageReport({
      providerId, instanceId: account.instanceId, identity: account.identity, providerStatus: read.windows === undefined ? "unknown" : "ok", observedAtMs: read.observedAtMs,
      ...(plan === undefined ? {} : { plan }),
      metrics: usageMetrics(read.windows), spendSources: [{ kind: "automatic-billing", enablement: login.extraUsage }],
    }) };
  };
}
