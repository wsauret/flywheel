import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import type { LocalSqliteEventStore, EventStoreAppend, InFlightWrite } from "../../../src/infra/substrate/store/event-store-types.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const dirs: string[] = []
const stores: LocalSqliteEventStore[] = []

function openStore(): LocalSqliteEventStore {
  const dir = mkdtempSync(join(tmpdir(), "flywheel-in-flight-"))
  dirs.push(dir)
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)))
  stores.push(store)
  return store
}

function fact(sessionId: string, inFlight?: readonly InFlightWrite[]): EventStoreAppend {
  return {
    aggregateId: `session:${sessionId}`,
    sessionId,
    type: "session.label.updated",
    version: 1,
    actor: "flywheel",
    timestamp: Date.now(),
    payload: {},
    ...(inFlight ? { inFlight } : {}),
  }
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("in-flight recovery state", () => {
  test("a standalone preparation writes no fact and the outcome retires only its own key", () => {
    const store = openStore()
    store.putInFlight("s1", "file.mutation", "m1", { path: "a.ts" })
    store.putInFlight("s1", "file.mutation", "m2", { path: "b.ts" })
    expect(store.readInFlight("s1", "file.mutation").map((row) => row.key)).toEqual(["m1", "m2"])
    expect(store.read({ aggregateId: "session:s1" })).toEqual([])

    store.append(fact("s1", [{ op: "drop", kind: "file.mutation", key: "m1" }]))
    expect(store.readInFlight("s1", "file.mutation").map((row) => row.key)).toEqual(["m2"])
    expect(store.read({ aggregateId: "session:s1" })).toHaveLength(1)
  })

  test("a provisional chain updates in place outside the facts and clears only for its session and kind", () => {
    const store = openStore()
    for (const key of ["e2", "e1"]) {
      store.append(fact("s1", [{ op: "put", kind: "chat.provisional", key, payload: { key } }]))
    }
    store.append(fact("s1", [{ op: "put", kind: "chat.provisional", key: "e2", payload: { revised: true } }]))

    const chain = store.readInFlight("s1", "chat.provisional")
    expect(chain.map((row) => row.key)).toEqual(["e2", "e1"])
    expect(chain[0]?.payload).toEqual({ revised: true })
    const stored = store.read({ aggregateId: "session:s1" })
    expect(stored).toHaveLength(3)
    expect(stored[2]).not.toHaveProperty("inFlight")
    expect(stored[2]?.payload).toEqual({})

    store.putInFlight("s2", "chat.provisional", "e1", { otherSession: true })
    store.putInFlight("s1", "file.mutation", "e1", { otherKind: true })
    expect(store.readInFlight("s1", "chat.provisional")).toHaveLength(2)
    store.append(fact("s1", [{ op: "clear", kind: "chat.provisional" }]))
    expect(store.readInFlight("s1", "chat.provisional")).toEqual([])
    expect(store.readInFlight("s1", "file.mutation").map((row) => row.payload)).toEqual([{ otherKind: true }])
    expect(store.readInFlight("s2", "chat.provisional").map((row) => row.payload)).toEqual([{ otherSession: true }])
  })

  test("swap lands only on the exact value the caller validated", () => {
    const store = openStore()
    // Insert-if-absent: the second racer's expectation of absence fails.
    expect(store.swapInFlight("s1", "lease", "core", null, { owner: "a" })).toBe(true)
    expect(store.swapInFlight("s1", "lease", "core", null, { owner: "b" })).toBe(false)

    const cell = store.readInFlight("s1", "lease")[0]
    if (!cell) throw new Error("expected a cell")
    // Replace-if-matching: a stale expectation loses, the exact bytes win.
    expect(store.swapInFlight("s1", "lease", "core", JSON.stringify({ owner: "stale" }), { owner: "c" })).toBe(false)
    expect(store.swapInFlight("s1", "lease", "core", cell.raw, { owner: "c" })).toBe(true)

    // Delete-if-matching: same guard, payload null retires the cell.
    const replaced = store.readInFlight("s1", "lease")[0]
    if (!replaced) throw new Error("expected a cell")
    expect(store.swapInFlight("s1", "lease", "core", cell.raw, null)).toBe(false)
    expect(store.swapInFlight("s1", "lease", "core", replaced.raw, null)).toBe(true)
    expect(store.readInFlight("s1", "lease")).toEqual([])
  })

  test("a stale checkpoint rolls back the entire append until every value matches", () => {
    const store = openStore()
    store.putInFlight("s1", "finalized-tool-result", "t1", { ordinal: 0 })
    store.putInFlight("s1", "finalized-tool-result", "t2", { ordinal: 1 })
    const [first, second] = store.readInFlight("s1", "finalized-tool-result")
    if (!first || !second) throw new Error("expected finalized result cells")

    const settle = (expectedRaw: string) => store.append(fact("s1", [
      { op: "swap", kind: "finalized-tool-result", key: "t1", expectedRaw: first.raw, payload: null },
      { op: "swap", kind: "finalized-tool-result", key: "t2", expectedRaw, payload: null },
    ]))
    expect(() => settle(first.raw)).toThrow("In-flight cell changed before guarded swap (s1/finalized-tool-result/t2)")
    expect(store.read({ aggregateId: "session:s1" })).toEqual([])
    expect(store.readInFlight("s1", "finalized-tool-result")).toEqual([first, second])

    settle(second.raw)

    expect(store.readInFlight("s1", "finalized-tool-result")).toEqual([])
    expect(store.read({ aggregateId: "session:s1" })).toHaveLength(1)
  })

  test("a state-only guarded batch retires all cells or none", () => {
    const store = openStore()
    store.putInFlight("s1", "finalized-tool-result", "t1", { ordinal: 0 })
    store.putInFlight("s1", "finalized-tool-result", "t2", { ordinal: 1 })
    const [first, second] = store.readInFlight("s1", "finalized-tool-result")
    if (!first || !second) throw new Error("expected finalized result cells")

    expect(store.swapInFlightBatch("s1", [
      { op: "swap", kind: first.kind, key: first.key, expectedRaw: first.raw, payload: null },
      { op: "swap", kind: second.kind, key: second.key, expectedRaw: "stale", payload: null },
    ])).toBe(false)
    expect(store.readInFlight("s1", "finalized-tool-result")).toHaveLength(2)

    expect(store.swapInFlightBatch("s1", [
      { op: "swap", kind: first.kind, key: first.key, expectedRaw: first.raw, payload: null },
      { op: "swap", kind: second.kind, key: second.key, expectedRaw: second.raw, payload: null },
    ])).toBe(true)
    expect(store.readInFlight("s1", "finalized-tool-result")).toEqual([])
  })

  test("swap refuses to expect absence and write absence", () => {
    const store = openStore()
    expect(() => store.swapInFlight("s1", "lease", "core", null, null)).toThrow("swapInFlight cannot expect absence and write absence")
  })
})
