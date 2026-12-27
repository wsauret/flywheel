import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { UsageAccountSource, UsageHistorySource, UsageSpendResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { accountStatus, accountSubtitle, activityLines, consentStatus, detailMetricCount, describeMetric, metricBars, prepaidBalanceLines, providerNotice, spendGroups, tokenLines } from "./usage-format.js"

/** Usage is rendered in the provider's own terms. These hold the projection to
 *  that rule: a pair reads as a fraction, a fraction as a percentage, a bare
 *  value as itself, and nothing is invented for a half the provider never sent. */

type Metric = UsageHistorySource["latest"][number]
type Value = NonNullable<Metric["used"]>

const exact = { provenance: "provider", precision: "exact" } as const
const count = (value: number, unit: string): Value => ({ kind: "count", value, unit, ...exact })
const money = (value: number, currency: string): Value => ({ kind: "money", value, currency, ...exact })
const metric = (label: string, values: Partial<Pick<Metric, "used" | "limit" | "remaining" | "usedFraction">> = {}): Metric =>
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
  test("a banked reset does not displace the first window's use or provider warning", () => {
    const source = {
      ...subscription({ state: "supported", providerStatus: "warning", observedAtMs: 0, metrics: [
        { ...metric("Monthly", { usedFraction: 0.1 }), rank: 1 },
        metric("Weekly", { usedFraction: 0.9 }),
      ], spendSources: [] }),
      bankedResets: { availableCount: 1, credits: [{ expiresAtMs: 3 * 86_400_000 }] },
    }
    assert.deepEqual(accountStatus(source), { text: "90% used", tone: "warn" })
    assert.equal(providerNotice(source), undefined)
  })

  test("sign-out warns, but a failed reading reports the provider's error", () => {
    assert.deepEqual(accountStatus(subscription({ state: "expired-auth" })), { text: "Signed out", tone: "warn" })
    const failed = subscription({ state: "failure", message: "request failed" })
    assert.deepEqual(accountStatus(failed), { text: "Reading failed", tone: "error" })
    assert.deepEqual(providerNotice(failed), { label: "Reading failed", detail: "request failed", tone: "error" })
  })

  test("a metered account is metered, with its route beneath and never its id", () => {
    const source: UsageAccountSource = { kind: "metered", sourceId: "3a091b88", providerId: "anthropic", label: "Anthropic", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api" }
    assert.deepEqual(accountStatus(source), { text: "Metered" })
    assert.equal(accountSubtitle(source, undefined), "Direct API")
  })

  test("a metered key whose provider reports a balance reads as what is left, or that none is left", () => {
    const keyed = (observation: NonNullable<Extract<UsageAccountSource, { kind: "metered" }>["observation"]>): UsageAccountSource => ({ kind: "metered", sourceId: "4b1a", providerId: "deepseek", label: "DeepSeek", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api", observation })
    assert.deepEqual(accountStatus(keyed({ state: "supported", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [{ kind: "prepaid", availability: "funded", remaining: money(20, "USD") }] })), { text: `${(20).toLocaleString(undefined, { style: "currency", currency: "USD" })} left` })
    assert.deepEqual(accountStatus(keyed({ state: "supported", providerStatus: "exhausted", observedAtMs: 0, metrics: [], spendSources: [{ kind: "prepaid", availability: "empty" }] })), { text: "No balance left", tone: "error" })
    assert.deepEqual(accountStatus(keyed({ state: "failure", message: "boom" })), { text: "Reading failed", tone: "error" })
  })

  test("a metered key with several balances reads as the first in its row and lists every one in its detail, under the provider's notice", () => {
    const left = (value: number, currency: string) => `${value.toLocaleString("en-US", { style: "currency", currency })} left`
    const source: UsageAccountSource = { kind: "metered", sourceId: "4b1a", providerId: "deepseek", label: "DeepSeek", active: true, activity: { state: "ledger-unavailable" }, spendMode: "direct_api", observation: { state: "stale", message: "older reading", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [
      { kind: "prepaid", availability: "funded", remaining: money(1234.5, "CNY") },
      { kind: "prepaid", availability: "funded", remaining: money(20, "USD") },
    ] } }
    assert.deepEqual(accountStatus(source), { text: left(1234.5, "CNY"), tone: "warn" })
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
    assert.deepEqual(accountStatus(source), { text: "100% used", tone: "error" })
    assert.deepEqual(metricBars(source, 0, false), [{ metricKey: "weekly", label: "Weekly", reading: "100% used", fraction: 1, note: "Resets in 5 hours", tone: "error" }])
    assert.equal(detailMetricCount(source), 2)
    assert.deepEqual(metricBars(source, 0, true).map(bar => bar.label), ["Weekly", "Spark primary", "Spark secondary"])
  })

  test("a full secondary window does not color a partial primary window", () => {
    const source = subscription({ state: "supported", providerStatus: "exhausted", observedAtMs: 0, metrics: [
      metric("Primary", { usedFraction: 0.21 }),
      metric("Secondary", { usedFraction: 1 }),
    ], spendSources: [] })
    assert.deepEqual(accountStatus(source), { text: "21% used" })
    assert.deepEqual(metricBars(source, 0, false).map(({ reading, tone }) => [reading, tone]), [["21% used", undefined], ["100% used", "error"]])
  })

  test("a Flywheel cap colors the count reading only when it is full and current", () => {
    const observation = { state: "supported", providerStatus: "ok", observedAtMs: 0, metrics: [metric("Credits", { used: count(1000, "credits") })], spendSources: [] } as const
    assert.deepEqual(accountStatus(subscription(observation)), { text: `${(1000).toLocaleString()} credits used` })
    const source = { ...subscription(observation), allowanceCap: { metricKey: "credits", value: 1000 } }
    assert.deepEqual(accountStatus(source), { text: "100% used", tone: "error" })
    assert.deepEqual(metricBars(source, 0, false).map(({ reading, tone, note }) => [reading, tone, note]), [["100% used", "error", "Flywheel cap"]])
    const retained = { ...source, observation: { ...observation, state: "stale" as const, providerStatus: "exhausted" as const } }
    assert.deepEqual(accountStatus(retained), { text: "100% used", tone: "warn" })
  })
})

describe("activityLines", () => {
  test("marks partial month coverage independently of unsettled usage", () => {
    const source = subscription({ state: "pending" })
    if (source.activity.state !== "available") throw new Error("Expected activity fixture")
    const lines = activityLines({ ...source, activity: { ...source.activity, partial: true, incomplete: false, trackingStartMs: new Date(2026, 8, 5).getTime() } })
    assert.ok(lines.some((line) => line.label === "Tracked from Sep 5 · partial month" && line.tone === "warn"))
    assert.ok(lines.every((line) => line.label !== "Some ended requests are not counted yet"))
    assert.deepEqual(lines.slice(-2), [
      { label: "Current usage windows" },
      { label: "Usage ledger unavailable", tone: "warn" },
    ])
  })
  test("keeps this month named when the ledger is unavailable", () => {
    const lines = activityLines({ ...subscription({ state: "pending" }), activity: { state: "ledger-unavailable" } })
    assert.equal(lines[0]?.label, "This month")
    assert.equal(lines[1]?.label, "Usage ledger unavailable")
  })
  test("keeps distinct current-window subtotals below this month", () => {
    const source = subscription({ state: "pending" })
    const lines = activityLines({ ...source, quotaAccounting: { state: "available", windows: [
      { state: "available", metricKey: "weekly", startMs: 1, endMs: 2, trackingStartMs: 1, partial: false, attempts: 2, unmeasuredAttempts: 1, partialAttempts: 0, cacheComplete: true, tokens: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 3 }, includedValueUsd: 3, priceUnavailable: false },
      { state: "window-unavailable", metricKey: "monthly" },
    ] } })
    assert.equal(lines[0]?.label, "This month")
    assert.deepEqual(lines.slice(1, 7), [
      { label: "Estimated billed", value: "$4.00" },
      { label: "Included value", value: "$12.00", detail: "8 measured requests" },
      { label: "Tokens", value: "18", detail: "cache read 2 · cache write 1 · reasoning 3" },
      { label: "Some ended requests are not counted yet", tone: "warn" },
      { label: "Some model prices are unavailable", tone: "warn" },
      { label: "Current usage windows" },
    ])
    // An unmeasured request is a counted coverage gap, not a warning or a tracking gap: the window stays fully tracked.
    assert.ok(lines.some((line) => line.label === "weekly included" && line.value === "$3.00" && line.detail === "2 measured requests · 1 unmeasured" && line.tone === undefined))
    assert.ok(lines.every((line) => !line.label.endsWith("partial window")))
    assert.ok(lines.some((line) => line.label === "monthly" && line.value === "Window unavailable"))
  })
})

describe("consentStatus", () => {
  test("only a pending paid-use question outranks an accepted mode on the same account", () => {
    const auth = (enablement: "enabled" | "disabled") => ({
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
            { mode: "prepaid" as const, envelopeId: "e1", evidence: { kind: "prepaid" as const, availability: "funded" as const }, decision: "accepted" as const },
            { mode: "automatic" as const, envelopeId: "e2", evidence: { kind: "automatic-billing" as const, enablement }, decision: "unreviewed" as const },
          ],
        }],
      },
    })
    const source = subscription({ state: "supported", plan: "Pro", tier: "individual", providerStatus: "ok", observedAtMs: 0, metrics: [], spendSources: [] })
    assert.equal(accountSubtitle(source, auth("enabled")), "Pro individual · octocat · Review required")
    assert.equal(accountSubtitle(source, auth("disabled")), "Pro individual · octocat · Paid use allowed")
    assert.equal(accountSubtitle(source, undefined), "Pro individual · octocat")
    assert.equal(consentStatus(auth("enabled"), "copilot", "other"), undefined)
  })
})

