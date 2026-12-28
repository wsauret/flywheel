import { describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"

import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { withEventStore } from "../../../../../src/infra/substrate/store/with-event-store"
import { temporaryDirectories } from "../../../../helpers/directories"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const makeTmpDir = temporaryDirectories()

function appendFact(store: LocalSqliteEventStore, type: string): void {
  store.append({
    aggregateId: "session:with-store",
    type,
    version: 1,
    timestamp: 1,
    actor: "flywheel",
    sessionId: "with-store",
    payload: {},
  })
}

describe("withEventStore", () => {
  test("closes the store after a successful synchronous callback", () => {
    const baseDir = makeTmpDir("flywheel-with-event-store-")
    let closeCount: number
    const close = spyOn(Database.prototype, "close")

    let result = ""
    try {
      result = withEventStore(projectStateDir(baseDir), (store) => {
        appendFact(store, "fact.recorded")
        return "ok"
      })
    } finally {
      closeCount = close.mock.calls.length
      close.mockRestore()
    }

    expect(result).toBe("ok")
    expect(closeCount).toBe(1)

    const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    try {
      expect(reopened.read({ aggregateId: "session:with-store" }).map((event) => event.type)).toEqual(["fact.recorded"])
    } finally {
      reopened.close()
    }
  })

  test("rethrows callback errors and still closes the store", () => {
    const baseDir = makeTmpDir("flywheel-with-event-store-")
    const original = new Error("boom")
    let closeCount: number
    const close = spyOn(Database.prototype, "close")

    let caught: unknown
    try {
      withEventStore(projectStateDir(baseDir), (store) => {
        appendFact(store, "fact.before-error")
        throw original
      })
    } catch (err) {
      caught = err
    } finally {
      closeCount = close.mock.calls.length
      close.mockRestore()
    }

    expect(caught).toBe(original)
    expect(closeCount).toBe(1)

    const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    try {
      expect(reopened.read({ aggregateId: "session:with-store" }).map((event) => event.type)).toEqual(["fact.before-error"])
    } finally {
      reopened.close()
    }
  })
})
