import { afterEach, describe, expect, test, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { createUsageAppService as createFlywheelAppService, type UsageAppServiceDeps as FlywheelAppServiceDeps } from "../../../../helpers/usage-app-service.js"
import { RuntimeProtocolRpc, runtimeQueryResultSchema } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { createFrontendProjection } from "../../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { createSubscriptionUsageService, type SubscriptionUsageService } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { hostedHere } from "../../../../../src/infra/process/workers/worker-methods.js"
import { servedUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority-host.js"
import { definition, registry } from "../../auth/provider-observations/_service-fixtures.js"
import { createUsageAuthority, type UsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority.js"
import type { UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js"
import { createInertSubscriptionUsageService } from "../../../../helpers/subscription-usage-service-fixture.js"
import { projectUsageAccounts, type MeteredUsageSource } from "../../../../../src/orchestration/modules/subscription-usage/usage-projection.js"
import { fakeManager, fakeProjections, fakeSessionStore, runtimeSupervisor } from "../../app-service/app-service-doubles.js"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function entry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    attemptId: crypto.randomUUID(), occurredAt: "2025-01-15T12:00:00.000Z", profileId: "default", currency: "USD", coverage: "complete",
    attribution: { kind: "candidate", providerId: "openai_api" }, spendMode: "direct_api",
    credentialLineage: "00000000-0000-4000-8000-000000000010", model: "gpt-5",
    tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0 }, classification: "real_spend",
    price: { kind: "priced", estimatedUsd: 3, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" },
    ...overrides,
  }
}

function usageService(authority: UsageAuthority, profileId = "default", onCheck: () => void = () => {}) {
  const generation = {
    generation: 1, profileId, profileDirectory: authority.dbFile, providerIds: ["chatgpt"], enabledModuleIds: [], readerProviderIds: ["chatgpt"],
    accounts: [{ providerId: "chatgpt", instanceId: "account-a", identity: "subject-a", label: "Personal" }], thresholds: [], identity: `generation:${profileId}`,
  }
  return createInertSubscriptionUsageService({ generation, authority, onCheck })
}

const meteredKey: MeteredUsageSource = { kind: "metered", sourceId: "00000000-0000-4000-8000-000000000010", providerId: "openai_api", label: "OpenAI", spendMode: "direct_api" }

function serviceFor(authority: UsageAuthority, onCheck: () => void = () => {}, incomplete = false, service?: SubscriptionUsageService, metered: () => readonly MeteredUsageSource[] = () => [meteredKey]) {
  const store = fakeSessionStore(new Map())
  const manager = fakeManager()
  const usage = service ?? usageService(authority, "default", onCheck)
  const deps = {
    projectRoot: "/project",
    projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: "/project" }),
    bus: createRuntimeUiBus(),
    ...fakeProjections(),
    runtimeSupervisor: runtimeSupervisor(),
    subscriptionUsage: {
      acquireScope: async () => ({ profile: { id: "default", directory: authority.dbFile }, service: usage, release: async () => {} }),
      subscribePublications: () => () => {},
    },
    meteredUsageSources: metered,
    usageProviderDisplayName: (providerId: string) => providerId === "chatgpt" ? "ChatGPT" : "OpenAI",
    usageIncomplete: async () => incomplete,
  } satisfies FlywheelAppServiceDeps
  return createFlywheelAppService(deps)
}