describe("spendGroups", () => {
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
    const groups = spendGroups(spend)
    assert.equal(groups[0]?.title, "Totals")
    assert.deepEqual(groups[0]?.lines[0], { label: "Estimated billed spend", value: "$1.50" })
    assert.equal(groups[1]?.title, "Copilot")
    assert.match(groups[1]?.summary ?? "", /\$3\.00 subscription-equivalent value · 15 tokens/)
    assert.deepEqual(groups[1]?.lines.at(-1), { label: "gpt", value: "15 tokens", detail: "2 measured requests · $0.00 billed · $3.00 subscription-equivalent value · 0.0% reported cache hit · 10 input (0 cached, 10 uncached, 0 writes) · 5 output" })
    // A model whose provider did not report cache reads states that, never a computed hit rate or zero cached input.
    const [source] = spend.sources
    if (source === undefined) throw new Error("Expected a spend source")
    const unreported = spendGroups({ ...spend, sources: [{ ...source, cacheComplete: false, models: source.models.map((model) => ({ ...model, cacheComplete: false })) }] })
    const totals = unreported[0]?.lines
    assert.deepEqual(totals?.find(line => line.label === "Reported cache hit rate"), { label: "Reported cache hit rate", value: "Unavailable", detail: "not reported for every request" })
    assert.equal(totals?.find(line => line.label === "Input tokens")?.value, "10")
    assert.equal(totals?.find(line => line.label === "Cached input")?.value, "Unavailable")
    assert.equal(totals?.find(line => line.label === "Uncached input")?.value, "Unavailable")
    assert.equal(totals?.find(line => line.label === "Cache writes")?.value, "Unavailable")
    assert.equal(unreported[1]?.lines.at(-1)?.detail, "2 measured requests · $0.00 billed · $3.00 subscription-equivalent value · cache detail not reported for every request · 10 input · 5 output")
  })
  test("weights cache hit rate by reported tokens and marks empty input", () => {
    const tokens = { input: 20, output: 6, cacheRead: 70, cacheWrite: 10, reasoning: 3, total: 106 }
    const measured = { attempts: 12, unmeasuredAttempts: 2, partialAttempts: 1, cacheComplete: true }
    const lines = tokenLines(tokens, measured)
    assert.deepEqual(lines.slice(0, -1).map(line => line.value), ["70.0%", "100", "70", "30", "10", "6"])
    assert.deepEqual(lines.at(-1), { label: "Requests", value: "14", detail: "12 measured requests (1 partial) · 2 unmeasured" })
    assert.equal(tokenLines({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 }, { attempts: 0, partialAttempts: 0, unmeasuredAttempts: 0, cacheComplete: true })[0]?.value, "No usage yet")
  })
})
