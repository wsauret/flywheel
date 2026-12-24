import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Redacted } from "effect"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { SubscriptionUsageReader, SubscriptionUsageResetConsumer } from "../../../../../src/infra/providers/llm/usage/subscription-usage.js"
import { hostedHere, openedHere } from "../../../../../src/infra/process/workers/worker-methods.js"
import { createSubscriptionUsageStore } from "../../../../../src/infra/providers/llm/usage/subscription-usage-store.js"
import { openServedUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority-host.js"
import { createSubscriptionUsageService } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { createProfileFixture, definition, readerFor, registry, report, writeAccounts } from "./_service-fixtures.js"

const { profile, cleanup } = createProfileFixture()

afterEach(cleanup)

describe("subscription usage service lifecycle", () => {
  test("drains an old generation before admitting the replacement", async () => {
    const directory = profile("drain")
    const definitions = [definition("supported")]
    writeAccounts(directory, definitions)
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reader: SubscriptionUsageReader = async ({ signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true })
      started.resolve()
      await release.promise
      return { kind: "fetch-failure" }
    }
    let activeReader = reader
    let opens = 0
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, new Map([["supported", activeReader]])),
      thresholds: () => [],
      authorityHost: (captured) => openedHere(() => { opens += 1; return openServedUsageAuthority(captured) }),
    })
    const publications: number[] = []
    service.onPublished((snapshot) => { publications.push(snapshot.generation) })
    const check = service.check({ forceRefresh: true })
    await started.promise
    activeReader = readerFor("supported")
    let refreshed = false
    const replacement = service.refresh().then((value) => { refreshed = true; return value })
    await aborted.promise
    expect(refreshed).toBe(false)
    const latest = service.refresh()
    release.resolve()
    expect(await check).toBeUndefined()
    await replacement
    const generation = await latest
    if (generation === undefined) throw new Error("Expected the latest refresh generation")
    expect(publications).toEqual([])
    expect((await service.check())?.accounts[0]?.kind).toBe("supported")
    expect(publications).toEqual([generation.generation])
    expect(opens).toBe(1)
    await service.settled()
  })

  test("same-identity credential replacement rebuilds the generation with the new secret", async () => {
    const directory = profile("credential-replacement")
    const definitions = [definition("supported")]
    writeAccounts(directory, definitions, "first-secret")
    const seen: string[] = []
    const reader: SubscriptionUsageReader = async ({ account }) => {
      if (account.credential.type !== "oauth") throw new Error("expected OAuth")
      seen.push(Redacted.value(account.credential.access))
      return { kind: "success", report: report("supported", 10_000) }
    }
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, new Map([["supported", reader]])),
      thresholds: () => [],
    })
    const first = service.generation()
    await service.check({ forceRefresh: true })
    writeAccounts(directory, definitions, "second-secret")
    const second = await service.refresh()
    await service.check()

    expect(second?.generation).not.toBe(first?.generation)
    expect(second?.identity).not.toBe(first?.identity)
    expect(seen).toEqual(["first-secret", "second-secret"])
    await service.settled()
  })

  test("the monitor starts immediately and schedules a bounded five-minute jitter", async () => {
    const directory = profile("monitor")
    const definitions = [definition("supported")]
    writeAccounts(directory, definitions)
    const timers: Array<{ readonly delayMs: number; readonly cancel: () => void }> = []
    const scheduler = {
      nowMs: () => 10_000,
      setTimer: (fire, delayMs) => {
        let cancelled = false
        const timer = { delayMs, cancel: () => { cancelled = true } }
        timers.push(timer)
        void cancelled
        void fire
        return timer.cancel
      },
    } satisfies NonNullable<Parameters<typeof createSubscriptionUsageService>[0]["scheduler"]>
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, new Map([["supported", readerFor("supported")]])),
      thresholds: () => [],
      scheduler,
      random: () => 0,
      monitor: true,
    })
    let publications = 0
    service.onPublished(() => { publications += 1 })

    service.start()
    await Bun.sleep(0)
    expect(publications).toBe(1)
    expect(timers).toHaveLength(1)
    // The five-minute check interval, less the whole jitter that a random value of 0 takes.
    expect(timers[0]?.delayMs).toBe(225_000)
    service.closeAdmission()
    await service.settled()
  })

  test("refreshes billing evidence after restart and retries only the stale account", async () => {
    const directory = profile("per-account-generation-proof")
    const definitions = [definition("first"), definition("second")]
    writeAccounts(directory, definitions)
    const durable = createSubscriptionUsageStore({ profileDir: directory, profileId: "default" })
    durable.record({ ...report("first", 10_000), spendSources: [{ kind: "prepaid", availability: "funded", remaining: { kind: "count", value: 4, unit: "credits", provenance: "provider", precision: "exact" } }] })
    durable.record(report("second", 10_000))
    durable.dispose()
    const reads = new Map<string, number>()
    const readers = new Map(definitions.map(({ id }) => [id, (async () => {
      reads.set(id, (reads.get(id) ?? 0) + 1)
      if (id === "second") return { kind: "fetch-failure" as const }
      return { kind: "success" as const, report: { ...report(id, 10_001), spendSources: [{ kind: "prepaid" as const, availability: "empty" as const }] } }
    }) satisfies SubscriptionUsageReader]))
    let now = 10_000
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, readers),
      thresholds: () => [],
      now: () => now,
    })

    const first = await service.check()
    expect(reads.get("first")).toBe(1)
    expect(service.snapshot()?.accounts[0]).toMatchObject({ kind: "supported", snapshot: { spendSources: [{ kind: "prepaid", availability: "empty" }] } })
    expect(first?.accounts.map(({ kind }) => kind)).toEqual(["supported", "stale"])
    // The failed account is read again once the retry spacing has passed; the
    // proven account stays fresh and is not read again.
    now += 60_000
    const second = await service.check()
    expect(reads).toEqual(new Map([["first", 1], ["second", 2]]))
    expect(second?.accounts.map(({ kind }) => kind)).toEqual(["supported", "stale"])
    await service.settled()
  })

  test.each([
    { name: "one account", definitions: [definition("chatgpt")] },
    { name: "no account", definitions: [] },
  ])("a usage database that does not open fails only the work that needs it, and the next work opens it again: $name", async ({ definitions }) => {
    const directory = profile("refused-database")
    writeAccounts(directory, definitions)
    using warn = spyOn(Log.create({ service: "subscription-usage-service" }), "warn").mockImplementation(() => {})
    let locked = true
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, new Map(definitions.map(({ id }) => [id, async () => ({ kind: "success" as const, report: report(id, 10_000) })]))),
      thresholds: () => [],
      now: () => 10_000,
      authorityHost: (captured) => openedHere(() => {
        if (locked) throw new Error("database is locked")
        return openServedUsageAuthority(captured)
      }),
    })
    try {
      const refused = await service.check({ forceRefresh: true })
      expect(refused?.accounts.map((state) => "message" in state ? state.message : state.kind)).toEqual(definitions.map(() => "subscription usage store is unavailable: database is locked"))
      await expect(service.authority.call("metadata")).rejects.toThrow("database is locked")
      expect(warn.mock.calls).toEqual([["the usage database of an auth profile did not open, so requests of that profile fail until it opens", { profileId: "default", error: "database is locked" }]])

      locked = false
      const recovered = await service.check()
      expect(await service.authority.call("metadata")).toMatchObject({ profileId: "default" })
      expect(recovered?.accounts.map(({ kind }) => kind)).toEqual(definitions.map(() => "supported"))
    } finally {
      service.closeAdmission()
      await service.settled()
    }
  })

  test("does not treat a fresh competing snapshot as generation proof", async () => {
    const directory = profile("competing-snapshot-proof")
    const definitions = [definition("supported")]
    writeAccounts(directory, definitions)
    const durable = createSubscriptionUsageStore({ profileDir: directory, profileId: "default" })
    durable.record({ ...report("supported", 10_000), spendSources: [{ kind: "prepaid", availability: "empty" }] })
    durable.dispose()
    let providerReads = 0
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry(definitions, new Map([["supported", async () => {
        providerReads += 1
        return { kind: "success" as const, report: report("supported", 10_000) }
      }]])),
      thresholds: () => [],
      now: () => 10_000,
      // Another process holds the fetch lease, and its reading is the snapshot above.
      authorityHost: (captured) => hostedHere({
        ...openServedUsageAuthority(captured),
        claimFetch: () => ({ kind: "lost", lease: { providerId: "supported", instanceId: "account", subjectDigest: "digest", owner: "other-process", readerGeneration: 1, fence: 1, leaseExpiresAtMs: 0 } }),
      }),
    })

    expect((await service.check())?.accounts[0]).toMatchObject({ kind: "stale", message: "subscription usage fetch is busy; retained provider observation is inspection-only" })
    expect((await service.check())?.accounts[0]?.kind).toBe("stale")
    expect(providerReads).toBe(0)
    await service.settled()
  })

  test("refreshes provider evidence after definitive and stale reset outcomes", async () => {
    const directory = profile("reset-refresh")
    const provider = definition("chatgpt")
    writeAccounts(directory, [provider])
    let providerReads = 0
    const reader: SubscriptionUsageReader = async () => ({ kind: "success", report: {
      ...report("chatgpt", 10_000 + ++providerReads),
      resetCredits: { availableCount: 1, credits: [{ id: "credit", resetType: "codex_rate_limits", status: "available", expiresAtMs: 20_000 }] },
    } })
    const consumed: string[] = []
    const consumer: SubscriptionUsageResetConsumer = async ({ creditId }) => { consumed.push(creditId); return { kind: "nothingToReset" } }
    const service = createSubscriptionUsageService({
      profile: () => ({ id: "default", directory }),
      registry: () => registry([provider], new Map([[provider.id, reader]]), new Map([[provider.id, consumer]])),
      thresholds: () => [],
      now: () => 10_000,
    })
    await service.check({ forceRefresh: true })
    const { incarnation: authorityIncarnation, revision } = await service.authority.call("metadata")
    const reviewed = { authorityIncarnation, revision }

    expect(await service.applyReset({ providerId: provider.id, instanceId: "account", ...reviewed, actionId: "first" })).toEqual({ kind: "nothingToReset" })
    expect(providerReads).toBe(2)
    expect(consumed).toEqual(["credit"])
    expect(await service.applyReset({ providerId: provider.id, instanceId: "account", ...reviewed, actionId: "stale" })).toEqual({ kind: "stale" })
    expect(providerReads).toBe(3)
    expect(consumed).toEqual(["credit"])
    await service.settled()
  })

  test("does not route reset evidence through a provider without a reset contribution", async () => {
    const directory = profile("reset-provider-isolation")
    const provider = definition("github_copilot")
    writeAccounts(directory, [provider])
    let providerReads = 0
    const reader: SubscriptionUsageReader = async () => ({ kind: "success", report: {
      ...report(provider.id, 10_000 + ++providerReads),
      resetCredits: { availableCount: 1, credits: [{ id: "credit", resetType: "codex_rate_limits", status: "available" }] },
    } })
    const service = createSubscriptionUsageService({ profile: () => ({ id: "default", directory }), registry: () => registry([provider], new Map([[provider.id, reader]])), thresholds: () => [], now: () => 10_000 })
    await service.check({ forceRefresh: true })
    const { incarnation: authorityIncarnation, revision } = await service.authority.call("metadata")

    expect(await service.applyReset({ providerId: provider.id, instanceId: "account", authorityIncarnation, revision, actionId: "isolated" })).toEqual({ kind: "noCredit" })
    expect(providerReads).toBe(2)
    await service.settled()
  })

  test("aborts and joins reset consumption with its profile generation", async () => {
    const directory = profile("reset-lifecycle")
    const provider = definition("chatgpt")
    writeAccounts(directory, [provider])
    const reader: SubscriptionUsageReader = async () => ({ kind: "success", report: { ...report(provider.id, 10_000), resetCredits: { availableCount: 1, credits: [{ id: "credit", resetType: "codex_rate_limits", status: "available" }] } } })
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const consumer: SubscriptionUsageResetConsumer = async ({ signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true })
      started.resolve()
      await release.promise
      return { kind: "uncertain" }
    }
    const service = createSubscriptionUsageService({ profile: () => ({ id: "default", directory }), registry: () => registry([provider], new Map([[provider.id, reader]]), new Map([[provider.id, consumer]])), thresholds: () => [], now: () => 10_000 })
    await service.check({ forceRefresh: true })
    const { incarnation: authorityIncarnation, revision } = await service.authority.call("metadata")
    const operation = service.applyReset({ providerId: provider.id, instanceId: "account", authorityIncarnation, revision, actionId: "lifecycle" })
    await started.promise

    service.closeAdmission()
    let settled = false
    const shutdown = Promise.all([service.settled(), service.settled()]).then(() => { settled = true })
    await aborted.promise
    expect(settled).toBe(false)
    await expect(service.authority.call("metadata")).resolves.toMatchObject({ revision })
    release.resolve()
    await shutdown
    expect(await operation).toEqual({ kind: "uncertain" })
    await expect(service.authority.call("metadata")).rejects.toThrow("closed")
  })
})
