import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InFlightSwapConflictError, PersistenceWriteRefused, type EventStoreAppend, type EventStoreItemSettlement, type GuardedEventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createEventStoreWriterLane } from "../../../../../src/infra/substrate/store/event-store-writer-lane.js"
import type { EventStoreBatchWriter } from "../../../../../src/infra/substrate/store/event-store-writer-lane-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"

function fact(sessionId: string, inFlight?: EventStoreAppend["inFlight"]): EventStoreAppend {
  return {
    aggregateId: `session:${sessionId}`,
    sessionId,
    type: "session.label.updated",
    version: 1,
    actor: "test",
    timestamp: 1,
    payload: {},
    ...(inFlight ? { inFlight } : {}),
  }
}

function textFact(sessionId: string, text: string): EventStoreAppend {
  return { ...fact(sessionId), type: "fact.recorded", payload: { text } }
}

/** The error SQLite raises when the disk is full, made by a database that runs out of pages. */
function diskFullError(): Error {
  const db = new Database(":memory:")
  try {
    db.exec("create table t (v text); PRAGMA max_page_count = 3")
    for (;;) db.query("insert into t values (?)").run("x".repeat(4000))
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return error
  } finally {
    db.close()
  }
}

function withLaneStore<T>(run: (dbPath: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "writer-lane-drain-"))
  return run(join(directory, "events.sqlite")).finally(() => rmSync(directory, { recursive: true, force: true }))
}

