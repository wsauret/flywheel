import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { activityLines, consentStatus, spendRows, spendDetail, windowActivity, type UsageAccountSource, type UsageHistorySource, type UsageSpendResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { accountStatus, accountSubtitle, detailMetricCount, describeMetric, metricBars, prepaidBalanceLines, providerNotice } from "./usage-format.js"

/** Usage is rendered in the provider's own terms. These hold the projection to
 *  that rule: a pair reads as a fraction, a fraction as a percentage, a bare
 *  value as itself, and nothing is invented for a half the provider never sent. */

type Metric = UsageHistorySource["latest"][number]
type Value = NonNullable<Metric["used"]>

const exact = { provenance: "provider", precision: "exact" } as const
const count = (value: number, unit: string): Value => ({ kind: "count", value, unit, ...exact })
const money = (value: number, currency: string): Value => ({ kind: "money", value, currency, ...exact })
const metric = (label: string, values: Partial<Pick<Metric, "used" | "limit" | "remaining" | "usedFraction" | "rank" | "providerStatus">> = {}): Metric =>
  ({ metricKey: label.toLowerCase(), label, scope: { kind: "account" }, rank: 0, timing: { kind: "unavailable" }, ...values })

describe("describeMetric", () => {
  test("a used and limit pair reads as a fraction", () => {
    assert.equal(describeMetric(metric("Requests", { used: count(12, "requests"), limit: count(300, "requests") })), "Requests 12 requests/300 requests")
  })

  test("a bare fraction reads as a percentage and a bare remainder as what is left", () => {
    assert.equal(describeMetric(metric("Weekly", { usedFraction: 0.42 })), "Weekly 42%")
    assert.equal(describeMetric(metric("Credits", { remaining: money(4.5, "USD") })), "Credits $4.50 left")
  })

  test("a metric with no value is its label alone", () => {
    assert.equal(describeMetric(metric("Something")), "Something")
  })
})

type Subscription = Extract<UsageAccountSource, { kind: "subscription" }>
const subscription = (observation: Subscription["observation"]): Subscription => ({
  kind: "subscription",
  activity: { state: "available", startMs: 1, endMs: 2, trackingStartMs: 1, partial: false, incomplete: true, attempts: 8, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3, total: 18 }, estimatedBilledUsd: 4, includedValueUsd: 12, priceUnavailable: true },
  sourceId: "acct-1",
  providerId: "copilot",
  label: "Copilot Personal",
  active: true,
  identity: "octocat",
  quotaAccounting: { state: "ledger-unavailable" },
  observation,
})

