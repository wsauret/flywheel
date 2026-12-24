import { describe, expect, spyOn, test } from "bun:test"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { GuardedEventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createEventStoreWriterLane } from "../../../../../src/infra/substrate/store/event-store-writer-lane.js"

// The order in which the lane commits the items of several sessions.

const item = (n: number, sessionId: string, fields: Partial<GuardedEventStoreAppend> = {}): GuardedEventStoreAppend => ({
  aggregateId: `session:${sessionId}`, sessionId, type: "session.label.updated", version: 1, actor: "test", timestamp: 1, payload: { n }, ...fields,
})

describe("event store writer lane urgent writes", () => {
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

describe("event store writer lane interrupt window", () => {
  /** A lane that sends one item at a time and holds the first one, so the test
   *  decides what is queued behind it. An item carries its number, its
   *  session, and the sessions whose aggregates it also writes. */
  async function laneWithOneSent(maxQueuedEvents?: number) {
    const committed: unknown[] = []
    const sent = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const lane = createEventStoreWriterLane({
      async commitItems(batch) {
        sent.resolve()
        await gate.promise
        committed.push(...batch.map(({ events }) => events[0]?.payload.n))
        return batch.map(() => ({ kind: "stored", events: [] }))
      },
    }, { maxBatchEvents: 1, ...(maxQueuedEvents === undefined ? {} : { maxQueuedEvents }) })
    const stored: Promise<unknown>[] = []
    const save = (n: number, sessionId: string, alsoWrites: readonly string[] = [], fields: Partial<GuardedEventStoreAppend> = {}): void => {
      stored.push(lane.appendBatch([item(n, sessionId, fields), ...alsoWrites.map((id) => item(n, sessionId, { aggregateId: `session:${id}` }))]))
    }
    save(0, "sent")
    await sent.promise
    return { lane, save, committed: async () => { gate.resolve(); await Promise.all(stored); await lane.dispose(); return committed } }
  }

  test("moves the queued saves of its session ahead when it opens, and every later one until it ends", async () => {
    const { lane, save, committed } = await laneWithOneSent()
    const saved = Promise.withResolvers<void>()
    save(1, "other")
    save(2, "cut")
    save(3, "other")
    save(4, "cut")
    lane.openInterruptWindow("cut", saved.promise)
    save(5, "other")
    save(6, "cut")
    save(7, "cut")
    saved.resolve()
    await saved.promise
    save(8, "cut")
    expect(await committed()).toEqual([0, 2, 4, 6, 7, 1, 3, 5, 8])
  })

  test("a full queue admits an urgent save and the saves of an open window, and holds back only the others", async () => {
    const { lane, save, committed } = await laneWithOneSent(2)
    save(1, "other")
    save(2, "other")
    expect(lane.snapshot().queuedEvents).toBe(2)
    save(3, "rest", [], { urgent: true })
    lane.openInterruptWindow("cut", new Promise(() => {}))
    save(4, "cut")
    save(5, "other")
    expect(await committed()).toEqual([0, 3, 4, 1, 2, 5])
  })

  test("keeps the order of another session that shares an aggregate with an item it moves", async () => {
    const { lane, save, committed } = await laneWithOneSent()
    save(1, "other")
    save(2, "parent")
    save(3, "cut", ["parent"])
    save(4, "parent")
    lane.openInterruptWindow("cut", new Promise(() => {}))
    save(5, "parent")
    save(6, "cut")
    save(7, "cut", ["parent"])
    expect(await committed()).toEqual([0, 2, 3, 6, 4, 5, 7, 1])
  })

  test("stays open until the last of two overlapping interrupts settles, also when a save fails, and records the window once", async () => {
    using info = spyOn(Log.create({ service: "event-store-writer-lane" }), "info").mockImplementation(() => {})
    const { lane, save, committed } = await laneWithOneSent()
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    save(1, "other")
    save(2, "cut")
    lane.openInterruptWindow("cut", first.promise)
    lane.openInterruptWindow("cut", second.promise)
    first.resolve()
    await first.promise
    save(3, "cut")
    second.reject(new Error("the save failed"))
    await second.promise.catch(() => {})
    save(4, "cut")
    expect(await committed()).toEqual([0, 2, 3, 1, 4])
    expect(info.mock.calls).toEqual([
      ["interrupt saves moved ahead of other sessions", { sessionId: "cut", moved: 1, passed: 1, saves: 1, durationMs: expect.any(Number) }],
    ])
  })
})
