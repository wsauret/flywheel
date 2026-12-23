import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { UsageAuthority } from "../../../../src/infra/providers/llm/usage/usage-authority.js"
import type { UsageEntry } from "../../../../src/infra/providers/llm/usage/usage-entry.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionUsageSettlement, type UsageSettlementAuthorityLease, type UsageSettlementDraft } from "../../../../src/orchestration/session/history/usage-settlement.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createSubscriptionUsageServicePool } from "../../../../src/orchestration/auth/provider-observations/subscription-usage-service-pool.js"
import { createSubscriptionUsageService, type SubscriptionUsageProfile, type SubscriptionUsageService } from "../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { registry } from "../auth/provider-observations/_service-fixtures.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const entry: UsageEntry = {
  attemptId: "00000000-0000-4000-8000-000000000001",
  occurredAt: "2025-01-15T12:00:00.000Z",
  profileId: "a",
  currency: "USD", coverage: "complete",
  attribution: { kind: "candidate", providerId: "anthropic_api" },
  spendMode: "direct_api",
  credentialLineage: "00000000-0000-4000-8000-000000000002",
  model: "claude-sonnet-4",
  tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  classification: "real_spend",
  price: { kind: "priced", estimatedUsd: 0.01, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" },
}

const draft: UsageSettlementDraft = {
  entry,
  budgetStreamId: "budget",
  requestId: "request",
  identity: { providerSessionKey: "provider-session", conversationId: "conversation" },
  turn: 1,
}

/** A session's settlement over a real store in `directory`, whose publication first runs `beforePublication`. */
function sessionSettlement(directory: string, acquireAuthority: (profileId: string) => Promise<UsageSettlementAuthorityLease>, beforePublication: () => void | Promise<void>) {
  const store = createSqliteEventStore(join(directory, "events.sqlite"))
  const writer = createSessionFactWriter({ sessionId: "session", writer: asAsyncEventWriter(store) })
  const options = {
    owner: { kind: "session" as const, sessionId: "session" },
    reader: asAsyncEventReadSurface(store),
    writer: { ...writer, transaction: async (publication: () => void) => { await beforePublication(); await writer.transaction(publication) } },
    acquireAuthority,
  }
  return {
    options,
    cells: () => store.readInFlight("session", "usage.settlement"),
    close: () => { writer.dispose(); store.close() },
  }
}

function service(profile: SubscriptionUsageProfile, appended: string[], close: () => Promise<void>): SubscriptionUsageService {
  const authority: Pick<UsageAuthority, "profileId" | "incarnation" | "append"> = {
    profileId: profile.id,
    incarnation: () => `incarnation:${profile.id}`,
    append: () => { appended.push(profile.id); return { kind: "appended" } },
  }
  return {
    generation: () => ({ generation: 1, profileId: profile.id, profileDirectory: profile.directory, providerIds: [], enabledModuleIds: [], readerProviderIds: [], accounts: [], thresholds: [], identity: profile.id }),
    snapshot: () => undefined,
    store: (): UsageAuthority => Object.assign(Object.create(null), authority),
    requireStore: (): UsageAuthority => Object.assign(Object.create(null), authority),
    currentAccounts: () => [],
    metric: () => ({ kind: "unknown" }),
    refresh: async () => undefined,
    replaceThresholds: async () => undefined,
    check: async () => undefined,
    checkAccounts: async () => undefined,
    applyReset: async () => ({ kind: "noCredit" }),
    onPublished: () => () => {},
    start() {},
    pause() {},
    closeAdmission() {},
    settled: close,
  }
}

describe("usage authority lifecycle", () => {
  const temporaryDirectory = temporaryDirectories()

  test.each(["settle", "recover"] as const)("keeps a captured append alive across refresh and drains %s before deletion", async (mode) => {
    const directory = temporaryDirectory("usage-authority-lifecycle-")
    const pool = createSubscriptionUsageServicePool({
      create: (profile) => createSubscriptionUsageService({
        profile: () => profile,
        registry: () => registry([], new Map()),
        thresholds: () => [],
      }),
    })
    const resident = await pool.acquire({ id: entry.profileId, directory })
    const authority = resident.service.store()
    if (!authority) throw new Error("Usage authority did not open")
    const acquired = Promise.withResolvers<void>()
    const resumeAppend = Promise.withResolvers<void>()
    let publications = 0
    const session = sessionSettlement(directory, async (profileId) => {
      const lease = await pool.acquireSettlement({ id: profileId, directory })
      const captured = lease.service.store()
      if (!captured) { await lease.release(); throw new Error("Usage authority did not open") }
      const append = captured.append
      acquired.resolve()
      await resumeAppend.promise
      return { profileId, authorityIncarnation: captured.incarnation(), append, release: lease.release }
    }, () => {
      expect(authority.rangeEntries({ startMs: Date.parse(entry.occurredAt), endMs: Date.parse(entry.occurredAt) + 1 }).groups).toMatchObject([{ attempts: 1 }])
      expect(session.cells().map((cell) => cell.key)).toEqual([entry.attemptId])
      expect(resident.service.store()).toBe(authority)
      publications += 1
    })
    const settlement = createSessionUsageSettlement(session.options)
    await settlement.checkpoint(draft)
    const pending = mode === "settle" ? settlement.settle(entry.attemptId, { served: true }) : createSessionUsageSettlement(session.options).recover(session.cells()[0]?.payload ?? {})
    try {
      await acquired.promise
      const generation = resident.service.generation()?.generation
      await pool.refresh()
      expect(resident.service.generation()?.generation).not.toBe(generation)
      let removed = false
      const removal = pool.closeProfile(entry.profileId).then((finish) => { removed = true; return finish })
      await Promise.resolve()
      expect(removed).toBe(false)
      expect(publications).toBe(0)
      expect(session.cells()).toHaveLength(1)
      resumeAppend.resolve()
      await expect(pending).resolves.toBeUndefined()
      const finish = await removal
      expect(publications).toBe(1)
      expect(session.cells()).toHaveLength(0)
      expect(() => authority.revision()).toThrow("Usage authority is disposed")
      finish()
    } finally {
      resumeAppend.resolve()
      await pending.catch(() => {})
      await resident.release()
      await pool.settled()
      session.close()
    }
  })

  test("retains the admitted profile through publication and blocks replacement", async () => {
    const appended: string[] = []
    let unblockClose!: () => void
    let blockClose = false
    const closeGate = new Promise<void>((resolve) => { unblockClose = resolve })
    const pool = createSubscriptionUsageServicePool({ create: (profile) => service(profile, appended, async () => { if (blockClose) await closeGate }) })
    let publish!: () => void
    const publication = new Promise<void>((resolve) => { publish = resolve })
    const directory = temporaryDirectory("usage-authority-publication-")
    const session = sessionSettlement(directory, async (profileId) => {
      if (profileId !== "a") throw new Error(`unexpected profile ${profileId}`)
      const lease = await pool.acquireSettlement({ id: profileId, directory: "/profiles/a" })
      const authority = lease.service.store()
      if (!authority) { await lease.release(); throw new Error(`usage authority is unavailable for profile ${profileId}`) }
      return { profileId, authorityIncarnation: authority.incarnation(), append: authority.append, release: lease.release }
    }, () => publication)
    const settlement = createSessionUsageSettlement(session.options)
    try {
      await settlement.checkpoint(draft)
      const pendingSettlement = settlement.settle(entry.attemptId, { served: true })
      await Bun.sleep(0)
      blockClose = true
      const pendingRemoval = pool.closeProfile("a")
      let removed = false
      void pendingRemoval.then(() => { removed = true })
      await Bun.sleep(0)
      expect(removed).toBe(false)
      expect(appended).toEqual(["a"])

      publish()
      expect(removed).toBe(false)
      unblockClose()
      await pendingSettlement
      const finishRemoval = await pendingRemoval
      finishRemoval()

      const fresh = await pool.acquire({ id: "a", directory: "/profiles/a" })
      expect(fresh.service.generation()?.profileId).toBe("a")
      await fresh.release()
    } finally {
      session.close()
    }
  })

})