describe("event store writer lane operation cells", () => {
  test("keeps a guarded conflict scoped to its owning lease", async () => {
    const directory = mkdtempSync(join(tmpdir(), "writer-lane-lease-conflict-"))
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const lane = createEventStoreWriterLane(store)
    try {
      await lane.append(fact("stale"))
      const peerLease = lane.lease({ kind: "session", sessionId: "peer" })
      const stale = lane.appendGuarded({ ...fact("stale"), expectedSeq: 0 })
      const peer = peerLease.enqueue(fact("peer"))
      if (peer.kind !== "accepted") throw new Error("expected accepted write")

      const peerFlush = await peerLease.flush()

      expect(peerFlush).toMatchObject({ kind: "drained" })
      await expect(peer.commit).resolves.toMatchObject({ aggregateId: "session:peer", seq: 0 })
      await expect(stale).resolves.toEqual({
        kind: "conflict",
        conflict: { aggregateId: "session:stale", expectedSeq: 0, actualSeq: 1 },
      })
      await expect(lane.flush()).resolves.toMatchObject({ kind: "drained" })
    } finally {
      await lane.dispose()
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each(["flush", "item"] as const)("rejects a write that the full disk refused as a persistence refusal (%s)", async (scope) => {
    const directory = mkdtempSync(join(tmpdir(), "writer-lane-disk-full-"))
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const full = diskFullError()
    const lane = createEventStoreWriterLane({
      ...store,
      commitItems: async (items) => {
        if (scope === "flush") throw full
        return items.map(() => ({ kind: "rejected", error: full }))
      },
    })
    try {
      const refused = lane.putInFlight("s1", "finalized-tool-result", "k", { content: "done" })
      await expect(refused).rejects.toBeInstanceOf(PersistenceWriteRefused)
      await expect(refused).rejects.toMatchObject({
        refusal: { kind: "store-fault", code: "SQLITE_FULL" },
        message: expect.stringContaining("database or disk is full"),
      })
    } finally {
      await lane.dispose()
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("retains an early storage failure until the owning lease barrier observes it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "writer-lane-lease-failure-"))
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const failure = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
    const lane = createEventStoreWriterLane({
      ...store,
      commitItems: async (items) => items.map((item) => item.sessionId === "s1" ? { kind: "rejected", error: failure } : store.commitItems([item])[0]!),
    })
    try {
      const owner = lane.lease({ kind: "session", sessionId: "s1" })
      const enqueued = owner.enqueue(fact("s1"))
      if (enqueued.kind !== "accepted") throw new Error("expected accepted enqueue")
      await expect(enqueued.commit).rejects.toBe(failure)

      await expect(owner.flush()).resolves.toEqual({
        kind: "failed",
        error: { message: failure.message },
        acked: [],
      })
      await expect(owner.flush()).resolves.toMatchObject({ kind: "drained" })
      await expect(lane.append(fact("unrelated"))).resolves.toMatchObject({ sessionId: "unrelated" })
    } finally {
      await lane.dispose()
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("keeps multi-aggregate facts and a guarded cell transition atomic in one lane item", async () => {
    const directory = mkdtempSync(join(tmpdir(), "writer-lane-item-"))
    const store = createSqliteEventStore(join(directory, "events.sqlite"))
    const lane = createEventStoreWriterLane(store)
    try {
      await lane.appendWriteItem({
        sessionId: "s1",
        events: [],
        inFlight: [{ op: "put", kind: "tool", key: "one", payload: { stage: "started" } }],
      })
      const raw = store.readInFlight("s1", "tool")[0]!.raw
      await expect(lane.appendWriteItem({
        sessionId: "s1",
        events: [
          fact("s1"),
          { ...fact("s1"), aggregateId: "workflow:s1", type: "workflow.completed" },
        ],
        inFlight: [{ op: "swap", kind: "tool", key: "one", expectedRaw: "stale", payload: null }],
      })).rejects.toBeInstanceOf(InFlightSwapConflictError)
      expect(store.currentPosition()).toBe(0)
      expect(store.readInFlight("s1", "tool")[0]?.raw).toBe(raw)

      const stored = await lane.appendWriteItem({
        sessionId: "s1",
        events: [
          fact("s1"),
          { ...fact("s1"), aggregateId: "workflow:s1", type: "workflow.completed" },
        ],
        inFlight: [{ op: "swap", kind: "tool", key: "one", expectedRaw: raw, payload: null }],
      })
      expect(stored.kind).toBe("stored")
      if (stored.kind !== "stored") throw new Error("expected stored write item")
      expect(stored.events).toHaveLength(2)
      expect(store.readInFlight("s1", "tool")).toEqual([])
    } finally {
      await lane.dispose()
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("queues standalone cell writes with their serialized byte limits and durable acknowledgement", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const calls: unknown[] = []
    const lane = createEventStoreWriterLane({
      async commitItems(items) {
        await gate
        calls.push(...items)
        return items.map(() => ({ kind: "stored", events: [] }))
      },
    }, { maxQueuedBytes: 120 })
    try {
      let committed = false
      const pending = lane.putInFlight("s1", "tool", "one", { cursor: 1 }).then(() => { committed = true })
      expect(lane.snapshot().queuedEvents).toBe(1)
      await Promise.resolve()
      expect(committed).toBe(false)
      release()
      await pending
      await lane.putInFlight("s1", "tool", "large", { text: "x".repeat(200) })
      await lane.dropInFlight("s1", "tool", "one")
      expect(calls).toEqual([
        { sessionId: "s1", events: [], inFlight: [{ op: "put", kind: "tool", key: "one", payload: { cursor: 1 }, payloadJson: '{"cursor":1}' }] },
        { sessionId: "s1", events: [], inFlight: [{ op: "put", kind: "tool", key: "large", payload: { text: "x".repeat(200) }, payloadJson: JSON.stringify({ text: "x".repeat(200) }) }] },
        { sessionId: "s1", events: [], inFlight: [{ op: "drop", kind: "tool", key: "one" }] },
      ])
      await lane.dispose()
      await expect(lane.dropInFlight("s1", "tool", "one")).rejects.toThrow("disposed")
    } finally {
      release()
      await lane.dispose()
    }
  })

  test("serializes guarded cell swaps through the shared writer lane", async () => {
    const calls: unknown[] = []
    const writer: EventStoreBatchWriter = {
      commitItems: (items) => {
        calls.push(...items)
        return items.map(() => ({ kind: "stored" as const, events: [] }))
      },
    }
    const lane = createEventStoreWriterLane(writer)

    expect(await lane.swapInFlight("s1", "file.mutation", "tool-1", null, { version: 1, cursor: 0 })).toBe(true)
    await lane.append(fact("s1"))

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ sessionId: "s1", events: [], inFlight: [{ op: "swap", expectedRaw: null }] })
    await lane.dispose()
  })

  test("counts serialized in-flight sidecars in queue limits", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const writer: EventStoreBatchWriter = {
      commitItems: async (items) => {
        await gate
        return items.map(() => ({ kind: "stored" as const, events: [] }))
      },
    }
    const lane = createEventStoreWriterLane(writer, { maxQueuedBytes: 80, maxBatchBytes: 80 })
    const result = lane.lease({ kind: "session", sessionId: "s1" }).enqueue(fact("s1", [{ op: "put", kind: "k", key: "x", payload: { text: "x".repeat(100) } }]))

    expect(result.kind).toBe("accepted")
    const second = lane.lease({ kind: "session", sessionId: "s1" }).enqueue(fact("s1"))
    expect(second.kind).toBe("pressure")
    if (second.kind === "pressure") expect(second.reason).toBe("queued_bytes")
    release()
    await lane.dispose()
  })
})

describe("event store writer lane drain", () => {
  test("after a failed batch the lane drains new events with contiguous readback", () => withLaneStore(async (dbPath) => {
    const store = createSqliteEventStore(dbPath)
    let attempts = 0
    const flakyWriter: EventStoreBatchWriter = {
      commitItems: (items) => {
        if (++attempts === 1) {
          throw new Error("substrate refused the batch")
        }
        return store.commitItems(items)
      },
    }
    const lane = createEventStoreWriterLane(flakyWriter)
    try {
      const lease = lane.lease({ kind: "session", sessionId: "s2" })
      const doomed = lease.enqueue(textFact("s2", "doomed"))
      if (doomed.kind !== "accepted") throw new Error(`expected accepted, got ${doomed.kind}`)

      const failedDrain = await lease.drain()
      expect(failedDrain.kind).toBe("failed")
      expect(attempts).toBe(1)
      await expect(doomed.commit).rejects.toThrow("substrate refused the batch")
      expect(lane.state()).toBe("open")

      const survivor = lease.enqueue(textFact("s2", "survivor"))
      if (survivor.kind !== "accepted") throw new Error("expected accepted write after failure")
      expect(lease.enqueue(textFact("s2", "next")).kind).toBe("accepted")
      const drained = await lease.drain()
      expect(drained.kind).toBe("drained")
      expect(drained.acked).toHaveLength(2)
      expect((await survivor.commit).payload).toEqual({ text: "survivor" })
      const events = store.read({ aggregateId: "session:s2" })
      expect(events.map((event) => event.seq)).toEqual([0, 1])
      expect(new Set(events.map((event) => event.id)).size).toBe(2)
      expect(events.map((event) => event.payload)).toEqual([{ text: "survivor" }, { text: "next" }])
      lease.dispose()
    } finally {
      await lane.dispose()
      store.close()
    }
  }))

  test("a final append the substrate refuses is a failed drain, and everything acked before it reads back", () => withLaneStore(async (dbPath) => {
    const store = createSqliteEventStore(dbPath)
    const lane = createEventStoreWriterLane(store)
    const lease = lane.lease({ kind: "session", sessionId: "s3" })

    expect(lease.enqueue(textFact("s3", "written")).kind).toBe("accepted")
    expect((await lease.drain()).kind).toBe("drained")

    const unwritten = lease.enqueue(textFact("s3", "unwritten"))
    if (unwritten.kind !== "accepted") throw new Error(`expected accepted, got ${unwritten.kind}`)
    // The substrate goes away before the lane's last write, with a ticket the
    // lane accepted still queued: the drain cannot succeed and must say so.
    store.close()

    const drained = await lane.dispose()

    expect(drained.kind).toBe("failed")
    await expect(unwritten.commit).rejects.toThrow()

    const reopened = createSqliteEventStore(dbPath)
    try {
      expect(reopened.read({ aggregateId: "session:s3" }).map((event) => event.payload)).toEqual([{ text: "written" }])
    } finally {
      reopened.close()
    }
  }))
})

describe("event store writer lane urgent writes", () => {
  const item = (n: number, sessionId: string, fields: Partial<GuardedEventStoreAppend> = {}): GuardedEventStoreAppend => ({ ...fact(sessionId), payload: { n }, ...fields })

  /** The order in which the lane commits `items`, all queued in one tick. */
  async function commitOrder(items: readonly (readonly GuardedEventStoreAppend[])[]): Promise<unknown[]> {
    const committed: unknown[] = []
    const lane = createEventStoreWriterLane({
      commitItems(batch) {
        committed.push(...batch.map(({ events }) => events[0]?.payload.n))
        return batch.map(() => ({ kind: "stored", events: [] }))
      },
    }, { maxBatchEvents: 1 })
    for (const events of items) void lane.appendBatch(events)
    expect((await lane.dispose()).kind).toBe("drained")
    return committed
  }

  const urgent = item(9, "cut", { urgent: true })
  test.each([
    { link: "its session", queued: [[item(1, "other")], [item(2, "cut", { aggregateId: "conversation:cut" })], [item(3, "other")]], order: [2, 9, 1, 3] },
    { link: "its aggregate", queued: [[item(1, "other")], [item(2, "writer", { aggregateId: "session:cut" })], [item(3, "other")]], order: [2, 9, 1, 3] },
    { link: "a guard on its aggregate", queued: [[item(1, "other")], [item(2, "guarded", { aggregateGuards: [{ aggregateId: "session:cut", expectedSeq: 0 }] })], [item(3, "other")]], order: [2, 9, 1, 3] },
    { link: "a cell of its session", queued: [[item(1, "other")], [item(2, "member", { inFlight: [{ op: "drop", kind: "k", key: "x", sessionId: "cut" }] })], [item(3, "other")]], order: [2, 9, 1, 3] },
    { link: "another moved item", queued: [[item(1, "other")], [item(2, "parent")], [item(3, "other")], [item(4, "parent"), item(4, "child")], [item(5, "child"), item(5, "cut")]], order: [2, 4, 5, 9, 1, 3] },
  ])("an urgent item passes other sessions with every queued item linked by $link", async ({ queued, order }) => {
    expect(await commitOrder([...queued, [urgent]])).toEqual([...order])
  })

  test("an urgent item moves behind the aggregate that its own guard reads", async () => {
    expect(await commitOrder([[item(1, "other")], [item(2, "owner")], [item(9, "cut", { urgent: true, aggregateGuards: [{ aggregateId: "session:owner", expectedSeq: 1 }] })]])).toEqual([2, 9, 1])
  })

  test("urgent items keep their own order, and later items of a moved session stay behind it", async () => {
    expect(await commitOrder([
      [item(1, "other")], [item(2, "a")], [item(3, "a", { urgent: true })], [item(4, "a")], [item(5, "b", { urgent: true })], [item(6, "a", { urgent: true })],
    ])).toEqual([2, 3, 5, 4, 6, 1])
  })
})

describe("event store writer lane pressure", () => {
  test("an append under pressure waits for the items queued before it, not for the other sessions to stop writing", async () => {
    const committed: string[] = []
    const lane = createEventStoreWriterLane({
      async commitItems(items) {
        committed.push(...items.map(({ sessionId }) => sessionId))
        await Promise.resolve()
        return items.map(() => ({ kind: "stored", events: [] }))
      },
    }, { maxBatchEvents: 1, maxQueuedEvents: 6 })
    const steady = async (sessionId: string) => { for (let n = 0; n < 40; n += 1) await lane.appendWriteItem({ sessionId, events: [fact(sessionId)] }) }
    const writers = ["a", "b", "c", "d", "e", "f"].map(steady)
    expect(lane.snapshot().queuedEvents).toBe(6)
    await lane.appendWriteItem({ sessionId: "pressured", events: [fact("pressured")] })
    await Promise.all(writers)
    await lane.dispose()
    expect(committed.indexOf("pressured")).toBeLessThan(20)
  })
})

describe("event store writer lane settlement", () => {
  /** A lane that commits one item at a time and answers each when the test settles it. */
  function heldLane() {
    const settle = new Map<string, (settlement: EventStoreItemSettlement) => void>()
    const lane = createEventStoreWriterLane({
      commitItems: ([held]) => new Promise((resolve) => { settle.set(held!.sessionId, (settlement) => resolve([settlement])) }),
    }, { maxBatchEvents: 1 })
    const answer = async (sessionId: string, settlement: EventStoreItemSettlement) => {
      for (let turn = 0; turn < 20 && !settle.has(sessionId); turn += 1) await Bun.sleep(0)
      settle.get(sessionId)!(settlement)
    }
    return { lane, answer }
  }
  const stored: EventStoreItemSettlement = { kind: "stored", events: [] }
  const refused: EventStoreItemSettlement = { kind: "rejected", error: new Error("refused") }

  test("a lease barrier waits for its own items, not for later items of other sessions", async () => {
    const { lane, answer } = heldLane()
    const lease = lane.lease({ kind: "session", sessionId: "own" })
    lease.enqueue(fact("own"))
    const other = lane.append(fact("other")).catch(() => {})
    try {
      const barrier = lease.flush()
      await answer("own", stored)
      expect(await Promise.race([barrier.then(({ kind }) => kind), Bun.sleep(20).then(() => "still waiting")])).toBe("drained")
    } finally {
      await answer("other", stored)
      await other
      await lane.dispose()
    }
  })

  test.each([
    { receiver: "the append's caller", outcome: "drained" },
    { receiver: "the lease barrier", outcome: "drained" },
    { receiver: "nobody", outcome: "failed" },
  ])("disposal that joins a running flush reports $outcome for a failure that $receiver received", async ({ receiver, outcome }) => {
    const { lane, answer } = heldLane()
    const lease = lane.lease({ kind: "session", sessionId: "failed" })
    const failed = receiver === "the append's caller" ? lane.append(fact("failed")) : lease.enqueue(fact("failed"))
    const last = lane.append(fact("last")).catch(() => {})
    const barrier = receiver === "the lease barrier" ? lease.flush() : undefined
    await answer("failed", refused)
    if (failed instanceof Promise) await expect(failed).rejects.toThrow("refused")
    const disposed = lane.dispose()
    await answer("last", stored)
    await last
    if (barrier) expect((await barrier).kind).toBe("failed")
    expect((await disposed).kind).toBe(outcome)
  })
})

describe("event store writer lane fairness", () => {
  test("carries the work budget across completed flushes and drains after yielding", async () => {
    let now = 0
    let calls = 0
    let releaseTurn: () => void = () => {}
    const lane = createEventStoreWriterLane({
      commitItems(items) {
        calls += 1
        now += 3
        return items.map(() => ({ kind: "stored", events: [] }))
      },
    }, {}, {
      now: () => now,
      sleep: async (ms) => { now += ms },
      nextTurn: () => new Promise<void>((resolve) => { releaseTurn = resolve }),
    })
    try {
      await lane.append(fact("s1"))
      await lane.flush()
      expect(calls).toBe(1)
      await lane.append(fact("s2"))
      await lane.flush()
      const third = lane.append(fact("s3"))
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
      expect(calls).toBe(2)
      const draining = lane.dispose()
      expect(lane.state()).toBe("draining")
      releaseTurn()
      await third
      expect(calls).toBe(3)
      releaseTurn()
      expect((await draining).kind).toBe("drained")
    } finally {
      releaseTurn()
      await lane.dispose()
    }
  })

  test("starts a fresh lone enqueue without waiting when the event loop already yielded", async () => {
    let now = 0
    let calls = 0
    let releaseTurn: () => void = () => {}
    const lane = createEventStoreWriterLane({
      commitItems(items) { calls += 1; now += 5; return items.map(() => ({ kind: "stored", events: [] })) },
    }, {}, {
      now: () => now,
      sleep: async (ms) => { now += ms },
      nextTurn: () => new Promise<void>((resolve) => { releaseTurn = resolve }),
    })
    try {
      await lane.append(fact("s1"))
      releaseTurn()
      await Promise.resolve()
      now += 1_000
      await lane.append(fact("s2"))
      expect(calls).toBe(2)
    } finally {
      releaseTurn()
      await lane.dispose()
    }
  })
})

describe("event store writer lane lock patience", () => {
  test("retries a released 200ms lock within 50ms without spinning", async () => {
    let now = 0
    const sleeps: number[] = []
    const lane = createEventStoreWriterLane({
      commitItems(items) {
        if (now < 200) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
        return items.map(() => ({ kind: "stored", events: [] }))
      },
    }, {}, { now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms } })
    try {
      await lane.append(fact("s1"))
      expect(now).toBeGreaterThanOrEqual(200)
      expect(now).toBeLessThanOrEqual(250)
      expect(sleeps.every((ms) => ms >= 10 && ms <= 50)).toBe(true)
    } finally { await lane.dispose() }
  })

  test("can commit near the original deadline without letting a later item overtake it", async () => {
    let now = 0
    const committed: string[] = []
    const lane = createEventStoreWriterLane({
      commitItems(items) {
        if (now < 20_000) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
        committed.push(...items.map((item) => item.sessionId))
        return items.map(() => ({ kind: "stored", events: [] }))
      },
    }, { maxBatchEvents: 1 }, {
      now: () => now,
      sleep: async (ms: number) => { now += ms },
    })
    const first = lane.lease({ kind: "session", sessionId: "s1" }).enqueue(fact("s1"))
    const second = lane.lease({ kind: "session", sessionId: "s2" }).enqueue(fact("s2"))
    if (first.kind !== "accepted" || second.kind !== "accepted") throw new Error("expected accepted")
    const drained = await lane.dispose()
    expect(drained.kind).toBe("drained")
    expect(now).toBe(20_020)
    expect(committed).toEqual(["s1", "s2"])
    expect(first.ticket.state()).toBe("acked")
    expect(second.ticket.state()).toBe("acked")
  })

  test("spends the existing 20,525ms budget cooperatively with capped backoff", async () => {
    let now = 1_000
    const sleeps: number[] = []
    const attempts: number[] = []
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    const lane = createEventStoreWriterLane({
      commitItems() {
        attempts.push(now)
        throw busy
      },
    }, {}, {
      now: () => now,
      sleep: async (ms: number) => { sleeps.push(ms); now += ms },
    })
    const accepted = lane.lease({ kind: "session", sessionId: "s1" }).enqueue(fact("s1"))
    if (accepted.kind !== "accepted") throw new Error("expected accepted")
    try {
      await expect(accepted.commit).rejects.toBe(busy)
      expect(sleeps.slice(0, 4)).toEqual([10, 20, 40, 50])
      expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(20_525)
      expect(now).toBe(21_525)
      expect(Math.max(...attempts)).toBeLessThan(now)
      expect(accepted.ticket.state()).toBe("failed")
      expect(lane.state()).toBe("open")
    } finally {
      await lane.dispose()
    }
  })

  test("includes commit time in the deadline and caps the last sleep", async () => {
    let now = 0
    const sleeps: number[] = []
    let attempts = 0
    const lane = createEventStoreWriterLane({
      commitItems() {
        attempts += 1
        now += 10_250
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
      },
    }, {}, {
      now: () => now,
      sleep: async (ms: number) => { sleeps.push(ms); now += ms },
    })
    try {
      await expect(lane.append(fact("s1"))).rejects.toThrow("database is locked")
      expect(sleeps).toEqual([10, 15])
      expect(now).toBe(20_525)
      expect(attempts).toBe(2)
    } finally {
      await lane.dispose()
    }
  })

  test("does not start another commit when the retry timer wakes after the deadline", async () => {
    let now = 0
    let attempts = 0
    const lane = createEventStoreWriterLane({
      commitItems() {
        attempts += 1
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
      },
    }, {}, {
      now: () => now,
      sleep: async () => { now += 30_000 },
    })
    try {
      await expect(lane.append(fact("s1"))).rejects.toThrow("database is locked")
      expect(attempts).toBe(1)
    } finally {
      await lane.dispose()
    }
  })
})
