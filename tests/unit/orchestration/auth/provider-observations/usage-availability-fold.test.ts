import { describe, expect, test } from "bun:test"
import type { AccessProviderCandidate } from "../../../../../src/infra/providers/llm/access/access-provider.js"
import type { SubscriptionUsageMetric } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js"
import { createProviderAvailability } from "../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability.js"
import type { SubscriptionUsagePublishedSnapshot } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { foldSubscriptionUsageIntoAvailability } from "../../../../../src/orchestration/auth/provider-observations/usage-availability-fold.js"

const NOW_MS = 1_000_000
const RESET_MS = NOW_MS + 3_600_000

function primaryWindow(usedFraction: number): SubscriptionUsageMetric {
  return { metricKey: "primary_window", label: "Primary window", scope: { kind: "account" }, rank: 0, usedFraction, timing: { kind: "exact", startMs: NOW_MS - 1_000, endMs: RESET_MS } }
}
function published(accounts: SubscriptionUsagePublishedSnapshot["accounts"]): SubscriptionUsagePublishedSnapshot {
  return { generation: 1, profileId: "Personal", profileDirectory: "/scratch/personal", checkedAtMs: NOW_MS, thresholds: [], accounts }
}
function report(providerId: string, instanceId: string, usedFraction: number, observedAtMs = NOW_MS) {
  return { providerId, instanceId, subjectDigest: "digest", providerStatus: "ok" as const, observedAtMs, readerGeneration: 1, metrics: [primaryWindow(usedFraction)], spendSources: [] }
}
const candidate = (providerId: string, instanceId: string): AccessProviderCandidate => ({ kind: "subscription", providerId, instanceId, spendMode: "included" })

describe("usage availability fold", () => {
  test("a ChatGPT report at its limit suppresses that account; other accounts and providers keep their standing", () => {
    const owner = createProviderAvailability({ now: () => NOW_MS })
    foldSubscriptionUsageIntoAvailability(owner, published([
      { kind: "supported", account: { providerId: "chatgpt", instanceId: "capped" }, snapshot: report("chatgpt", "capped", 1) },
      { kind: "supported", account: { providerId: "chatgpt", instanceId: "fresh" }, snapshot: report("chatgpt", "fresh", 0.4) },
      { kind: "unsupported", account: { providerId: "chatgpt", instanceId: "unread" } },
      { kind: "supported", account: { providerId: "github_copilot", instanceId: "copilot" }, snapshot: report("github_copilot", "copilot", 1) },
    ]))
    const capped = candidate("chatgpt", "capped"); const fresh = candidate("chatgpt", "fresh"); const unread = candidate("chatgpt", "unread"); const copilot = candidate("github_copilot", "copilot")
    const view = owner.forCandidates("Personal", [capped, fresh, unread, copilot])
    expect(view.chatGptStanding(capped)).toEqual({ kind: "suppressed", exhaustion: { exhaustedAtMs: NOW_MS, resetsAtMs: RESET_MS, hold: { kind: "usage_limit", stated: true } } })
    expect(view.chatGptStanding(fresh).kind).toBe("live")
    expect(view.chatGptStanding(unread).kind).toBe("live")
    expect(view.genericQuotaStanding(copilot).kind).toBe("live")
  })

  test("a reading taken after a spent mark lifts the mark when no window reads full, for an account whose provider has one quota row, and so does each spent model's row", () => {
    let nowMs = NOW_MS
    const owner = createProviderAvailability({ now: () => nowMs })
    const reset = candidate("claude_agent_sdk", "reset"); const full = candidate("claude_agent_sdk", "full"); const stale = candidate("claude_agent_sdk", "stale"); const unread = candidate("claude_agent_sdk", "unread")
    const view = owner.forCandidates("Personal", [reset, full, stale, unread])
    for (const account of [reset, full, stale, unread]) view.markQuotaExhausted(account, RESET_MS)
    for (const account of [reset, full]) view.markQuotaExhausted(account, RESET_MS, "fable")
    nowMs = NOW_MS + 60_000
    foldSubscriptionUsageIntoAvailability(owner, published([
      { kind: "supported", account: { providerId: "claude_agent_sdk", instanceId: "reset" }, snapshot: report("claude_agent_sdk", "reset", 0.02, nowMs) },
      { kind: "supported", account: { providerId: "claude_agent_sdk", instanceId: "full" }, snapshot: report("claude_agent_sdk", "full", 1, nowMs) },
      { kind: "supported", account: { providerId: "claude_agent_sdk", instanceId: "stale" }, snapshot: report("claude_agent_sdk", "stale", 0.02, NOW_MS) },
      { kind: "unsupported", account: { providerId: "claude_agent_sdk", instanceId: "unread" } },
    ]))
    expect(view.genericQuotaStanding(reset)).toEqual({ kind: "live" })
    expect(view.genericQuotaStanding(reset, "fable")).toEqual({ kind: "live" })
    expect(view.genericQuotaStanding(full).kind).toBe("suppressed")
    expect(view.genericQuotaStanding(full, "fable").kind).toBe("suppressed")
    expect(view.genericQuotaStanding(stale).kind).toBe("suppressed")
    expect(view.genericQuotaStanding(unread).kind).toBe("suppressed")
  })

  test("a full window of one model lifts the account's spent mark when every window of the whole account is free, and holds each spent model's row and a stop of the extra-usage guard until every window is free (PI-MODEL-088)", () => {
    let nowMs = NOW_MS
    const owner = createProviderAvailability({ now: () => nowMs })
    const spent = candidate("claude_agent_sdk", "spent"); const stopped = candidate("claude_agent_sdk", "stopped")
    const view = owner.forCandidates("Personal", [spent, stopped], () => ["fable", "opus"])
    view.markQuotaExhausted(spent, RESET_MS)
    view.markQuotaExhausted(spent, RESET_MS, "fable")
    view.markExtraUsageStop(stopped, RESET_MS)
    const window = (metricKey: string, usedFraction: number, scope: SubscriptionUsageMetric["scope"] = { kind: "account" }): SubscriptionUsageMetric =>
      ({ metricKey, label: metricKey, scope, rank: 0, usedFraction, timing: { kind: "exact", startMs: NOW_MS - 1_000, endMs: RESET_MS } })
    const fold = (metrics: readonly SubscriptionUsageMetric[]) => {
      nowMs += 60_000
      foldSubscriptionUsageIntoAvailability(owner, published(["spent", "stopped"].map((instanceId) => ({
        kind: "supported" as const, account: { providerId: "claude_agent_sdk", instanceId },
        snapshot: { ...report("claude_agent_sdk", instanceId, 0, nowMs), metrics: [...metrics] },
      }))))
    }

    fold([window("five_hour", 0), window("seven_day", 0.02), window("seven_day_overage_included", 1, { kind: "feature", featureKey: "Fable" })])
    expect(view.genericQuotaStanding(spent)).toEqual({ kind: "live" })
    expect(view.genericQuotaStanding(spent, "opus")).toEqual({ kind: "live" })
    expect(view.genericQuotaStanding(spent, "fable").kind).toBe("suppressed")
    expect(view.genericQuotaStanding(stopped).kind).toBe("suppressed")

    fold([window("five_hour", 0), window("seven_day", 0.02), window("seven_day_overage_included", 0.1, { kind: "feature", featureKey: "Fable" })])
    expect(view.genericQuotaStanding(spent, "fable")).toEqual({ kind: "live" })
    expect(view.genericQuotaStanding(stopped)).toEqual({ kind: "live" })
  })
})
