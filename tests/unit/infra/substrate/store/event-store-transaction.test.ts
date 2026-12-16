import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"

let tmpDir: string
let store: LocalSqliteEventStore

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-txn-"))
  store = createSqliteEventStore(path.join(tmpDir, "flywheel.sqlite"))
})

afterEach(() => {
  store.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

function fact(type: string) {
  return {
    aggregateId: "session:txn",
    type,
    version: 1,
    timestamp: 1,
    actor: "flywheel",
    sessionId: "txn",
    payload: {},
  }
}

describe("EventStore.transaction", () => {
  test("rolls back single and batch appends when callback throws", () => {
    expect(() =>
      store.transaction(() => {
        store.append(fact("a.one"))
        store.appendBatch([fact("a.two"), fact("a.three")])
        throw new Error("boom")
      }),
    ).toThrow("boom")

    expect(store.read({ aggregateId: "session:txn" })).toEqual([])
  })

  test("rejects nested transactions and rolls back the outer append", () => {
    expect(() =>
      store.transaction(() => {
        store.append(fact("a.one"))
        store.transaction(() => {
          store.append(fact("a.two"))
        })
      }),
    ).toThrow("EventStore.transaction does not support nesting")

    expect(store.read({ aggregateId: "session:txn" })).toEqual([])
  })

})
