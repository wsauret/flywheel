import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter, type InFlightPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createUsageAuthority } from "../../../../../src/infra/providers/llm/usage/usage-authority.js"
import type { MeasuredUsageEntry, UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import {
  createSessionUsageSettlement,
  recoverSessionUsageSettlements,
  type UsageSettlementDraft,
} from "../../../../../src/orchestration/session/history/usage-settlement.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()
const openStores: Array<() => void> = []
afterEach(() => { for (const close of openStores.splice(0)) close() })

const entry: MeasuredUsageEntry = {
  attemptId: "00000000-0000-4000-8000-000000000001",
  occurredAt: "2025-01-15T12:00:00.000Z",
  profileId: "profile-a",
  currency: "USD", coverage: "complete",
  attribution: { kind: "candidate", providerId: "anthropic_api" },
  spendMode: "direct_api",
  credentialLineage: "00000000-0000-4000-8000-000000000002",
  model: "claude-sonnet-4",
  tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0 },
  classification: "real_spend",
  price: { kind: "priced", estimatedUsd: 0.25, rateCard: { inputPerMillionUsd: 3 }, provenance: "live" },
}

const unmeasuredEntry: UsageEntry = (() => {
  const { tokens: _tokens, price: _price, currency: _currency, ...attempt } = entry
  return { ...attempt, coverage: "unmeasured" }
})()

const draft: UsageSettlementDraft = {
  entry,
  budgetStreamId: "budget-stream-1",
  requestId: "request-1",
  identity: { providerSessionKey: "provider-session-1", conversationId: "conversation-1" },
  turn: 2,
  workflowAttemptId: "step-1",
  parentToolUseId: "tool-1",
}

const unmeasuredDraft: UsageSettlementDraft = { ...draft, entry: unmeasuredEntry }

/** A session settlement over a real store, whose writer and authority lease log each step of the saga in `calls`:
 *  a checkpoint write, a retirement with no fact, the lease (`open`), the ledger append, the publication, and the
 *  lease release (`dispose`). */
function harness(options: {
  checkpointError?: Error
  append?: () => { readonly kind: "appended" | "duplicate" } | Promise<{ readonly kind: "appended" }>
  publishError?: Error
} = {}) {
  const store = createSqliteEventStore(join(temporaryDirectory("flywheel-usage-settlement-steps-"), "events.sqlite"))
  const writer = createSessionFactWriter({ sessionId: "parent", writer: asAsyncEventWriter(store) })
  openStores.push(() => { writer.dispose(); store.close() })
  const calls: string[] = []
  const opened: string[] = []
  const reader = asAsyncEventReadSurface(store)
  let rowsRead = 0
  const session: Parameters<typeof createSessionUsageSettlement>[0] = {
    owner: { kind: "session", sessionId: "parent" },
    reader: {
      readInFlight: async (...query) => {
        const rows = await reader.readInFlight(...query)
        rowsRead += rows.length
        return rows
      },
    },
    writer: {
      ...writer,
      putInFlight: async (kind, key, payload) => {
        calls.push("checkpoint")
        if (options.checkpointError) throw options.checkpointError
        await writer.putInFlight(kind, key, payload)
      },
      dropInFlight: async (kind, key) => {
        calls.push("retire")
        await writer.dropInFlight(kind, key)
      },
      transaction: async (publication) => {
        calls.push("publish")
        if (options.publishError) throw options.publishError
        await writer.transaction(publication)
      },
    },
    acquireAuthority: async (profileId) => {
      calls.push("open")
      opened.push(profileId)
      return {
        profileId,
        authorityIncarnation: "incarnation-1",
        append: async () => {
          calls.push("append")
          return options.append?.() ?? { kind: "appended" as const }
        },
        release: async () => { calls.push("dispose") },
      }
    },
  }
  const settlement = createSessionUsageSettlement(session)
  return {
    settlement, calls, opened,
    /** The settlement cells that the settlement read from the store. */
    rowsRead: () => rowsRead,
    /** Writes a settlement cell as an earlier process left it. */
    leaveCell: (attemptId: string, payload: InFlightPayload) => writer.putInFlight("usage.settlement", attemptId, payload),
    recoverSession: () => recoverSessionUsageSettlements(session, settlement),
    cells: () => store.readInFlight("parent", "usage.settlement").map(({ kind, key, payload }) => ({ kind, key, payload })),
    facts: () => store.read({ sessionId: "parent" }),
  }
}