describe("accountStatus", () => {
  test("a banked reset does not displace the fullest window's use or its warning", () => {
    const source = {
      ...subscription({ state: "supported", providerStatus: "warning", observedAtMs: 0, metrics: [
        metric("Monthly", { usedFraction: 0.1, rank: 1, providerStatus: "ok" }),
        metric("Weekly", { usedFraction: 0.9, providerStatus: "warning" }),
      ], spendSources: [] }),
      bankedResets: { availableCount: 1, credits: [{ expiresAtMs: 3 * 86_400_000 }] },
    }
    assert.deepEqual(accountStatus(source, 0), { text: "90% used", tone: "warn" })
    assert.equal(providerNotice(source), undefined)
  })

  test("sign-out warns, but a failed reading reports the provider's error", () => {
    assert.deepEqual(accountStatus(subscription({ state: "expired-auth" }), 0), { text: "Expired", tone: "warn" })
    const failed = subscription({ state: "failure", message: "request failed" })
    assert.deepEqual(accountStatus(failed, 0), { text: "Reading failed", tone: "error" })
    assert.deepEqual(providerNotice(failed), { label: "Reading failed", detail: "request failed", tone: "error" })
  })

  test("a metered account is metered, with its route beneath and never its id", () => {
    const source: UsageAccountSource = { kind: "metered", sourceId: "3a091b88", providerId: "anthropic", label: "Anthropic", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api" }
    assert.deepEqual(accountStatus(source, 0), { text: "Pay per use" })
    assert.equal(accountSubtitle(source, undefined), "Direct API")
  })

  test("a metered key whose provider reports a balance reads as what is left, or that none is left", () => {
    const keyed = (observation: NonNullable<Extract<UsageAccountSource, { kind: "metered" }>["observation"]>): UsageAccountSource => ({ kind: "metered", sourceId: "4b1a", providerId: "deepseek", label: "DeepSeek", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api", observation })
    assert.deepEqual(accountStatus(keyed({ state: "supported", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [{ kind: "prepaid", availability: "funded", remaining: money(20, "USD") }] }), 0), { text: `${(20).toLocaleString(undefined, { style: "currency", currency: "USD" })} left` })
    assert.deepEqual(accountStatus(keyed({ state: "supported", providerStatus: "exhausted", observedAtMs: 0, metrics: [], spendSources: [{ kind: "prepaid", availability: "empty" }] }), 0), { text: "No balance left", tone: "error" })
    assert.deepEqual(accountStatus(keyed({ state: "failure", message: "boom" }), 0), { text: "Reading failed", tone: "error" })
  })

  test("a metered key with several balances reads as the first in its row and lists every one in its detail, under the provider's notice", () => {
    const left = (value: number, currency: string) => `${value.toLocaleString("en-US", { style: "currency", currency })} left`
    const source: UsageAccountSource = { kind: "metered", sourceId: "4b1a", providerId: "deepseek", label: "DeepSeek", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api", observation: { state: "stale", message: "older reading", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [
      { kind: "prepaid", availability: "funded", remaining: money(1234.5, "CNY") },
      { kind: "prepaid", availability: "funded", remaining: money(20, "USD") },
    ] } }
    assert.deepEqual(accountStatus(source, 0), { text: left(1234.5, "CNY"), tone: "warn" })
    assert.deepEqual(prepaidBalanceLines(source), [{ label: left(1234.5, "CNY"), tone: "warn" }, { label: left(20, "USD"), tone: "warn" }])
    assert.deepEqual(providerNotice(source), { label: "Stale reading", detail: "older reading", tone: "warn" })
  })
})

describe("metricBars", () => {
  test("the full primary window shows its reset and error before revealing detail windows", () => {
    const source = subscription({ state: "supported", providerStatus: "ok", observedAtMs: 0, metrics: [
      { ...metric("Weekly", { usedFraction: 1 }), timing: { kind: "unavailable", resetAtMs: 5 * 3_600_000 } },
      { ...metric("Spark primary", { usedFraction: 0 }), detail: true },
      { ...metric("Spark secondary", { usedFraction: 0 }), detail: true },
    ], spendSources: [] })
    assert.deepEqual(accountStatus(source, 0), { text: "100% used", tone: "error" })
    assert.deepEqual(metricBars(source, 0, false), [{ metricKey: "weekly", label: "Weekly", reading: "100% used", fraction: 1, note: "Resets in 5 hours", tone: "error" }])
    assert.equal(detailMetricCount(source), 2)
    assert.deepEqual(metricBars(source, 0, true).map(bar => bar.label), ["Weekly", "Spark primary", "Spark secondary"])
  })

  test("a warned weekly window sets the row's reading and color without coloring the 5-hour window", () => {
    const warned = subscription({ state: "supported", providerStatus: "warning", observedAtMs: 0, metrics: [
      metric("5-hour", { usedFraction: 0.0001, providerStatus: "ok" }),
      metric("Weekly", { usedFraction: 0.8423, rank: 1, providerStatus: "warning" }),
    ], spendSources: [] })
    assert.deepEqual(accountStatus(warned, 0), { text: "84% used", tone: "warn" })
    assert.deepEqual(metricBars(warned, 0, false).map(({ reading, tone }) => [reading, tone]), [["0% used", undefined], ["84% used", "warn"]])
  })

  test("a full monthly window sets the row's reading and color without coloring the windows before it", () => {
    const full = subscription({ state: "supported", providerStatus: "exhausted", observedAtMs: 0, metrics: [
      metric("Rolling", { usedFraction: 0, providerStatus: "ok" }),
      metric("Weekly", { usedFraction: 0.94, rank: 1, providerStatus: "ok" }),
      metric("Monthly", { usedFraction: 1, rank: 2, providerStatus: "exhausted" }),
    ], spendSources: [] })
    assert.deepEqual(accountStatus(full, 0), { text: "100% used", tone: "error" })
    assert.deepEqual(metricBars(full, 0, false).map(({ reading, tone }) => [reading, tone]), [["0% used", undefined], ["94% used", undefined], ["100% used", "error"]])
  })

  test("a Flywheel cap colors the count reading only when it is full and current", () => {
    const observation = { state: "supported", providerStatus: "ok", observedAtMs: 0, metrics: [metric("Credits", { used: count(1000, "credits") })], spendSources: [] } as const
    assert.deepEqual(accountStatus(subscription(observation), 0), { text: `${(1000).toLocaleString()} credits used` })
    const source = { ...subscription(observation), allowanceCap: { metricKey: "credits", value: 1000 } }
    assert.deepEqual(accountStatus(source, 0), { text: "100% used", tone: "error" })
    assert.deepEqual(metricBars(source, 0, false).map(({ reading, tone, note }) => [reading, tone, note]), [["100% used", "error", "Flywheel cap"]])
    const retained = { ...source, observation: { ...observation, state: "stale" as const, providerStatus: "exhausted" as const } }
    assert.deepEqual(accountStatus(retained, 0), { text: "100% used", tone: "warn" })
  })
})

describe("activityLines", () => {
  test("marks partial month coverage independently of unsettled usage", () => {
    const source = subscription({ state: "pending" })
    if (source.activity.state !== "available") throw new Error("Expected activity fixture")
    const lines = activityLines({ ...source, activity: { ...source.activity, partial: true, incomplete: false, trackingStartMs: new Date(2026, 8, 5).getTime() } })
    assert.ok(lines[0]?.value?.includes("counted since Sep 5"))
    assert.ok(lines.every((line) => line.label !== "Some ended requests are not counted yet"))
    assert.deepEqual(lines.slice(-1), [
      { label: "Usage ledger unavailable", tone: "warn" },
    ])
  })
  test("keeps this month named when the ledger is unavailable", () => {
    const lines = activityLines({ ...subscription({ state: "pending" }), activity: { state: "ledger-unavailable" } })
    assert.equal(lines[0]?.label, "This month")
    assert.equal(lines[1]?.label, "Usage ledger unavailable")
  })
  test("keeps each limit subtotal separate from the month", () => {
    const source = subscription({ state: "pending" })
    const withWindows: Subscription = { ...source, quotaAccounting: { state: "available", windows: [
      { state: "available", metricKey: "weekly", startMs: 1, endMs: 2, trackingStartMs: 1, partial: false, attempts: 2, unmeasuredAttempts: 1, partialAttempts: 0, cacheComplete: true, tokens: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 3 }, includedValueUsd: 3, priceUnavailable: false },
      { state: "window-unavailable", metricKey: "monthly" },
    ] } }
    const first = withWindows.quotaAccounting
    if (first.state !== "available" || first.windows[0]?.state !== "available" || source.activity.state !== "available") throw new Error("Expected measured activity")
    const partial = { ...first.windows[0], trackingStartMs: new Date(2026, 8, 30).getTime(), partial: true }
    const rollover: Subscription = { ...source, activity: { ...source.activity, trackingStartMs: partial.trackingStartMs, estimatedBilledUsd: 0, includedValueUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 } }, quotaAccounting: { state: "available", windows: [partial, { ...partial, metricKey: "monthly" }] } }
    const month = activityLines(rollover)
    assert.deepEqual(month.slice(2, 5), [
      { label: "Money spent", value: "$0.00" },
      { label: "Subscription value", value: "~$0.00" },
      { label: "Tokens", value: "0" },
    ])
    assert.ok(!month.find(line => line.label === "This month")?.value?.includes("counted since"))
    const limits = ["weekly", "monthly"].map(key => windowActivity(rollover, key))
    assert.ok(limits.every(line => line && !line.includes("partial window")))
    assert.deepEqual(month[0], { label: "Partial windows counted since Sep 30" })
    assert.ok(limits.every(line => !line?.includes("counted since")))
    const lines = activityLines(withWindows)
    assert.equal(lines[0]?.label, "This month")
    assert.deepEqual(lines.slice(1), [
      { label: "Money spent", value: "$4.00" },
      { label: "Subscription value", value: "~$12.00" },
      { label: "Tokens", value: "18" },
      { label: "price unavailable", tone: "warn" },
      { label: "Some ended requests are not counted yet", tone: "warn" },
    ])
    assert.equal(windowActivity(withWindows, "weekly"), "Through Flywheel: 3 tokens, ~$3.00 at API prices · 1 unmeasured")
    assert.equal(windowActivity(withWindows, "monthly"), "Window usage unavailable")
  })
})

