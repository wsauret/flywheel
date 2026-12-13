import { Effect, Schema } from "effect"
import type { ModuleConfigSection } from "../../config/schema/config-section.js"

export const DEFAULT_USAGE_ALERT_THRESHOLDS = [70, 90, 100] as const
const thresholds = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).check(
  Schema.makeFilter((values) => values.every((value, index) => index === 0 || value > (values[index - 1] ?? 0)) || "must be unique and strictly ascending"),
)
const profile = Schema.Struct({
  alert_thresholds: thresholds.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_USAGE_ALERT_THRESHOLDS)), Schema.annotate({ description: "Ascending usage percentages for this auth profile. Empty disables alerts.", exampleValue: DEFAULT_USAGE_ALERT_THRESHOLDS })),
})
const SubscriptionUsageConfigSchema = Schema.Struct({
  profiles: Schema.Record(Schema.String, profile).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "work" })),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed({ profiles: {} })))

/** An empty list turns off alerts. Only an absent choice uses the default. */
export function usageAlertThresholds(section: typeof SubscriptionUsageConfigSchema.Type, profileId: string): readonly number[] {
  return section.profiles[profileId]?.alert_thresholds ?? DEFAULT_USAGE_ALERT_THRESHOLDS
}

/** Retained while Usage is off. Only the module's polling and notices consume
 *  these percentages; provider admission has no threshold dependency. */
export const subscriptionUsageConfigSection = {
  key: "subscription_usage",
  schema: SubscriptionUsageConfigSchema,
  owner: "Subscription usage",
  applications: [{ mode: "live", path: [] }],
  protocolExposure: "ui-safe",
  // Remove after 2027-12-13, when account-wide thresholds leave the compatibility window.
  retiredAccountSetting: {
    key: "alert_thresholds",
    toProfileValue(raw) {
      if (!Schema.is(thresholds)(raw)) throw new Error("Invalid subscription_usage.alert_thresholds: use strictly ascending whole percentages from 1 to 100, or an empty list.")
      return JSON.stringify(raw) === "[75,90,95,100]" ? DEFAULT_USAGE_ALERT_THRESHOLDS : raw
    },
  },
} as const satisfies ModuleConfigSection<typeof SubscriptionUsageConfigSchema>
