import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { planStoredImage } from "../../../../../src/infra/substrate/stored-images.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { migrateFactVersions, type FactUpgrade } from "../../../../../src/orchestration/workspace-state/migrations/engine.js"

const tmpRoot = path.join(os.tmpdir(), `flywheel-fact-migration-watermark-${process.pid}-${Date.now()}`)
afterEach(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

const MIGRATION_ID = "probe-fact-v2"
const upgrade: FactUpgrade = {
  type: "probe.fact",
  fromVersion: 1,
  rebuild: (payload, actor) => ({ version: 2, actor, payload: { ...payload, upgraded: true } }),
}

function makeDbFile(): string {
  fs.mkdirSync(tmpRoot, { recursive: true })
  return path.join(tmpRoot, `${crypto.randomUUID()}.sqlite`)
}

function appendProbes(dbFile: string, version: number, first: number, count = 1): number {
  const store = createSqliteEventStore(dbFile)
  try {
    const stored = store.appendBatch(Array.from({ length: count }, (_, index) => {
      const n = first + index
      return { aggregateId: "session:probe", type: "probe.fact", version, timestamp: n, actor: "agent", sessionId: "probe", payload: { n } }
    }))
    return stored[0]!.position
  } finally {
    store.close()
  }
}

interface Row { position: number; version: number; payload: string }
function rows(dbFile: string, type: string): Row[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<Row, { $type: string }>("select position, version, payload from event where type = $type order by position").all({ $type: type })
  } finally {
    db.close()
  }
}
function headPosition(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<{ position: number }, []>("select max(position) as position from event").get()!.position
  } finally {
    db.close()
  }
}
/** The live watermark rows: their own position is how far the pass has looked. */
const checked = (dbFile: string) => rows(dbFile, "workspace.facts.checked").map((row) => {
  const payload: { migrationId: string } = JSON.parse(row.payload)
  return { position: row.position, migrationId: payload.migrationId }
})