describe("consentStatus", () => {
  test("only a pending paid-use question outranks an accepted mode on the same account", () => {
    const auth = (enablement: "enabled" | "disabled", decision: "accepted" | "declined" = "accepted") => ({
      providers: [],
      warnings: [],
      profile: { id: "p", displayName: "Personal", source: "default" as const, availableProfiles: [] },
      subscriptionSpendConsent: {
        kind: "available" as const,
        profileId: "p",
        usageGeneration: 1,
        authorityIncarnation: "a",
        authorityRevision: 1,
        accounts: [{
          accountCorrelationId: "acct-1",
          providerId: "copilot",
          providerDisplayName: "Copilot",
          providerStatus: "ok" as const,
          modes: [
            { mode: "prepaid" as const, envelopeId: "e1", evidence: { kind: "prepaid" as const, availability: "funded" as const }, decision },
            { mode: "automatic" as const, envelopeId: "e2", evidence: { kind: "automatic-billing" as const, enablement }, decision: "unreviewed" as const },
          ],
        }],
      },
    })
    const source = subscription({ state: "supported", plan: "Pro", tier: "individual", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [] })
    assert.equal(accountSubtitle(source, auth("enabled")), "Pro individual · octocat · Paid use needs your answer")
    assert.equal(accountSubtitle(source, auth("disabled")), "Pro individual · octocat · Paid use allowed")
    assert.equal(accountSubtitle(source, auth("disabled", "declined")), "Pro individual · octocat · Paid use off")
    assert.equal(accountSubtitle(source, undefined), "Pro individual · octocat")
    assert.equal(consentStatus(auth("enabled"), "copilot", "other"), undefined)
  })
})

