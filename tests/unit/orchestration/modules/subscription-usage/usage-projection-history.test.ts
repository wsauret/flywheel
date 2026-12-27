import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { runtimeQueryResultSchema } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"

import type { UsageHourlySpend } from "../../../../../src/infra/providers/llm/usage/usage-authority.js"
import { projectUsageAccounts, projectUsageHistory, projectUsageSpend, type CurrentUsageObservationSet, type MeteredUsageSource } from "../../../../../src/orchestration/modules/subscription-usage/usage-projection.js"
import { historyAccount } from "../../../../../src/orchestration/modules/subscription-usage/usage-history.js"
import { subscriptionSpendAccountCorrelationId } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"

/** History carries spend by hour for every source the ledger attributed, so a
 *  metered key, which has no provider window to sample, still has a history. */

const HOUR = 3_600_000
const metadata = { profileId: "p", authorityIncarnation: "a", revision: 1, generation: 1, asOf: 10 * HOUR }
const current: CurrentUsageObservationSet = { ...metadata, accounts: [] }
const key: MeteredUsageSource = { kind: "metered", sourceId: "lineage-1", providerId: "anthropic", label: "Anthropic", spendMode: "direct_api" }

function group(hourStartMs: number, estimatedUsd: number, classification: "real_spend" | "subscription_equivalent"): UsageHourlySpend["groups"][number] {
  return { hourStartMs, providerId: "anthropic", credentialLineage: "lineage-1", spendMode: "direct_api", model: "claude", classification, attempts: 1, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, estimatedUsd, priceUnavailable: false }
}

describe("projectUsageHistory", () => {
  test("keeps account numbers across views and distinguishes inactive sources separately", () => {
    const accounts = ["first", "second"].map((instanceId) => ({ providerId: "claude", instanceId, identity: `${instanceId}@example.com` }))
    const observed = { ...metadata, accounts: accounts.map((account) => ({ ...account, state: "pending" as const })) }
    const input = { metadata, current: observed, metered: [], providerDisplayName: () => "Anthropic", metricDetail: () => false }
    const entry = { ...group(HOUR, 2, "subscription_equivalent"), providerId: "claude", instanceId: "second", spendMode: "included" as const }
    const entries = { start: new Date(0).toISOString(), end: new Date(metadata.asOf).toISOString(), groups: [entry, { ...entry, instanceId: "former-a" }, { ...entry, instanceId: "former-b" }] }
    const spend = projectUsageSpend({ ...input, range: "24h", entries, trackingStart: entries.start, incomplete: false })
    const usage = projectUsageAccounts({ ...input, activity: spend, quotaBySource: new Map(), allowanceCaps: new Map() })
    const history = projectUsageHistory({ ...input, history: { range: "24h", startMs: 0, endMs: metadata.asOf, accounts: accounts.map((account) => historyAccount(account, [], 0, metadata.asOf)) }, spend: entries })
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.spend"))(spend)).toEqual(spend)
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.history"))(history)).toEqual(history)
    expect(spend.sources.map(source => source.identity)).toEqual(["second@example.com", undefined, undefined])
    expect(history.sources.map(source => source.identity)).toEqual(["first@example.com", "second@example.com"])
    expect(usage.sources.map(({ label }) => label)).toEqual(["Anthropic 1", "Anthropic 2"])
    expect(history.sources.map(({ label }) => label)).toEqual(["Anthropic 1", "Anthropic 2"])
    expect(spend.sources.map(({ label, active }) => [label, active])).toEqual([["Anthropic 2", true], ["Anthropic 1", false], ["Anthropic 2", false]])
  })

  test("names a stored metric from the active reading without changing its history", () => {
    const account = { providerId: "chatgpt", instanceId: "first" }
    const metric = { metricKey: "primary_window", label: "Primary window", rank: 0, scope: { kind: "account" as const }, timing: { kind: "unavailable" as const }, usedFraction: 0.3 }
    const sample = { ...account, subjectDigest: "v1:example", hourStartMs: HOUR, observedAtMs: HOUR, readerGeneration: 1, providerStatus: "ok" as const, metrics: [metric], spendSources: [] }
    const observed = { ...metadata, accounts: [{ ...sample, state: "supported" as const, metrics: [{ ...metric, label: "5-hour limit", usedFraction: 0.4 }] }] }
    const history = projectUsageHistory({ metadata, current: observed, metered: [], providerDisplayName: () => "ChatGPT", metricDetail: () => false, history: { range: "24h", startMs: 0, endMs: metadata.asOf, accounts: [historyAccount(account, [sample], 0, metadata.asOf)] }, spend: undefined })
    expect(history.sources[0]?.latest[0]).toMatchObject({ label: "5-hour limit", usedFraction: 0.3 })
    expect(metric.label).toBe("Primary window")
  })

  test("keeps hourly billed and covered spend separate for a key and a metered account", () => {
    const sourceId = subscriptionSpendAccountCorrelationId("p", "claude", "uuid-enterprise")
    const account: MeteredUsageSource = { kind: "metered", sourceId, providerId: "claude", label: "Anthropic Sub", spendMode: "direct_api", identity: "enterprise@example.com" }
    const attributed = { ...group(HOUR, 2, "real_spend"), providerId: "claude", instanceId: "uuid-enterprise", credentialLineage: "uuid-enterprise" }
    const hourly: UsageHourlySpend = { start: "", end: "", groups: [
      group(HOUR, 0.25, "real_spend"), attributed, group(HOUR, 0.5, "real_spend"), group(2 * HOUR, 1, "subscription_equivalent"),
    ] }
    const history = projectUsageHistory({ metadata, history: { range: "24h", startMs: 0, endMs: 10 * HOUR, accounts: [] }, spend: hourly, current, metered: [key, account], providerDisplayName: (id) => id, metricDetail: () => false })
    expect(history.sources).toMatchObject([
      { sourceId: "lineage-1", kind: "metered", label: "Anthropic", count: 0, samples: [], spend: [{ hourStartMs: HOUR, billedUsd: 0.75, includedUsd: 0 }, { hourStartMs: 2 * HOUR, billedUsd: 0, includedUsd: 1 }] },
      { sourceId, kind: "metered", spend: [{ hourStartMs: HOUR, billedUsd: 2, includedUsd: 0 }] },
    ])

    // A model whose provider did not report cache reads makes its own and its source's cache detail unknown.
    const unreported = { ...attributed, model: "gpt", cacheComplete: false }
    const spend = projectUsageSpend({ metadata, range: "24h", entries: { start: new Date(0).toISOString(), end: new Date(10 * HOUR).toISOString(), groups: [attributed, unreported] }, trackingStart: new Date(0).toISOString(), incomplete: false, current, metered: [account], providerDisplayName: (id) => id })
    expect(spend.sources).toEqual([expect.objectContaining({ sourceId, kind: "metered", label: "Anthropic Sub", active: true, estimatedBilledUsd: 4, cacheComplete: false })])
    expect(spend.sources[0]?.identity).toBeUndefined()
    expect(spend.sources[0]?.models.map(({ model, cacheComplete }) => [model, cacheComplete])).toEqual([["claude", true], ["gpt", false]])
  })

  test("a source without an open store has no spend and is still listed", () => {
    const result = projectUsageHistory({ metadata, history: { range: "24h", startMs: 0, endMs: 10 * HOUR, accounts: [] }, spend: undefined, current, metered: [key], providerDisplayName: (id) => id, metricDetail: () => false })
    expect(result.sources[0]?.spend).toEqual([])
  })
})