describe("fact migration watermark", () => {
  it("records how far a pass has looked and only scans facts above that on later opens", () => {
    const dbFile = makeDbFile()
    const first = appendProbes(dbFile, 1, 1)

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 1 })
    expect(rows(dbFile, "probe.fact")[0]?.version).toBe(2)
    const afterFirst = checked(dbFile)
    expect(afterFirst).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])
    expect(afterFirst[0]!.position).toBeGreaterThan(first)

    // Nothing appended since: the pass writes nothing at all.
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 0 })
    expect(checked(dbFile)).toEqual(afterFirst)

    // Facts appended above the watermark move it to the head once looked at,
    // one live row per pass, without claiming a repair.
    const noise = appendProbes(dbFile, 2, 2)
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 0 })
    expect(checked(dbFile)).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])
    expect(checked(dbFile)[0]!.position).toBeGreaterThan(noise)
    expect(rows(dbFile, "workspace.facts.migrated")).toHaveLength(1)

    // A legacy fact appended above the watermark is still repaired.
    appendProbes(dbFile, 1, 3)
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 1 })
    expect(rows(dbFile, "probe.fact").map((row) => row.version)).toEqual([2, 2, 2])

    // Below the watermark the store is trusted as already looked at: a row
    // reverted in place there is not rescanned, which is what keeps the pass
    // proportional to new facts instead of to the whole store.
    const db = new Database(dbFile)
    db.query("update event set version = 1 where position = $position").run({ $position: first })
    db.close()
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 0 })
    expect(rows(dbFile, "probe.fact")[0]?.version).toBe(1)
    expect(checked(dbFile)).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])
  })

  it("migrates a store larger than one page in pages instead of refusing it", () => {
    // A workspace with more legacy facts than one transaction rewrites used
    // to throw on the project open path. Each page is its own transaction
    // with its own proof; the watermark lands once, after the last page.
    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1, 7)

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade], 3)).toEqual({ repaired: 7 })
    expect(rows(dbFile, "probe.fact").map((row) => row.version)).toEqual([2, 2, 2, 2, 2, 2, 2])
    expect(rows(dbFile, "workspace.facts.migrated").map((row) => JSON.parse(row.payload).repaired)).toEqual([3, 3, 1])
    expect(checked(dbFile)).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])

    // A store whose legacy count is an exact multiple of the page size needs
    // one empty scan to prove it is done, and that scan moves the watermark.
    const exact = makeDbFile()
    appendProbes(exact, 1, 1, 6)
    expect(migrateFactVersions(exact, MIGRATION_ID, [upgrade], 3)).toEqual({ repaired: 6 })
    expect(rows(exact, "probe.fact").map((row) => row.version)).toEqual([2, 2, 2, 2, 2, 2])
    expect(checked(exact)).toEqual([{ position: headPosition(exact), migrationId: MIGRATION_ID }])
    expect(migrateFactVersions(exact, MIGRATION_ID, [upgrade], 3)).toEqual({ repaired: 0 })
  })

  it("fills one page with sparse candidates, however far apart they are", () => {
    // One search covers 10,000 positions, so the two candidates are in different searches.
    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1)
    appendProbes(dbFile, 2, 2, 10_000)
    appendProbes(dbFile, 1, 10_002)

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade])).toEqual({ repaired: 2 })
    expect(rows(dbFile, "workspace.facts.migrated").map((row) => JSON.parse(row.payload).repaired)).toEqual([2])
    expect(checked(dbFile)).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])
  })

  it("examines full unreadable pages once and repairs later candidates without a skip ledger", () => {
    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1, 7)
    const before = rows(dbFile, "probe.fact")
    const visited: unknown[] = []
    const selective: FactUpgrade = {
      ...upgrade,
      rebuild: (payload, actor, stored) => {
        visited.push(payload.n)
        if (visited.length > 7) throw new Error("candidate rescanned")
        return payload.n === 7 ? upgrade.rebuild(payload, actor, stored) : { kind: "unreadable" }
      },
    }

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [selective], 3)).toEqual({ repaired: 1 })
    expect(visited).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(rows(dbFile, "probe.fact").slice(0, 6)).toEqual(before.slice(0, 6))
    expect(rows(dbFile, "probe.fact")[6]?.version).toBe(2)
    expect(rows(dbFile, "workspace.facts.migrated").map((row) => JSON.parse(row.payload).repaired)).toEqual([1])
    const head = headPosition(dbFile)
    expect(checked(dbFile)).toEqual([{ position: head, migrationId: MIGRATION_ID }])
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [selective], 3)).toEqual({ repaired: 0 })
    expect(visited).toHaveLength(7)
    expect(headPosition(dbFile)).toBe(head)
  })

  it("ends a page at its byte bound, and one row larger than the bound still converts", () => {
    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1, 5)
    const payloadBytes = Buffer.byteLength(JSON.stringify({ n: 1 }))

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [upgrade], { rows: 100, bytes: 2 * payloadBytes })).toEqual({ repaired: 5 })
    expect(rows(dbFile, "workspace.facts.migrated").map((row) => JSON.parse(row.payload).repaired)).toEqual([2, 2, 1])

    const large = makeDbFile()
    appendProbes(large, 1, 1, 2)
    expect(migrateFactVersions(large, MIGRATION_ID, [upgrade], { rows: 100, bytes: 1 })).toEqual({ repaired: 2 })
  })

  it("rebuilds only the rows whose payload holds the mark of the upgrade", () => {
    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1, 4)
    const visited: unknown[] = []
    const marked: FactUpgrade = { ...upgrade, mark: '"n":3', rebuild: (payload, actor, stored) => { visited.push(payload.n); return upgrade.rebuild(payload, actor, stored) } }

    expect(migrateFactVersions(dbFile, MIGRATION_ID, [marked])).toEqual({ repaired: 1 })
    expect(visited).toEqual([3])
    expect(rows(dbFile, "probe.fact").map((row) => row.version)).toEqual([1, 1, 2, 1])
    expect(checked(dbFile)).toEqual([{ position: headPosition(dbFile), migrationId: MIGRATION_ID }])
  })

  it("commits the content of a rebuilt row with the row, and leaves the row of a deleted session as it is", async () => {
    const image = planStoredImage({ type: "image", mediaType: "image/png", data: "AAAA".repeat(500_000) })
    const extracting: FactUpgrade = { ...upgrade, rebuild: (payload, actor) => ({ version: 2, actor, payload: { ...payload, image: image.stored }, sessionContentNodes: image.nodes }) }
    const content = async (dbFile: string) => {
      const store = createSqliteEventStore(dbFile)
      try { return await asAsyncEventReadSurface(store).readSessionContentText?.("probe", image.stored.content) } finally { store.close() }
    }

    const dbFile = makeDbFile()
    appendProbes(dbFile, 1, 1)
    expect(migrateFactVersions(dbFile, MIGRATION_ID, [extracting])).toEqual({ repaired: 1 })
    expect(await content(dbFile)).toBe("AAAA".repeat(500_000))

    const failed = makeDbFile()
    appendProbes(failed, 1, 1, 2)
    const db = new Database(failed)
    try {
      db.exec(`create trigger refuse_second before update on event when old.position = 2
        begin select raise(abort, 'second row fails'); end`)
    } finally { db.close() }
    expect(() => migrateFactVersions(failed, MIGRATION_ID, [extracting])).toThrow("second row fails")
    expect(rows(failed, "probe.fact").map((row) => row.version)).toEqual([1, 1])
    expect(await content(failed)).toBeNull()

    const deleted = makeDbFile()
    appendProbes(deleted, 1, 1)
    const store = createSqliteEventStore(deleted)
    store.append({ aggregateId: "session:probe", type: "session.deleted", version: 1, timestamp: 2, actor: "flywheel", sessionId: "probe", payload: { lastUpdated: "2026-12-01T00:00:00Z" } })
    store.close()
    expect(migrateFactVersions(deleted, MIGRATION_ID, [extracting])).toEqual({ repaired: 0 })
    expect(rows(deleted, "probe.fact").map((row) => row.version)).toEqual([1])
    expect(checked(deleted)).toHaveLength(1)
  })
})