describe("spendRows", () => {
  test("leads with the total and lists each source's models", () => {
    const spend: UsageSpendResult = {
      kind: "usage.spend",
      range: "7d",
      profileId: "p",
      authorityIncarnation: "a",
      revision: 1,
      generation: 1,
      asOf: 0,
      startMs: 0,
      endMs: 1,
      trackingStartMs: 0,
      partial: false,
      incomplete: false,
      estimatedBilledUsd: 1.5,
      includedValueUsd: 3,
      sources: [{
        kind: "subscription",
        providerId: "copilot",
        sourceId: "acct-1",
        label: "Copilot",
        active: true,
        spendModes: ["included"],
        attempts: 2, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true,
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 15 },
        estimatedBilledUsd: 0,
        includedValueUsd: 3,
        priceUnavailable: false,
        models: [{ model: "gpt", attempts: 2, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 15 }, estimatedBilledUsd: 0, includedValueUsd: 3, priceUnavailable: false }],
      }],
    }
    const rows = spendRows(spend)
    assert.deepEqual(rows.map(row => row.label), ["Total", "Copilot", "gpt"])
    assert.equal(rows[0]?.summary.estimatedBilledUsd, 1.5)
    assert.equal(spendDetail(rows[2]!.summary), "2 requests, 10 input, 0.0% from cache, 0 cached, 10 uncached, 5 output")
    const unreported = spendRows({ ...spend, sources: spend.sources.map(source => ({ ...source, cacheComplete: false, models: source.models.map(model => ({ ...model, cacheComplete: false })) })) })
    for (const row of unreported) assert.equal(spendDetail(row.summary), "2 requests, 10 input, cache use unavailable, 5 output")
    assert.equal(spendDetail({ ...unreported[0]!.summary, tokens: { ...unreported[0]!.summary.tokens, input: 7, cacheWrite: 3 } }), "2 requests, 10 input, cache use unavailable, 3 cache writes, 5 output")
    assert.equal(spendDetail({ ...rows[0]!.summary, attempts: 12, partialAttempts: 1, unmeasuredAttempts: 2, priceUnavailable: true, tokens: { input: 20, output: 6, cacheRead: 70, cacheWrite: 10, reasoning: 3, total: 106 } }), "12 measured requests, 100 input, 70.0% from cache, 70 cached, 30 uncached (10 cache writes), 6 output, 1 partial, 2 unmeasured, price unavailable")
  })
})
