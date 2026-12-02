import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import * as path from "node:path"

import type { DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js"
import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { buildRequestIndex, hasRequestIndex, REQUEST_ID_EXPRESSION } from "../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()
let dbFile: string
let store: LocalSqliteEventStore

beforeEach(() => {
  dbFile = path.join(temporaryDirectory("flywheel-event-store-request-index-"), "flywheel.sqlite")
  store = createSqliteEventStore(dbFile)
})

afterEach(() => {
  store.close()
})

describe("request-id index", () => {
  function withRaw<T>(read: (db: Database) => T, options: { readonly?: boolean } = {}): T {
    const db = new Database(dbFile, options)
    try {
      return read(db)
    } finally {
      db.close()
    }
  }

  /** A row whose payload is not JSON, as a damaged or foreign write leaves it. */
  function insertMalformedRow(db: Database): void {
    db.exec("insert or ignore into event_sequence (aggregate_id, seq) values ('session:bad', 1)")
    db.exec("insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload) values ('bad-1', 'session:bad', 1, 'bad.fact', 1, 1, 'flywheel', 'bad', '{not json')")
  }

  test("a new store has it, and a lookup by request id seeks it", () => {
    store.append({ aggregateId: "session:r", type: "model.request", version: 1, timestamp: 1, actor: "flywheel", sessionId: "r", payload: { requestId: "req-1" } })
    const plan = withRaw((db) => {
      expect(hasRequestIndex(db)).toBe(true)
      return db.query<{ detail: string }, [string, number]>(`explain query plan select position from event where ${REQUEST_ID_EXPRESSION} = ? and position > ? order by position desc limit 80`).all("req-1", 0)
    }, { readonly: true })
    expect(plan.map((row) => row.detail).join("\n")).toContain("event_request_idx")
  })

  test("a row whose payload is not JSON inserts with the index present", () => {
    withRaw((db) => {
      insertMalformedRow(db)
      expect(db.query("select count(*) as n from event where id = 'bad-1'").get()).toEqual({ n: 1 })
    })
  })

  test("a store with facts never builds it on open; the build runs once and records its duration and rows", async () => {
    store.append({ aggregateId: "session:txn", type: "a.one", version: 1, timestamp: Date.now(), actor: "flywheel", sessionId: "txn", payload: {} })
    store.append({ aggregateId: "session:r", type: "model.request", version: 1, timestamp: 1, actor: "flywheel", sessionId: "r", payload: { requestId: "req-1" } })
    withRaw((db) => {
      db.exec("drop index event_request_idx")
      insertMalformedRow(db)
    })
    store.close()
    store = createSqliteEventStore(dbFile)
    expect(withRaw(hasRequestIndex, { readonly: true })).toBe(false)
    store.close()

    const records: DebugLogRecordInput[] = []
    await Log.init({ forward: (record) => { records.push(record) } })
    try {
      expect(buildRequestIndex(dbFile)).toMatchObject({ built: true, rows: 3, indexedRows: 1 })
      expect(buildRequestIndex(dbFile)).toEqual({ built: false })
    } finally {
      await Log.closeGlobal()
      store = createSqliteEventStore(dbFile)
    }
    const built = records.filter((record) => record.type === "event_store.request_index.built")
    expect(built).toHaveLength(1)
    expect(built[0]!.payload).toMatchObject({ rows: 3, indexedRows: 1, durationMs: expect.any(Number) })
    expect(withRaw(hasRequestIndex, { readonly: true })).toBe(true)
  })
})