describe("usage settlement", () => {
  test("a settlement reads its own cell, however many others are live", async () => {
    const run = harness()
    const attemptIds = Array.from({ length: 10 }, (_, index) => `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`)
    for (const attemptId of attemptIds) await run.settlement.begin({ ...draft, requestId: attemptId, entry: { ...entry, attemptId } })
    for (const attemptId of attemptIds) await run.settlement.settle(attemptId, { served: true })
    expect(run.rowsRead()).toBe(attemptIds.length)
    expect(run.cells()).toEqual([])
    expect(run.facts().filter(({ type }) => type === "model.usage.measured")).toHaveLength(attemptIds.length)
  })

  test.each(["recovery-during-live", "concurrent", "ledger-committed"] as const)("publishes one mirror pair across live settlement and recovery: %s", async (mode) => {
    const directory = temporaryDirectory("flywheel-usage-settlement-")
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const authority = createUsageAuthority({ dbFile: join(directory, "usage.sqlite"), profileId: entry.profileId })
    const writer = createSessionFactWriter({ sessionId: "parent", writer: asAsyncEventWriter(store) })
    const committed: UsageEntry[] = []
    const options = {
      owner: { kind: "session" as const, sessionId: "parent" },
      reader: asAsyncEventReadSurface(store),
      writer,
      acquireAuthority: async () => ({
        profileId: entry.profileId,
        authorityIncarnation: authority.incarnation(),
        append: async (value: UsageEntry) => authority.append(value),
        release: async () => {},
      }),
      onCommitted: (value: UsageEntry) => { committed.push(value) },
    }
    try {
      const live = createSessionUsageSettlement(options)
      const recovery = createSessionUsageSettlement(options)
      await live.begin(unmeasuredDraft)
      await live.checkpoint(draft)
      if (mode === "ledger-committed") expect(authority.append(entry)).toEqual({ kind: "appended" })
      if (mode === "concurrent") {
        await Promise.all([recovery.recover(draft), live.settle(entry.attemptId, { served: true })])
      } else {
        // A side question's next run recovers its parent's cells while the question's own attempt is still live.
        await recovery.recover(draft)
        if (mode === "recovery-during-live") expect(store.read({ sessionId: "parent" }).filter((fact) => fact.type === "model.usage.measured")).toHaveLength(0)
        await live.settle(entry.attemptId, { served: true })
      }
      await recovery.recover(draft)
      const facts = store.read({ sessionId: "parent" })
      expect(facts.filter((fact) => fact.type === "model.usage.recorded")).toHaveLength(1)
      expect(facts.filter((fact) => fact.type === "model.usage.measured")).toHaveLength(1)
      expect(loadProviderRequestAuditFromEvents(facts)).toMatchObject([{ requestId: draft.requestId, usage: { attemptId: entry.attemptId, coverage: "complete", inputTokens: entry.tokens.input } }])
      expect(authority.rangeEntries({ startMs: Date.parse(entry.occurredAt), endMs: Date.parse(entry.occurredAt) + 1 }).groups).toMatchObject([{ attempts: 1, unmeasuredAttempts: 0 }])
      expect(committed).toEqual([entry])
      expect(store.readInFlight("parent", "usage.settlement")).toHaveLength(0)
    } finally {
      writer.dispose()
      authority.dispose()
      store.close()
    }
  })

  test("session recovery leaves a cell to its live attempt when that attempt settles while recovery awaits an earlier cell", async () => {
    const directory = temporaryDirectory("flywheel-usage-settlement-recovery-")
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const authority = createUsageAuthority({ dbFile: join(directory, "usage.sqlite"), profileId: entry.profileId })
    const writer = createSessionFactWriter({ sessionId: "parent", writer: asAsyncEventWriter(store) })
    const lease = async () => ({ profileId: entry.profileId, authorityIncarnation: authority.incarnation(), append: async (value: UsageEntry) => authority.append(value), release: async () => {} })
    const base = { owner: { kind: "session" as const, sessionId: "parent" }, reader: asAsyncEventReadSurface(store), writer }
    try {
      const crashed: UsageSettlementDraft = { ...unmeasuredDraft, requestId: "request-0", entry: { ...unmeasuredEntry, attemptId: "00000000-0000-4000-8000-000000000000" } }
      await writer.putInFlight("usage.settlement", crashed.entry.attemptId, crashed)
      const live = createSessionUsageSettlement({ ...base, acquireAuthority: lease })
      await live.begin(unmeasuredDraft)
      let settledLive = false
      const recovering = { ...base, acquireAuthority: async () => {
        if (!settledLive) {
          settledLive = true
          await live.checkpoint(draft)
          await live.settle(entry.attemptId, { served: true })
        }
        return lease()
      } }
      await recoverSessionUsageSettlements(recovering, createSessionUsageSettlement(recovering))
      const measured = store.read({ sessionId: "parent" }).filter((fact) => fact.type === "model.usage.measured")
      expect(measured.map((fact) => [fact.payload.attemptId, fact.payload.coverage])).toEqual([[entry.attemptId, "complete"], [crashed.entry.attemptId, "unmeasured"]])
      expect(store.readInFlight("parent", "usage.settlement")).toHaveLength(0)
    } finally {
      writer.dispose()
      authority.dispose()
      store.close()
    }
  })

  test("publishes a served attempt without a usage report as one unmeasured record in the ledger and the session", async () => {
    const directory = temporaryDirectory("flywheel-usage-settlement-unmeasured-")
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const authority = createUsageAuthority({ dbFile: join(directory, "usage.sqlite"), profileId: entry.profileId })
    const writer = createSessionFactWriter({ sessionId: "parent", writer: asAsyncEventWriter(store) })
    try {
      const settlement = createSessionUsageSettlement({
        owner: { kind: "session", sessionId: "parent" },
        reader: asAsyncEventReadSurface(store),
        writer,
        acquireAuthority: async () => ({ profileId: entry.profileId, authorityIncarnation: authority.incarnation(), append: async (value: UsageEntry) => authority.append(value), release: async () => {} }),
      })
      await settlement.begin(unmeasuredDraft)
      await settlement.settle(entry.attemptId, { served: true })
      const facts = store.read({ sessionId: "parent" })
      expect(facts.filter((fact) => fact.type === "model.usage.measured").map((fact) => [fact.version, fact.payload])).toEqual([[6, expect.objectContaining({ attemptId: entry.attemptId, coverage: "unmeasured" })]])
      expect(facts.find((fact) => fact.type === "model.usage.measured")?.payload).not.toHaveProperty("tokens")
      expect(loadProviderRequestAuditFromEvents(facts)).toMatchObject([{ usage: { coverage: "unmeasured", inputTokens: null, cacheReadInputTokens: null, promptTokens: null } }])
      expect(authority.rangeEntries({ startMs: Date.parse(entry.occurredAt), endMs: Date.parse(entry.occurredAt) + 1 }).groups).toMatchObject([{ attempts: 0, unmeasuredAttempts: 1, inputTokens: 0, estimatedUsd: 0 }])
    } finally {
      writer.dispose()
      authority.dispose()
      store.close()
    }
  })

  test("persists the unmeasured record before the wire attempt and replaces it with the measured record", async () => {
    const { settlement, calls, opened, cells } = harness()
    await settlement.begin(unmeasuredDraft)
    expect(cells()).toEqual([{ kind: "usage.settlement", key: entry.attemptId, payload: unmeasuredDraft }])
    await settlement.checkpoint(draft)
    expect(cells()).toEqual([{ kind: "usage.settlement", key: entry.attemptId, payload: draft }])
    await settlement.settle(entry.attemptId, { served: true })
    expect(calls).toEqual(["checkpoint", "checkpoint", "open", "append", "publish", "dispose"])
    expect(opened).toEqual([entry.profileId])
    expect(cells()).toEqual([])
  })

  test("publishes only once the ledger has committed the append", async () => {
    const committed = Promise.withResolvers<{ readonly kind: "appended" }>()
    const { settlement, calls, facts } = harness({ append: () => committed.promise })
    await settlement.checkpoint(draft)
    const settling = settlement.settle(entry.attemptId, { served: true })
    await Bun.sleep(1)
    expect(calls).toEqual(["checkpoint", "open", "append"])
    expect(facts()).toEqual([])
    committed.resolve({ kind: "appended" })
    await settling
    expect(calls).toEqual(["checkpoint", "open", "append", "publish", "dispose"])
  })

  test("an attempt the provider did not serve retires without opening the ledger or publishing facts", async () => {
    const { settlement, calls, cells, facts } = harness()
    await settlement.begin(unmeasuredDraft)
    await settlement.settle(entry.attemptId, { served: false })
    expect(calls).toEqual(["checkpoint", "retire"])
    expect(cells()).toEqual([])
    expect(facts()).toEqual([])
  })

  test("session recovery leaves each cell that it cannot read in place with one warning across recoveries, and settles the others", async () => {
    using warn = spyOn(Log.create({ service: "usage-settlement" }), "warn").mockImplementation(() => {})
    const { calls, leaveCell, recoverSession, cells, facts } = harness()
    const unreadable = {
      // The last release that wrote this shape is v0.1.1.
      pending: { state: "pending", attemptId: "pending", requestId: "pending", profileId: entry.profileId, budgetStreamId: draft.budgetStreamId, identity: draft.identity, turn: draft.turn },
      excess: { ...draft, unexpected: true },
      turn: { ...draft, turn: 0 },
      timestamp: { ...draft, entry: { ...entry, occurredAt: "2025-01-15T12:00:00+00:00" } },
      classification: { ...draft, entry: { ...entry, spendMode: "included", classification: "real_spend" } },
    } satisfies { readonly [attemptId: string]: InFlightPayload }
    for (const [attemptId, payload] of Object.entries(unreadable)) await leaveCell(attemptId, payload)
    await leaveCell(entry.attemptId, draft)

    const records = Object.keys(unreadable).map((attemptId) => ({ ownerId: "parent", attemptId }))
    jest.useFakeTimers()
    try {
      await recoverSession()
      await recoverSession()
      expect(warn.mock.calls.map(([, fields]) => fields)).toEqual(records)
      warn.mockClear()
      jest.advanceTimersByTime(60_000)
      expect(warn.mock.calls.map(([, fields]) => fields)).toEqual(records.map((record) => expect.objectContaining({ ...record, repeats: 1 })))
    } finally {
      // A window without repeats ends each episode, so no state reaches another test.
      jest.advanceTimersByTime(60_000)
      jest.useRealTimers()
    }

    expect(calls).toEqual(["open", "append", "publish", "dispose"])
    expect(facts().find((fact) => fact.type === "model.usage.measured")?.payload).toEqual({ ...entry, parentToolUseId: draft.parentToolUseId, budgetStreamId: draft.budgetStreamId })
    expect(Object.fromEntries(cells().map(({ key, payload }) => [key, payload]))).toEqual(unreadable)
  })

  test("does not retain a draft when checkpoint persistence fails", async () => {
    const failure = new Error("checkpoint failed")
    const { settlement, calls } = harness({ checkpointError: failure })
    await expect(settlement.checkpoint(draft)).rejects.toBe(failure)
    await settlement.settle(entry.attemptId, { served: true })
    expect(calls).toEqual(["checkpoint"])
  })

  test("a refused append releases the authority, publishes nothing, and keeps the record, which recovery settles later", async () => {
    const refusal = new Error("database is locked")
    let locked = true
    const { settlement, calls, cells, facts, recoverSession } = harness({ append: () => {
      if (locked) throw refusal
      return { kind: "appended" }
    } })
    await settlement.checkpoint(draft)
    await expect(settlement.settle(entry.attemptId, { served: true })).rejects.toBe(refusal)
    expect(calls).toEqual(["checkpoint", "open", "append", "dispose"])
    expect(cells()).toEqual([{ kind: "usage.settlement", key: entry.attemptId, payload: draft }])
    expect(facts()).toEqual([])

    locked = false
    await recoverSession()
    expect(cells()).toEqual([])
    expect(facts().filter((fact) => fact.type === "model.usage.measured").map((fact) => fact.payload.attemptId)).toEqual([entry.attemptId])
  })

  test("attempts publication after a duplicate append and retains the checkpoint if publication fails", async () => {
    const failure = new Error("publish failed")
    const { settlement, calls, cells, facts } = harness({ append: () => ({ kind: "duplicate" }), publishError: failure })
    await settlement.checkpoint(draft)
    await expect(settlement.settle(entry.attemptId, { served: true })).rejects.toBe(failure)
    expect(calls).toEqual(["checkpoint", "open", "append", "publish", "dispose"])
    expect(cells()).toEqual([{ kind: "usage.settlement", key: entry.attemptId, payload: draft }])
    expect(facts()).toEqual([])
  })

  test("rejects noncanonical entries before checkpointing", async () => {
    const invalidEntries: UsageEntry[] = [
      { ...entry, occurredAt: "2025-01-15T12:00:00+00:00" },
      { ...entry, spendMode: "included", classification: "real_spend" },
    ]
    for (const invalidEntry of invalidEntries) {
      const normal = harness()
      await expect(normal.settlement.checkpoint({ ...draft, entry: invalidEntry })).rejects.toThrow()
      expect(normal.calls).toEqual([])
    }
  })

})
