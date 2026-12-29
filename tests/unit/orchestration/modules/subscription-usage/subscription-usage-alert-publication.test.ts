import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AccessProviderDefinition } from "../../../../../src/infra/providers/llm/access/access-provider.js"
import type { SubscriptionUsageReport } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js"
import { hostedHere } from "../../../../../src/infra/process/workers/worker-methods.js"
import { createUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority.js"
import { servedUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority-host.js"
import { createUsageAppService as createFlywheelAppService } from "../../../../helpers/usage-app-service.js"
import { createFrontendProjection } from "../../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { createSubscriptionUsageService } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { createSubscriptionUsageServicePool } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service-pool.js"
import { registry } from "../../auth/provider-observations/_service-fixtures.js"
import { fakeManager, fakeProjections, fakeSessionStore, runtimeSupervisor } from "../../app-service/app-service-doubles.js"

const roots: string[] = []

const provider: AccessProviderDefinition = {
  id: "test-subscription",
  displayName: "Test subscription",
  shortName: "Test",
  billing: "subscription",
  rank: 1,
  configHints: [],
  catalogId: undefined,
  auth: { kind: "oauth", credentialId: "test-subscription", flow: "device-code", statusRank: 1, start: async () => { throw new Error("test provider has no login") } },
  cli: { name: "test" },
  staticModelUnavailableReason: () => undefined,
}

function report(observedAtMs: number, usedFraction: number): SubscriptionUsageReport {
  return {
    providerId: provider.id,
    instanceId: "account",
    identity: "test-identity",
    providerStatus: "ok",
    observedAtMs,
    metrics: [{
      metricKey: "requests",
      label: "Requests",
      scope: { kind: "account" },
      rank: 0,
      timing: { kind: "exact", startMs: observedAtMs - 1_000, endMs: observedAtMs + 1_000 },
      remaining: { kind: "count", value: Math.round(100 * (1 - usedFraction)), unit: "requests", provenance: "provider", precision: "exact" },
      limit: { kind: "count", value: 100, unit: "requests", provenance: "provider", precision: "exact" },
      usedFraction,
    }],
  }
}


const openStores: Array<{ dispose(): void }> = []
function trackStore<T extends { dispose(): void }>(store: T): T {
  openStores.push(store)
  return store
}

afterEach(() => {
  // Stores first: an open database file keeps its directory undeletable on
  // Windows, so a store outliving its profile directory fails the teardown.
  for (const store of openStores.splice(0)) store.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function appService(profileDir: string, subscriptionUsage: ReturnType<typeof createSubscriptionUsageService>, now: () => number) {
  const sessionStore = fakeSessionStore(new Map())
  const manager = fakeManager()
  const projections = fakeProjections()
  const configView = { ...projections.config.view(), diagnostics: [] }
  return createFlywheelAppService({
    projection: createFrontendProjection({ sessionStore, manager, projectRoot: profileDir }),
    projectRoot: profileDir,
    runtimeSupervisor: runtimeSupervisor(),
    bus: createRuntimeUiBus(),
    subscriptionUsage: {
      acquireScope: async () => ({ profile: { id: "default", directory: profileDir }, service: subscriptionUsage, release: async () => {} }),
      subscribePublications: () => () => {},
    },
    now,
    ...projections,
    config: { ...projections.config, view: () => configView, refresh: async () => configView },
  })
}
describe("subscription usage current query", () => {
  test("answers the last saved reading, marked as being checked, until the current generation polls", async () => {
    const profileDir = mkdtempSync(join(realpathSync(tmpdir()), "flywheel-current-freshness-"))
    roots.push(profileDir)
    writeFileSync(join(profileDir, "auth.json"), JSON.stringify({
      [provider.id]: [{ id: "account", identity: "test-identity", lineageId: "11111111-1111-4111-8111-111111111111", credential: { type: "oauth", access: "access", refresh: "refresh", expires: 9_999_999_999 } }],
    }))
    let now = 10_000
    const providerRegistry = registry([provider], new Map([[provider.id, async () => ({ kind: "success" as const, report: { ...report(now, 0.5), resetCredits: { availableCount: 1, credits: [{ id: "credit", resetType: "codex_rate_limits", status: "available", expiresAtMs: null }] } } })]]))
    const authority = trackStore(createUsageAuthority({ profileDir, profileId: "default", now: () => now }))
    const subscriptionUsage = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory: profileDir }), registry: () => providerRegistry, thresholds: () => [], now: () => now,
      authorityHost: () => hostedHere(servedUsageAuthority(authority)),
    })
    const service = appService(profileDir, subscriptionUsage, () => now)
    const pool = createSubscriptionUsageServicePool({ create: () => subscriptionUsage })
    await pool.acquire({ id: "default", directory: profileDir })

    const account = async (freshnessMs?: number) => {
      const { sources } = await service.query({ type: "usage.accounts", scope: { kind: "defaults" }, ...(freshnessMs === undefined ? {} : { freshnessMs }) })
      const source = sources.find(({ kind }) => kind === "subscription")
      if (source?.kind !== "subscription") throw new Error("Expected a subscription")
      return source
    }
    // Nothing was saved yet, so the reading is not known.
    expect((await account()).observation).toEqual({ state: "pending" })
    await subscriptionUsage.check({ forceRefresh: true })
    const checked = await account()
    expect(checked).toMatchObject({ observation: { state: "supported" }, bankedResets: { availableCount: 1 } })
    if (checked.observation.state !== "supported") throw new Error("Expected a checked reading")
    expect(checked.observation).not.toHaveProperty("checking")
    await subscriptionUsage.refresh()
    expect(await account(1_000)).toEqual({ ...checked, observation: { ...checked.observation, checking: true } })
    now += 1
    const old = await account(0)
    expect(old).toMatchObject({ observation: { state: "stale", checking: true }, bankedResets: checked.bankedResets })
    // The person saw a reading that nobody has checked for these accounts yet.
    const { incarnation, revision } = await subscriptionUsage.authority.call("metadata")
    expect(await service.dispatch({ type: "usage.apply_reset", scope: { kind: "defaults" }, sourceId: old.sourceId, authorityIncarnation: incarnation, revision, redeemRequestId: "request" })).toEqual({ kind: "stale" })
    expect((await account()).observation).not.toHaveProperty("checking")

    const finishRemoval = await pool.closeProfile("default")
    finishRemoval()
    expect(() => authority.revision()).toThrow("disposed")
  })
})