describe("unified Usage protocol", () => {
  test("reads the current revision without aggregating activity or checking providers", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    const authority = createUsageAuthority({ profileDir: root, profileId: "default" })
    const aggregate = spyOn(authority, "rangeEntries")
    const quotas = spyOn(authority, "accountsQuotaAccounting")
    let checks = 0
    const service = serviceFor(authority, () => { checks += 1 })
    try {
      const before = await service.query({ type: "usage.metadata", scope: { kind: "defaults" } })
      authority.append(entry())
      const after = await service.query({ type: "usage.metadata", scope: { kind: "defaults" } })
      expect(after).toMatchObject({ kind: "usage.metadata", profileId: "default", authorityIncarnation: before.authorityIncarnation, revision: before.revision + 1 })
      expect(aggregate).not.toHaveBeenCalled()
      expect(quotas).not.toHaveBeenCalled()
      expect(checks).toBe(0)
    } finally { aggregate.mockRestore(); quotas.mockRestore(); authority.dispose() }
  })

  test("says that a check of the present accounts ended, also when it failed and recorded nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    writeFileSync(join(root, "auth.json"), JSON.stringify({ chatgpt: [{ id: "account-a", identity: "subject-a", lineageId: "11111111-1111-4111-8111-111111111111", credential: { type: "oauth", access: "access", refresh: "refresh", expires: 9_999_999_999 } }] }))
    const authority = createUsageAuthority({ profileDir: root, profileId: "default" })
    const providers = registry([definition("chatgpt")], new Map([["chatgpt", async () => { throw new Error("provider down") }]]))
    const usage = createSubscriptionUsageService({ profile: () => ({ id: "default", directory: root }), registry: () => providers, thresholds: () => [], authorityHost: () => hostedHere(servedUsageAuthority(authority)) })
    const service = serviceFor(authority, undefined, false, usage)
    const scope = { kind: "defaults" } as const
    try {
      for (let generation = 0; generation < 2; generation++) {
        await usage.refresh()
        const during = await service.query({ type: "usage.metadata", scope })
        expect(during.checking).toBe(true)
        expect((await service.query({ type: "usage.accounts", scope })).checking).toBe(true)
        expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.metadata"))(during)).toEqual(during)
        await usage.check({ forceRefresh: true })
        const after = await service.query({ type: "usage.metadata", scope })
        expect(after).toMatchObject({ revision: during.revision, generation: during.generation })
        expect(after).not.toHaveProperty("checking")
        expect(await service.query({ type: "usage.accounts", scope })).not.toHaveProperty("checking")
      }
    } finally { await usage.settled(); authority.dispose() }
  })

  test("account activity starts empty and counts only the local calendar month before the exclusive end", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    const trackingStart = new Date(2025, 0, 20).getTime()
    const authority = createUsageAuthority({ profileDir: root, profileId: "default", now: () => trackingStart })
    try {
      const service = serviceFor(authority)
      for (const asOf of [trackingStart, trackingStart - 1]) {
        const result = await service.query({ type: "usage.accounts", scope: { kind: "defaults" }, asOf })
        expect(result.sources).toHaveLength(2)
        for (const source of result.sources) expect(source.activity).toMatchObject({
          state: "available", startMs: new Date(2025, 0, 1).getTime(), endMs: asOf,
          trackingStartMs: trackingStart, partial: true, attempts: 0, estimatedBilledUsd: 0, includedValueUsd: 0,
        })
        expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"))(result)).toEqual(result)
      }

      const asOf = new Date(2025, 1, 20, 12).getTime()
      authority.append(entry({
        occurredAt: new Date(2025, 0, 31, 23, 59).toISOString(),
        price: { kind: "priced", estimatedUsd: 1, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" },
      }))
      authority.append(entry({ occurredAt: new Date(2025, 1, 1).toISOString() }))
      authority.append(entry({
        occurredAt: new Date(asOf).toISOString(),
        price: { kind: "priced", estimatedUsd: 2, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" },
      }))
      const accounts = await service.query({ type: "usage.accounts", scope: { kind: "defaults" }, asOf })
      expect(accounts.sources.find((source) => source.kind === "metered")?.activity).toMatchObject({
        state: "available", startMs: new Date(2025, 1, 1).getTime(), endMs: asOf, attempts: 1, estimatedBilledUsd: 3,
      })
    } finally {
      authority.dispose()
    }
  })

  test("keeps unknown prices visible without marking the period incomplete", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    const authority = createUsageAuthority({ profileDir: root, profileId: "default", now: () => Date.parse("2025-01-01T00:00:00.000Z") })
    authority.append(entry())
    authority.append(entry({ attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", credentialLineage: "00000000-0000-4000-8000-000000000020", model: "gpt-4o", tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3 }, classification: "subscription_equivalent", price: { kind: "priced", estimatedUsd: 2, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" } }))
    authority.append(entry({ model: "unknown-model", price: { kind: "unavailable", reason: "missing catalog price" } }))
    let checkCalls = 0
    const service = serviceFor(authority, () => { checkCalls += 1 })

    const accounts = await service.query({ type: "usage.accounts", scope: { kind: "defaults" }, asOf: Date.parse("2025-01-20T00:00:00.000Z") })
    const spend = await service.query({ type: "usage.spend", scope: { kind: "defaults" }, asOf: Date.parse("2025-01-20T00:00:00.000Z") })

    expect(accounts).toMatchObject({
      kind: "usage.accounts",
      profileId: "default",
      sources: [
        { kind: "subscription", label: "Personal", quotaAccounting: { state: "window-unavailable" }, activity: { state: "available", includedValueUsd: 2, estimatedBilledUsd: 0, attempts: 1, tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3, total: 18 } } },
        { kind: "metered", label: "OpenAI", activity: { state: "available", includedValueUsd: 0, estimatedBilledUsd: 3, attempts: 2, priceUnavailable: true } },
      ],
    })
    expect(accounts.sources[0]?.activity).toMatchObject({ startMs: Date.parse(authority.trackingStart), endMs: Date.parse("2025-01-20T00:00:00.000Z") })
    expect(accounts.sources[1]).not.toHaveProperty("quotaAccounting")
    expect(accounts).not.toHaveProperty("startMs")
    expect(spend).toMatchObject({ kind: "usage.spend", profileId: "default", range: "Month", estimatedBilledUsd: 3, includedValueUsd: 2, incomplete: false })
    const metered = spend.sources.find((source) => source.sourceId === "00000000-0000-4000-8000-000000000010")
    expect(metered).toMatchObject({ priceUnavailable: true })
    expect(metered?.models.find((model) => model.model === "unknown-model")).toMatchObject({ priceUnavailable: true, estimatedBilledUsd: 0, includedValueUsd: 0 })
    const asOf = new Date(2025, 0, 20).getTime()
    const month = await service.query({ type: "usage.history", scope: { kind: "defaults" }, range: "Month", asOf })
    expect(month).toMatchObject({ range: "Month", startMs: new Date(2025, 0, 1).getTime(), endMs: asOf })
    expect(month.sources[0]?.samples).toEqual([])
    expect(await service.query({ type: "usage.history", scope: { kind: "defaults" }, range: "All", asOf })).toMatchObject({ range: "All", startMs: Date.parse(authority.trackingStart) })
    expect(checkCalls).toBe(0)
    await expect(service.dispatch({ type: "usage.refresh", scope: { kind: "defaults" } })).resolves.toMatchObject({ ok: true, usage: { profileId: "default" } })
    expect(checkCalls).toBe(1)
    authority.dispose()
  })

  test("recaptures sources before settling a missing reset target as stale", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-reset-recapture-")); roots.push(root)
    const authority = createUsageAuthority({ profileDir: root, profileId: "default" })
    const base = usageService(authority)
    const initial = base.generation()
    if (initial === undefined) throw new Error("Usage generation missing")
    const recaptured = { ...initial, generation: 2, identity: "generation:default:2", accounts: [...initial.accounts, { providerId: "chatgpt", instanceId: "account-b", identity: "subject-b", label: "New Account" }] }
    let active = initial; let checks = 0
    const usage: SubscriptionUsageService = {
      ...base,
      generation: () => active,
      refresh: async () => { active = recaptured; return recaptured },
      check: async () => { checks += 1; return undefined },
    }
    const service = serviceFor(authority, () => {}, false, usage)

    await expect(service.dispatch({ type: "usage.apply_reset", scope: { kind: "defaults" }, sourceId: "missing", authorityIncarnation: authority.incarnation(), revision: authority.revision(), redeemRequestId: "request" })).resolves.toEqual({ kind: "stale" })
    expect(checks).toBe(1)
    expect((await service.query({ type: "usage.accounts", scope: { kind: "defaults" } })).sources.map((source) => source.label)).toContain("New Account")
    authority.dispose()
  })

  test("a ledger that does not open keeps the last account parts beside its state, and History and Spend say why", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    const authority = createUsageAuthority({ profileDir: root, profileId: "default", now: () => new Date(2025, 1, 1).getTime() })
    const base = usageService(authority)
    const asOf = new Date(2025, 1, 20, 12).getTime()
    let down = true
    const resets: unknown[] = []
    const service = serviceFor(authority, () => {}, false, {
      ...base,
      authority: { ...base.authority, call: async (...asked) => { if (down) throw new Error("file is not a database"); return base.authority.call(...asked) } },
      applyReset: async (input) => { resets.push(input); return { kind: "uncertain" } },
    })
    const accounts = () => service.query({ type: "usage.accounts", scope: { kind: "defaults" }, asOf })
    try {
      const first = await accounts()
      expect(first).toMatchObject({ authorityIncarnation: "unavailable" })
      expect(first).not.toHaveProperty("ledgerHeldFrom")
      for (const source of first.sources) expect(source.activity).toEqual({ state: "ledger-unavailable" })
      for (const query of [{ type: "usage.history", range: "24h" }, { type: "usage.spend" }] as const) {
        await expect(service.query({ ...query, scope: { kind: "defaults" } })).rejects.toThrow("Usage ledger unavailable: file is not a database")
      }

      down = false
      authority.append(entry({ occurredAt: new Date(2025, 1, 10).toISOString() }))
      const read = await accounts()
      expect(read.sources.find(({ kind }) => kind === "metered")?.activity).toMatchObject({ state: "available", attempts: 1 })
      down = true
      const held = await accounts()
      expect(held).toMatchObject({ authorityIncarnation: "unavailable", ledgerHeldFrom: read.asOf, sources: read.sources })
      expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"), { onExcessProperty: "error" })(held)).toEqual(held)
      const [source] = held.sources
      if (source === undefined) throw new Error("Expected an account")
      expect(await service.dispatch({ type: "usage.apply_reset", scope: { kind: "defaults" }, sourceId: source.sourceId, authorityIncarnation: held.authorityIncarnation, revision: held.revision, redeemRequestId: "request" })).toEqual({ kind: "stale" })
      expect(resets).toEqual([])

      down = false
      const again = await accounts()
      expect(again).not.toHaveProperty("ledgerHeldFrom")
      expect(again.authorityIncarnation).toBe(read.authorityIncarnation)
    } finally { authority.dispose() }
  })

  test("a ledger that does not open states nothing for a source that its last answer did not cover", async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-protocol-")); roots.push(root)
    const authority = createUsageAuthority({ profileDir: root, profileId: "default", now: () => new Date(2025, 1, 1).getTime() })
    const base = usageService(authority)
    const initial = base.generation()
    if (initial === undefined) throw new Error("Usage generation missing")
    const account = (name: string, identity = `subject-${name}`) => ({ providerId: "chatgpt", instanceId: `account-${name}`, identity, label: name })
    let accounts = [account("kept"), account("reconnected")]
    let metered = [meteredKey]
    let down = false
    const service = serviceFor(authority, () => {}, false, {
      ...base,
      generation: () => ({ ...initial, accounts }),
      authority: { ...base.authority, call: async (...asked) => { if (down) throw new Error("file is not a database"); return base.authority.call(...asked) } },
    }, () => metered)
    const read = async () => {
      const { sources } = await service.query({ type: "usage.accounts", scope: { kind: "defaults" }, asOf: new Date(2025, 1, 20, 12).getTime() })
      return Object.fromEntries(sources.map((source) => [source.label, { activity: source.activity.state, ...(source.kind === "subscription" ? { quota: source.quotaAccounting.state } : {}) }]))
    }
    const covered = { activity: "available", quota: "window-unavailable" } as const
    const uncovered = { activity: "ledger-unavailable", quota: "ledger-unavailable" } as const
    try {
      expect(await read()).toEqual({ kept: covered, reconnected: covered, OpenAI: { activity: "available" } })
      accounts = [account("kept"), account("reconnected", "another-subject"), account("added")]
      metered = [meteredKey, { ...meteredKey, sourceId: "00000000-0000-4000-8000-000000000011", label: "Added key" }]
      down = true
      expect(await read()).toEqual({ kept: covered, reconnected: uncovered, added: uncovered, OpenAI: { activity: "available" }, "Added key": { activity: "ledger-unavailable" } })
      down = false
      expect(await read()).toEqual({ kept: covered, reconnected: covered, added: covered, OpenAI: { activity: "available" }, "Added key": { activity: "available" } })
    } finally { authority.dispose() }
  })

  test("rejects unsafe usage protocol integers and invalid quota windows", () => {
    const decode = Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"), { onExcessProperty: "error" })
    const result = {
      kind: "usage.accounts", profileId: "default", authorityIncarnation: "authority", revision: 1, generation: 1, asOf: 1,
      sources: [{ kind: "subscription", sourceId: "chatgpt:a", providerId: "chatgpt", label: "Personal", active: true, activity: { state: "ledger-unavailable" }, observation: { state: "pending" }, quotaAccounting: { state: "available", windows: [{ state: "available", metricKey: "window", startMs: 1, endMs: 2, trackingStartMs: 1, partial: false, attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 }, includedValueUsd: 0, priceUnavailable: false }] } }],
    }
    expect(decode(result)).toEqual(result)
    expect(() => decode({ ...result, asOf: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
    expect(() => decode({ ...result, revision: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
    for (const [startMs, endMs] of [[1, Number.MAX_SAFE_INTEGER + 1], [1, 1], [2, 1]]) {
      expect(() => decode({ ...result, sources: [{ ...result.sources[0], quotaAccounting: { state: "available", windows: [{ ...result.sources[0]!.quotaAccounting.windows[0], startMs, endMs }] } }] })).toThrow()
    }
  })

  test("strict wire operations reject a caller-supplied profile id", () => {
    const queryRpc = RuntimeProtocolRpc.requests.get("RuntimeQuery")
    if (!queryRpc) throw new Error("RuntimeQuery RPC is missing")
    expect(Schema.decodeUnknownSync(queryRpc.payloadSchema)({ type: "usage.spend", scope: { kind: "defaults" } })).toEqual({ type: "usage.spend", scope: { kind: "defaults" } })
    expect(() => Schema.decodeUnknownSync(queryRpc.payloadSchema)({ type: "usage.spend", scope: { kind: "defaults" }, profileId: "other" }, { onExcessProperty: "error" })).toThrow()
  })

  test("projects every available reset in expiry order without provider identifiers on the strict wire", () => {
    const value = projectUsageAccounts({
      current: { profileId: "default", authorityIncarnation: "authority", revision: 1, generation: 1, asOf: 1, accounts: [{
        state: "supported", providerId: "chatgpt", instanceId: "account", identity: "me@example.com",
        providerStatus: "ok", observedAtMs: 1, readerGeneration: 1, metrics: [], spendSources: [],
        resetCredits: { availableCount: 2, credits: [
          { id: "later", resetType: "codex_rate_limits", status: "available", expiresAtMs: null, title: "Reset" },
          { id: "spent", resetType: "codex_rate_limits", status: "redeemed", expiresAtMs: 1 },
          { id: "first", resetType: "codex_rate_limits", status: "available", expiresAtMs: 2, title: "Reset" },
        ] },
      }] },
      metered: [], providerDisplayName: () => "Personal", metricDetail: () => false, quotaBySource: new Map(), allowanceCaps: new Map(), activity: undefined,
    })
    const projected = value.sources[0]
    if (projected?.kind !== "subscription") throw new Error("Expected subscription")
    expect(projected.bankedResets).toEqual({ availableCount: 2, credits: [{ expiresAtMs: 2, title: "Reset" }, { expiresAtMs: null, title: "Reset" }] })
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"), { onExcessProperty: "error" })(value)).toEqual(value)
    expect(() => Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"), { onExcessProperty: "error" })({ ...value, sources: [{ ...projected, bankedResets: { ...projected.bankedResets, credits: [{ expiresAtMs: 2, id: "raw" }] } }] })).toThrow()
  })

  test("a metered key's balance reading joins its metered row and never appears as a subscription", () => {
    const lineage = "00000000-0000-4000-8000-000000000020"
    const balance = { kind: "prepaid" as const, availability: "funded" as const, remaining: { kind: "money" as const, value: 20, currency: "USD", provenance: "provider" as const, precision: "exact" as const } }
    const metered = [
      { kind: "metered" as const, sourceId: lineage, providerId: "deepseek", label: "DeepSeek", spendMode: "direct_api" as const, identity: "••••1234" },
      { kind: "metered" as const, sourceId: "00000000-0000-4000-8000-000000000021", providerId: "openai_api", label: "OpenAI", spendMode: "direct_api" as const },
    ]
    const value = projectUsageAccounts({
      current: { profileId: "default", authorityIncarnation: "authority", revision: 1, generation: 1, asOf: 1, accounts: [{
        state: "supported", providerId: "deepseek", instanceId: lineage, identity: "••••1234",
        providerStatus: "ok", observedAtMs: 1, readerGeneration: 1, metrics: [], spendSources: [balance],
      }] },
      metered, providerDisplayName: () => "DeepSeek", metricDetail: () => false, quotaBySource: new Map(), allowanceCaps: new Map(), activity: undefined,
    })

    expect(value.sources.map((source) => [source.kind, source.providerId])).toEqual([["metered", "deepseek"], ["metered", "openai_api"]])
    expect(value.sources[0]).toMatchObject({ observation: { state: "supported", providerStatus: "ok", spendSources: [balance] } })
    expect(value.sources[1]).not.toHaveProperty("observation")
    const decode = Schema.decodeUnknownSync(runtimeQueryResultSchema("usage.accounts"), { onExcessProperty: "error" })
    expect(decode(value)).toEqual(value)
  })
})
