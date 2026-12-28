import { constants, Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readEventStoreFile, snapshotEventStore } from "../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const makeDirectory = temporaryDirectories()
const tempDirectory = () => makeDirectory("event-store-snapshot-")

function append(store: ReturnType<typeof createSqliteEventStore>, count: number) {
  for (let index = 0; index < count; index += 1) {
    store.append({ aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, actor: "flywheel", timestamp: 1, payload: { text: "x".repeat(500) } })
  }
}

function facts(file: string): number | undefined {
  using db = new Database(file, { readonly: true })
  expect(db.query<{ quick_check: string }, []>("pragma quick_check").get()?.quick_check).toBe("ok")
  return db.query<{ count: number }, []>("select count(*) as count from event").get()?.count
}

test("copies the committed state of an open store as one file, and the store goes on", async () => {
  const directory = tempDirectory()
  const [source, target] = [join(directory, "source.sqlite"), join(directory, "copy.sqlite")]
  const store = createSqliteEventStore(source)
  try {
    append(store, 50)
    expect(existsSync(`${source}-wal`)).toBe(true)
    await snapshotEventStore(source, target)
    append(store, 5)
  } finally { store.close() }
  expect(facts(target)).toBe(50)
  expect(facts(source)).toBe(55)
  expect(readdirSync(directory).filter((name) => name.startsWith("copy"))).toEqual(["copy.sqlite"])
})

/** A close that a reader held back left a store in this state up to v0.1.7. */
function leaveInWalMode(file: string): void {
  const db = new Database(file)
  db.exec("pragma journal_mode = wal")
  db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0)
  db.close()
  expect(existsSync(`${file}-wal`)).toBe(false)
}

test.each(["closed", "left in WAL mode with no log"])("copies a store that is %s and changes no byte of it", async (kind) => {
  const directory = tempDirectory()
  const [source, target] = [join(directory, "source.sqlite"), join(directory, "copy.sqlite")]
  const store = createSqliteEventStore(source)
  append(store, 50)
  store.close()
  if (kind !== "closed") leaveInWalMode(source)
  const before = readFileSync(source)
  await snapshotEventStore(source, target)
  expect(readFileSync(source).equals(before)).toBe(true)
  expect(readdirSync(directory).sort()).toEqual(["copy.sqlite", "source.sqlite"])
  expect(facts(target)).toBe(50)
})

test("refuses a damaged store and leaves no copy", async () => {
  const directory = tempDirectory()
  const [source, target] = [join(directory, "source.sqlite"), join(directory, "copy.sqlite")]
  const store = createSqliteEventStore(source)
  append(store, 200)
  store.close()
  truncateSync(source, 40_960)
  await expect(snapshotEventStore(source, target)).rejects.toThrow("could not be copied")
  expect(readdirSync(directory)).toEqual(["source.sqlite"])
})

test.each(["open", "closed", "left in WAL mode with no log"])("reads a store that is %s and changes no byte of it", (kind) => {
  const file = join(tempDirectory(), "store.sqlite")
  const store = createSqliteEventStore(file)
  append(store, 50)
  if (kind !== "open") store.close()
  if (kind === "left in WAL mode with no log") leaveInWalMode(file)
  try {
    const before = readFileSync(file)
    expect(readEventStoreFile(file, (reader) => reader.countByAggregate("session:s"))).toBe(50)
    expect(readFileSync(file).equals(before)).toBe(true)
  } finally {
    if (kind === "open") store.close()
  }
})

// A lock of a reader makes the open or the close of the store's owner fail on
// macOS. Nobody can take a lock beside an exclusive one, so a read that
// succeeds here took none.
test("a read of a store that is at rest takes no lock", () => {
  const file = join(tempDirectory(), "store.sqlite")
  const store = createSqliteEventStore(file)
  append(store, 50)
  store.close()
  using owner = new Database(file)
  owner.exec("begin exclusive")
  expect(readEventStoreFile(file, (reader) => reader.countByAggregate("session:s"), { busyTimeoutMs: 0 })).toBe(50)
  owner.exec("rollback")
})

test("a store with a log is read with locks, and is busy to a caller that may not lock", () => {
  const file = join(tempDirectory(), "store.sqlite")
  const store = createSqliteEventStore(file)
  try {
    append(store, 50)
    expect(existsSync(`${file}-wal`)).toBe(true)
    const count = (mayLock: boolean) => readEventStoreFile(file, (reader) => reader.countByAggregate("session:s"), { mayLock: () => mayLock })
    expect(count(true)).toBe(50)
    expect(() => count(false)).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }))
  } finally { store.close() }
})

test("a store in the middle of a transaction with a rollback journal is busy, and is not opened", () => {
  const file = join(tempDirectory(), "store.sqlite")
  const store = createSqliteEventStore(file)
  append(store, 50)
  store.close()
  using owner = new Database(file)
  owner.exec("begin immediate")
  owner.exec("delete from event")
  expect(existsSync(`${file}-journal`)).toBe(true)
  let opened = 0
  const count = () => readEventStoreFile(file, (reader) => { opened += 1; return reader.countByAggregate("session:s") }, { busyTimeoutMs: 0 })
  expect(count).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }))
  expect(opened).toBe(0)
  owner.exec("rollback")
  expect(count()).toBe(50)
})

test("a store at rest that changes under every read is reported as busy, not as what a torn read found", () => {
  const file = join(tempDirectory(), "store.sqlite")
  createSqliteEventStore(file).close()
  let reads = 0
  const read = () => readEventStoreFile(file, () => {
    reads += 1
    const writer = createSqliteEventStore(file)
    append(writer, 1)
    writer.close()
    throw new Error("database disk image is malformed")
  })
  expect(read).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }))
  expect(reads).toBe(5)
})

test.each(["closed", "left in WAL mode with no log"])("a store that is %s and that somebody writes during the read is read again", (kind) => {
  const file = join(tempDirectory(), "store.sqlite")
  const store = createSqliteEventStore(file)
  append(store, 50)
  store.close()
  if (kind !== "closed") leaveInWalMode(file)
  let reads = 0
  const count = readEventStoreFile(file, (reader) => {
    reads += 1
    const seen = reader.countByAggregate("session:s")
    if (reads === 1) {
      const writer = createSqliteEventStore(file)
      append(writer, 5)
      writer.close()
    }
    return seen
  })
  expect(count).toBe(55)
})

test("a read of a store that is no database throws SQLite's reason", () => {
  const file = join(tempDirectory(), "store.sqlite")
  writeFileSync(file, "x".repeat(4_096))
  expect(() => readEventStoreFile(file, (reader) => reader.currentPosition())).toThrow("file is not a database")
})