describe("subscription usage history query", () => {
  test("selects the lowest remaining-only sample as peak usage and preserves its native values", async () => {
    const profileDir = mkdtempSync(join(realpathSync(tmpdir()), "flywheel-history-peak-"))
    roots.push(profileDir)
    writeFileSync(join(profileDir, "auth.json"), JSON.stringify({
      [provider.id]: [{ id: "account", identity: "test-identity", lineageId: "11111111-1111-4111-8111-111111111111", credential: { type: "oauth", access: "access", refresh: "refresh", expires: 9_999_999_999 } }],
    }))
    const now = Date.UTC(2026, 0, 2, 12)
    const providerRegistry = registry([provider], new Map([[provider.id, async () => ({ kind: "success" as const, report: report(now - 3 * 60 * 60_000, 0.5) })]]))
    const usageStore = trackStore(createUsageAuthority({ profileDir, profileId: "default", now: () => now }))
    const subscriptionUsage = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory: profileDir }), registry: () => providerRegistry, thresholds: () => [], now: () => now,
      authorityHost: () => hostedHere(servedUsageAuthority(usageStore)),
    })
    await subscriptionUsage.check({ forceRefresh: true })
    const native = (remaining: number, observedAtMs: number) => ({
      providerId: provider.id, instanceId: "account", identity: "test-identity", providerStatus: "ok" as const, observedAtMs,
      metrics: [{ metricKey: "requests", label: "Requests", scope: { kind: "account" as const }, rank: 0, timing: { kind: "exact" as const, startMs: now - 86_400_000, endMs: now + 1 }, remaining: { kind: "count" as const, value: remaining, unit: "requests", provenance: "provider" as const, precision: "exact" as const }, limit: { kind: "count" as const, value: 100, unit: "requests", provenance: "provider" as const, precision: "exact" as const } }],
    })
    usageStore.record(native(20, now - 2 * 60 * 60_000))
    usageStore.record(native(80, now - 60 * 60_000))
    const service = appService(profileDir, subscriptionUsage, () => now)

    const result = await service.query({ type: "usage.history", scope: { kind: "defaults" }, range: "24h" })
    expect(result.startMs).toBe(now - 86_400_000)
    expect(result.sources[0]?.latest[0]?.remaining?.value).toBe(80)
    expect(result.sources[0]?.peak[0]?.remaining?.value).toBe(20)
    expect(result.sources[0]?.peak[0]?.limit?.value).toBe(100)

    subscriptionUsage.closeAdmission()
    await subscriptionUsage.settled()
  })
})
