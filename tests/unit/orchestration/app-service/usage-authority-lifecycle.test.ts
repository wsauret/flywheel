import { describe, expect, test } from "bun:test"
import { statSync } from "node:fs"
import { join } from "node:path"
import { subscriptionUsageAuthorityDbFile } from "../../../../src/infra/platform/files/paths.js"
import { hostedHere } from "../../../../src/infra/process/workers/worker-methods.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { usageAuthorityHere, usageAuthorityOnWorker, type ServedUsageAuthority } from "../../../../src/infra/providers/llm/usage/usage-authority-host.js"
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
  const authority: Pick<ServedUsageAuthority, "metadata" | "append" | "close"> = {
    metadata: () => ({ profileId: profile.id, incarnation: `incarnation:${profile.id}`, trackingStart: entry.occurredAt, revision: 0 }),
    append: () => { appended.push(profile.id); return { kind: "appended" } },
    close: () => {},
  }
  return {
    generation: () => ({ generation: 1, profileId: profile.id, profileDirectory: profile.directory, providerIds: [], enabledModuleIds: [], readerProviderIds: [], accounts: [], thresholds: [], identity: profile.id }),
    snapshot: () => undefined,
    authority: hostedHere(Object.assign(Object.create(null), authority)),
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

  test.each([
    { mode: "settle", thread: "this thread", authorityHost: usageAuthorityHere },
    { mode: "recover", thread: "this thread", authorityHost: usageAuthorityHere },
    { mode: "settle", thread: "a Worker", authorityHost: usageAuthorityOnWorker },
  ] as const)("keeps a captured append on $thread alive across refresh, commits it before the session publishes, and drains $mode before deletion", async ({ mode, authorityHost }) => {
    const directory = temporaryDirectory("usage-authority-lifecycle-")
    const pool = createSubscriptionUsageServicePool({
      create: (profile) => createSubscriptionUsageService({
        profile: () => profile,
        registry: () => registry([], new Map()),
        thresholds: () => [],
        authorityHost,
      }),
    })
    const resident = await pool.acquire({ id: entry.profileId, directory })
    const { authority } = resident.service
    const acquired = Promise.withResolvers<void>()
    const resumeAppend = Promise.withResolvers<void>()
    let publications = 0
    const session = sessionSettlement(directory, async (profileId) => {
      const lease = await pool.acquireSettlement({ id: profileId, directory })
      const { incarnation } = await lease.service.authority.call("metadata")
      acquired.resolve()
      await resumeAppend.promise
      return { profileId, authorityIncarnation: incarnation, append: (value) => lease.service.authority.call("append", value), release: lease.release }
    }, async () => {
      expect((await authority.call("rangeEntries", { startMs: Date.parse(entry.occurredAt), endMs: Date.parse(entry.occurredAt) + 1 })).groups).toMatchObject([{ attempts: 1 }])
      expect(session.cells().map((cell) => cell.key)).toEqual([entry.attemptId])
      publications += 1
    })
    const settlement = createSessionUsageSettlement(session.options)
    await settlement.checkpoint(draft)
    const pending = mode === "settle" ? settlement.settle(entry.attemptId, { served: true }) : createSessionUsageSettlement(session.options).recover(draft)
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
      // A matcher that waits for the promise itself hangs when a Worker message resumed this test.
      await pending
      const finish = await removal
      expect(publications).toBe(1)
      expect(session.cells()).toHaveLength(0)
      // The last connection that closes moves the write-ahead log into the file, and leaves the log empty or removes it.
      expect(statSync(`${subscriptionUsageAuthorityDbFile(directory)}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0)
      expect(await authority.call("metadata").then(() => "no refusal", (error: Error) => error.message)).toContain("closed")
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
      const { authority } = lease.service
      return { profileId, authorityIncarnation: (await authority.call("metadata")).incarnation, append: (value) => authority.call("append", value), release: lease.release }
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
