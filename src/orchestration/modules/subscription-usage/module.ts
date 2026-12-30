import { USAGE_COMMAND, USAGE_COMMAND_NAME, USAGE_SURFACE, USAGE_STATS_COMMAND, USAGE_STATS_COMMAND_NAME, USAGE_STATS_SURFACE, subscriptionUsageProtocol } from "../../../protocol/modules/subscription-usage.js"
import { DEFAULT_USAGE_ALERT_THRESHOLDS, subscriptionUsageConfigSection } from "./config.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createSessionStatsReader } from "./session-stats.js"
import { createSubscriptionUsageProtocol } from "./protocol.js"
import { createSubscriptionUsageService, subscriptionUsageService } from "./service.js"

/** Optional usage inspection consumes the provider contributions. Provider
 *  admission and request accounting retain their kernel authorities. */
export const subscriptionUsageModule = {
  id: "subscription-usage",
  dependencies: [],
  service: { handle: subscriptionUsageService, create: createSubscriptionUsageService },
  protocol: moduleProtocol({
    contract: subscriptionUsageProtocol,
    create: createSubscriptionUsageProtocol,
    background: (_reader, context) => {
      const stats = createSessionStatsReader(context.summaries)
      return {
        "usage.stats": ({ sessionId }) => stats(sessionId),
        "usage.settledTokens": ({ sessionId }) => context.summaries().readSettledTokens(sessionId),
      }
    },
  }),
  contributions: [
    { domain: "config", id: subscriptionUsageConfigSection.key, value: subscriptionUsageConfigSection },
    { domain: "commands", id: USAGE_COMMAND, value: { id: USAGE_COMMAND, title: USAGE_COMMAND_NAME, description: "See what is left of your plans and what you spent", aliases: [], menu: { group: "top", rank: 10 }, opens: USAGE_SURFACE } },
    { domain: "commands", id: USAGE_STATS_COMMAND, value: { id: USAGE_STATS_COMMAND, title: USAGE_STATS_COMMAND_NAME, description: "See tokens, cost, and speed", aliases: [], menu: { group: "top", rank: 130 }, opens: USAGE_STATS_SURFACE } },
    { domain: "settings", id: "subscription-usage", value: { control: "binary", topic: "Usage & costs", shortcutRank: 230, label: "Usage", description: "Show the Usage and Stats screens and usage alerts." } },
    { domain: "settings", id: "subscription-usage-alert-thresholds", value: { control: "config-number-list", scope: "profile", section: subscriptionUsageConfigSection.key, key: "alert_thresholds", defaultValue: DEFAULT_USAGE_ALERT_THRESHOLDS, suffix: "%", topic: "Usage & costs", label: "Usage alert thresholds", description: "Warn at these percentages of a limit. Empty turns alerts off.", min: 1, max: 100 } },
  ],
} as const satisfies FirstPartyModule
