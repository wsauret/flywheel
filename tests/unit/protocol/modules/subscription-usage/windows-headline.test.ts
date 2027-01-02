import { describe, expect, test } from "bun:test"

import type { UsageAccountSource, UsageHistorySource } from "../../../../../src/protocol/modules/subscription-usage.js"
import { headlineWindow } from "../../../../../src/protocol/modules/subscription-usage/windows.js"

/** The one rule both clients take an account row's reading from (PI-MODEL-124). */

type Metric = UsageHistorySource["latest"][number]
type Subscription = Extract<UsageAccountSource, { kind: "subscription" }>

const HOUR = 3_600_000
const NOW = 1_000 * HOUR
const metric = (metricKey: string, rank: number, values: Partial<Metric>): Metric => ({ metricKey, label: metricKey, scope: { kind: "account" }, rank, timing: { kind: "unavailable" }, ...values })
const endsAt = (endMs: number): Metric["timing"] => ({ kind: "exact", startMs: 0, endMs })
const resetsAt = (resetAtMs: number): Metric["timing"] => ({ kind: "unavailable", resetAtMs })
const credits = (value: number): Metric["used"] => ({ kind: "count", value, unit: "credits", provenance: "provider", precision: "exact" })
const model = { kind: "feature", featureKey: "model" } as const
const headline = (metrics: readonly Metric[], allowanceCap?: Subscription["allowanceCap"]) => headlineWindow({
  kind: "subscription", sourceId: "account", providerId: "provider", label: "Account", active: true,
  activity: { state: "ledger-unavailable" }, quotaAccounting: { state: "ledger-unavailable" },
  ...(allowanceCap === undefined ? {} : { allowanceCap }),
  observation: { state: "supported", providerStatus: "ok", observedAtMs: NOW, metrics, spendSources: [] },
}, NOW)?.metricKey

describe("headlineWindow", () => {
  test.each<[string, string, Metric[]]>([
    ["the fullest window, whatever its rank", "monthly", [metric("rolling", 0, { usedFraction: 0 }), metric("weekly", 1, { usedFraction: 0.94 }), metric("monthly", 2, { usedFraction: 1 })]],
    ["the lowest rank among equally full windows, whatever the order reported", "first", [metric("second", 1, { usedFraction: 0.5 }), metric("first", 0, { usedFraction: 0.5 })]],
    ["a running window over a fuller one that ended", "weekly", [metric("five_hour", 0, { usedFraction: 1, timing: endsAt(NOW - 2.7 * HOUR) }), metric("weekly", 1, { usedFraction: 0.33, timing: endsAt(NOW + HOUR) })]],
    ["a window without a reset time over a fuller one whose reset has just come", "weekly", [metric("five_hour", 0, { usedFraction: 1, timing: resetsAt(NOW) }), metric("weekly", 1, { usedFraction: 0.33 })]],
    ["the fullest window when every reset has passed", "weekly", [metric("five_hour", 0, { usedFraction: 0.2, timing: endsAt(NOW - 2 * HOUR) }), metric("weekly", 1, { usedFraction: 0.6, timing: endsAt(NOW - HOUR) })]],
    ["an account-wide window over a fuller one for a model", "weekly", [metric("weekly", 0, { usedFraction: 0.63 }), metric("weekly_model", 1, { usedFraction: 0.9, scope: model })]],
    ["the first window when none covers the whole account", "first", [metric("second", 1, { usedFraction: 0.9, scope: model }), metric("first", 0, { usedFraction: 0.1, scope: model })]],
    ["a window with a share, even an unused one, over a bare count", "weekly", [metric("credits", 0, { used: credits(1_000) }), metric("weekly", 1, { usedFraction: 0 })]],
    ["the first window when none has a share", "first", [metric("second", 1, { used: credits(2_000) }), metric("first", 0, { used: credits(1_000) })]],
  ])("picks %s", (_rule, expected, metrics) => {
    expect(headline(metrics)).toBe(expected)
  })

  test("counts use against a Flywheel cap as a share", () => {
    const metrics = [metric("weekly", 0, { usedFraction: 0.5 }), metric("credits", 1, { used: credits(900) })]
    expect(headline(metrics)).toBe("weekly")
    expect(headline(metrics, { metricKey: "credits", value: 1_000 })).toBe("credits")
  })

  test("has nothing to pick without a window", () => {
    expect(headline([])).toBeUndefined()
  })
})
