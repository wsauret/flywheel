import { describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { formatStorageBytes } from "../../../../src/protocol/store-reclaim.js"
import { planSessionContent } from "../../../../src/infra/substrate/session-content.js"
import { hasRequestIndex } from "../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { readStoreUsage } from "../../../../src/orchestration/session/persistence/storage/event-store-maintenance.js"
import { openExistingContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory.js"
import { rebuildEventStore, storeHeldElsewhere } from "../../../../src/orchestration/session/persistence/storage/event-store-rebuild.js"
import { reclaimStoreExclusively } from "../../../../src/orchestration/workspace-state/store-reclaim.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { withEventStore } from "../../../../src/infra/substrate/store/with-event-store.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { finalizeTestSessionDeletion } from "../session/_session-manager-fixtures.js"
import { promptFixed, section, sharedTextOf, storeInline } from "../../../helpers/shared-prompt-facts.js"
import { contentForms, storeFrames } from "../../../helpers/stored-content.js"
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js"
import { canonicalTestDirectory, temporaryDirectories, testDirectories, projectFolders } from "../../../helpers/directories.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

/** What the system answers for a volume with `freeBytes` free. */
function volume(freeBytes: number): fs.StatsFs {
  return { type: 0, bsize: 1, frsize: 1, blocks: freeBytes, bfree: freeBytes, bavail: freeBytes, files: 0, ffree: 0 }
}

describe("Reclaim storage", () => {
  test("refuses a project without a store", async () => {
    const projectRoot = canonicalTestDirectory(temporary("flywheel-store-reclaim-"))
    expect((await reclaimStoreExclusively(projectFolders(projectRoot))).outcome).toMatchObject({ kind: "refused", reason: "no-store" })
  })

  test.each([
    ["erases the deleted chats of a project", "other", ["session.deleted"]],
    ["keeps the deleted chats of a checkout of Flywheel's own source", "flywheel-tui", undefined],
  ])("%s", async (_case, packageName, left) => {
    const projectRoot = canonicalTestDirectory(temporary("flywheel-store-reclaim-"))
    writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: packageName }))
    prepareWorkspaceState(testDirectories(projectRoot)).generation.release()
    const rowsOf = (sessionId: string) => withEventStore(projectStateDir(projectRoot), (store) => store.read({}).filter((fact) => fact.sessionId === sessionId).map(({ type }) => type))
    await withEventStore(projectStateDir(projectRoot), async (store) => {
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      for (const id of ["gone", "kept"]) await manager.createChat({ id, conversationId: `${id}-conversation`, name: id })
      await finalizeTestSessionDeletion(manager, "gone")
    })
    const before = { gone: await rowsOf("gone"), kept: await rowsOf("kept") }

    const { outcome } = await reclaimStoreExclusively(projectFolders(projectRoot))

    expect(await rowsOf("gone")).toEqual(left ?? before.gone)
    expect(await rowsOf("kept")).toEqual(before.kept)
    expect(outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: left === undefined ? 0 : before.gone.length - left.length })
  })
})

const UNNAMED_TEXT = "content that nothing names"

/** A project whose closed store an older release wrote: not in incremental
 *  mode, without the request-id index, and with the old search table, a content
 *  node that nothing names, four rows of a retired family, and the free pages of deleted rows. */
function olderProject() {
  const projectRoot = canonicalTestDirectory(temporary("flywheel-store-reclaim-"))
  prepareWorkspaceState(testDirectories(projectRoot)).generation.release()
  const dbPath = resolveEventStoreDbFile(projectStateDir(projectRoot))
  createSqliteEventStore(dbPath).close()
  using db = new Database(dbPath)
  db.exec("PRAGMA auto_vacuum = NONE")
  db.exec("VACUUM")
  db.exec("drop index event_request_idx")
  db.exec("create virtual table conversation_recall_fts using fts5(content, conversation_id unindexed)")
  db.exec("insert into conversation_recall_fts values ('an indexed answer', 'c')")
  db.exec("insert into event_sequence (aggregate_id, seq) values ('session:old', 4), ('session:kept', 300)")
  const insert = db.query<unknown, { $type: string; $session: string; $rows: number; $payload: string }>(`
    with recursive n(i) as (select 1 union all select i + 1 from n where i < $rows)
    insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload)
    select $session || i, 'session:' || $session, i, $type, 1, 1000 + i, 'provider', $session, $payload from n
  `)
  insert.run({ $type: "model.stream.event_observed", $session: "old", $rows: 4, $payload: JSON.stringify({ blob: "x".repeat(1024 * 1024) }) })
  insert.run({ $type: "test.kept", $session: "kept", $rows: 300, $payload: JSON.stringify({ requestId: "r", text: "y".repeat(500) }) })
  // Staged content whose fact was never written, from before holds.
  const [lost] = planSessionContent(UNNAMED_TEXT).nodes
  db.query("insert into tool_content (session_id, sha256, content, bytes, session_content_node) values ('kept', ?1, ?2, length(?2), 1)").run(lost!.sha256, JSON.stringify(lost!.node))
  // A hole in the positions, which the copy must keep.
  db.exec("delete from event where session_id = 'kept' and seq between 100 and 200")
  return { projectRoot, dbPath }
}

/** The store's files, and every row that a run leaves. */
const storeFiles = (dbPath: string) => readdirSync(dirname(dbPath)).filter((name) => name.startsWith("flywheel.sqlite")).sort()
function keptRows(dbPath: string) {
  using db = new Database(dbPath, { readonly: true })
  return {
    events: db.query("select * from event where session_id = 'kept' order by position").all(),
    sequences: db.query("select * from event_sequence order by aggregate_id").all(),
    newest: db.query("select seq from sqlite_sequence where name = 'event'").all(),
  }
}

/** Damages the store as a torn write can: an index lost one entry. SQLite
 *  copies the index as it is, and only the check of the copy finds it. */
function dropOneIndexEntry(dbPath: string): void {
  let entryCountAt: number
  {
    using db = new Database(dbPath)
    db.exec("create table damaged (x integer, wide text); create index damaged_idx on damaged(x)")
    db.exec("insert into damaged values (1, hex(zeroblob(50))), (2, hex(zeroblob(50))), (3, hex(zeroblob(50)))")
    const { page, size } = db.query<{ page: number; size: number }, []>("select rootpage as page, (select page_size from pragma_page_size) as size from sqlite_master where name = 'damaged_idx'").get()!
    // The entry count of a b-tree page is the two bytes at its offset 3.
    entryCountAt = (page - 1) * size + 3
  }
  const file = fs.openSync(dbPath, "r+")
  try {
    fs.writeSync(file, Uint8Array.of(0, 2), 0, 2, entryCountAt)
  } finally {
    fs.closeSync(file)
  }
}

describe("the rebuild", () => {
  test("gives an older store incremental mode, no old search table, no unnamed content, equal remaining rows, and one file", async () => {
    const { projectRoot, dbPath } = olderProject()
    const before = keptRows(dbPath)

    const records: DebugLogRecordInput[] = []
    await Log.init({ forward: (record) => { records.push(record) } })
    const { outcome, rebuild } = await reclaimStoreExclusively(projectFolders(projectRoot)).finally(() => Log.closeGlobal())

    expect(outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: 4 })
    if (outcome.kind !== "reclaimed") throw new Error("not reclaimed")
    expect(outcome.afterBytes).toBeLessThan(outcome.beforeBytes / 2)
    expect(outcome.afterBytes).toBe(statSync(dbPath).size)
    expect(rebuild).toEqual({ rebuiltBytes: expect.any(Number), verifyMs: expect.any(Number) })
    expect(records.filter((record) => record.type === "event_store.request_index.built")).toHaveLength(1)
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    if (POSIX_FILE_MODES) expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    expect(readStoreUsage(dbPath, 0)).toMatchObject({ incremental: true })
    expect(keptRows(dbPath)).toEqual(before)
    using db = new Database(dbPath, { readonly: true })
    expect(db.query("select name from sqlite_master where name like 'conversation_recall_fts%'").all()).toEqual([])
    expect(db.query("select sha256 from tool_content").all()).toEqual([])
    expect(hasRequestIndex(db)).toBe(true)
  })

  test("moves inline prompt text to the shared store before the copy, which holds both of its tables, and the collection of unnamed content leaves them", async () => {
    const { projectRoot, dbPath } = olderProject()
    const promptsOf = () => withEventStore(projectStateDir(projectRoot), (store) => JSON.stringify(store.read({ types: ["conversation.prompt.fixed"] })))
    await withEventStore(projectStateDir(projectRoot), (store) => {
      for (const sessionId of ["one", "two"]) store.append(promptFixed(sessionId, [section("core"), section(sessionId)]))
      using db = new Database(dbPath)
      storeInline(db, store.read({ types: ["conversation.prompt.fixed"] }))
      // The collection runs beside this text and its name, which belong to the session of the unnamed node. The
      // conversion does not store them again.
      store.append(promptFixed("kept", [section("new")]))
    })
    const stored = () => {
      using db = new Database(dbPath, { readonly: true })
      return { ...sharedTextOf(db), content: db.query("select sha256 from tool_content").all() }
    }
    const before = await promptsOf()
    expect(stored()).toMatchObject({ names: [["kept", section("new")]], content: { length: 1 } })
    const { outcome, sharedPrompts } = await reclaimStoreExclusively(projectFolders(projectRoot))
    expect(outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: 4 })
    expect(sharedPrompts).toMatchObject({ rows: 2 })
    const shared = { texts: ["new", "core", "one", "two"].map(section), names: [["kept", section("new")], ["one", section("core")], ["one", section("one")], ["two", section("core")], ["two", section("two")]], unnamed: 0, content: [] }
    expect(stored()).toEqual(shared)
    expect(await promptsOf()).toBe(before)

    // The next run has nothing to move, and its copy keeps what the first one stored.
    expect(await reclaimStoreExclusively(projectFolders(projectRoot))).toMatchObject({ outcome: { kind: "reclaimed" }, sharedPrompts: { rows: 0 } })
    expect(stored()).toEqual(shared)
    expect(await promptsOf()).toBe(before)
  })

  test("keeps state generation 3, and each frame of a content that a fact names", async () => {
    const { projectRoot, dbPath } = olderProject()
    const named = planSessionContent("an image that a fact names ".repeat(20_000))
    await withEventStore(projectStateDir(projectRoot), (store) => {
      store.stageSessionContentNodes("kept", named.nodes)
      store.append({ aggregateId: "session:kept", sessionId: "kept", type: "test.named", version: 1, actor: "flywheel", timestamp: 1, payload: { part: { type: "image_reference", mediaType: "image/png", content: named.reference } } })
    })
    const stored = () => {
      using db = new Database(dbPath)
      return { epoch: db.query("pragma user_version").get(), forms: contentForms(db) }
    }
    {
      using db = new Database(dbPath)
      storeFrames(db)
      db.exec("pragma user_version = 3")
    }
    expect(named.nodes.length).toBeGreaterThan(1)

    expect((await reclaimStoreExclusively(projectFolders(projectRoot))).outcome.kind).toBe("reclaimed")

    expect(stored()).toEqual({ epoch: { user_version: 3 }, forms: named.nodes.map(({ sha256 }) => ({ sha256, form: "blob" })) })
    await withEventStore(projectStateDir(projectRoot), (store) => {
      expect(store.toolContent.resolveSessionContent("kept", named.reference)).toBe("an image that a fact names ".repeat(20_000))
    })
  })

  test("rebuilds a store that is in incremental mode already", async () => {
    const { projectRoot, dbPath } = olderProject()
    await reclaimStoreExclusively(projectFolders(projectRoot))
    const before = keptRows(dbPath)
    expect((await reclaimStoreExclusively(projectFolders(projectRoot))).outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: 0 })
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect(readStoreUsage(dbPath, 0)).toMatchObject({ incremental: true })
    expect(keptRows(dbPath)).toEqual(before)
  })

  test("runs with free space for one copy of the live data, and one byte less refuses with nothing changed", async () => {
    const { projectRoot, dbPath } = olderProject()
    const needed = (readStoreUsage(dbPath, 0)?.liveBytes ?? 0) + 256 * 1024 * 1024
    const before = readFileSync(dbPath)
    using statfs = spyOn(fs, "statfsSync").mockReturnValue(volume(needed - 1))

    expect((await reclaimStoreExclusively(projectFolders(projectRoot))).outcome).toEqual({
      kind: "refused",
      reason: "disk-space",
      message: `Reclaim storage needs ${formatStorageBytes(needed)} free on the disk that holds ${dirname(dbPath)}, and ${formatStorageBytes(needed - 1)} is free. Free 1 B more, then run it again. Nothing was changed.`,
    })
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect(readFileSync(dbPath).equals(before)).toBe(true)

    statfs.mockReturnValue(volume(needed))
    expect((await reclaimStoreExclusively(projectFolders(projectRoot))).outcome.kind).toBe("reclaimed")
  })

  test.each([
    ["holds the write lock of the closed store", "delete", "begin immediate"],
    ["holds the exclusive lock of the closed store", "delete", "begin exclusive"],
    ["has the store open in WAL mode and writes nothing now", "wal", "select count(*) from event"],
  ])("refuses with the store unchanged while another connection %s", async (_case, mode, hold) => {
    const { projectRoot, dbPath } = olderProject()
    const rows = keptRows(dbPath)
    using other = new Database(dbPath)
    other.exec(`pragma journal_mode = ${mode}`)
    other.query(hold).all()
    const before = readFileSync(dbPath)

    // The text names the holder that the person must close: a program without a lease, not a Flywheel session.
    expect((await reclaimStoreExclusively(projectFolders(projectRoot), { busyTimeoutMs: 1 })).outcome).toEqual({ kind: "refused", reason: "busy", message: "Another program has this project's store open. Close that program, then run Reclaim storage again. Nothing was changed." })

    expect(readFileSync(dbPath).equals(before)).toBe(true)
    expect(other.query("pragma journal_mode").get()).toEqual({ journal_mode: mode })
    if (other.inTransaction) other.exec("rollback")
    expect(keptRows(dbPath)).toEqual(rows)
  })

  test("a copy that fails its check is removed, and the old store stays", async () => {
    const { projectRoot, dbPath } = olderProject()
    dropOneIndexEntry(dbPath)
    const before = { rows: keptRows(dbPath), inode: statSync(dbPath).ino }

    await expect(reclaimStoreExclusively(projectFolders(projectRoot))).rejects.toThrow("The check of the copy failed: wrong # of entries in index damaged_idx. The old store stays.")

    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect({ rows: keptRows(dbPath), inode: statSync(dbPath).ino }).toEqual(before)
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(false)
  })

  // Windows flushes no directory.
  test.if(process.platform !== "win32")("a failure after the swap says that the store was rebuilt", async () => {
    const { projectRoot, dbPath } = olderProject()
    const open = fs.openSync
    using _open = spyOn(fs, "openSync").mockImplementation((file, ...rest) => {
      if (file === dirname(dbPath) && readStoreUsage(dbPath, 0)?.incremental) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" })
      return open(file, ...rest)
    })

    await expect(reclaimStoreExclusively(projectFolders(projectRoot))).rejects.toThrow("Flushing the swap to the drive failed: EIO: i/o error, fsync. The store was rebuilt.")

    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(true)
  })

  /** The swap as Windows makes it, with `rename` in place of the system's. */
  function windowsSwap(projectRoot: string, dbPath: string, rename: (from: string, to: string) => void) {
    const flywheel = openExistingContainedDirectory(projectRoot, [".flywheel"])
    if (!flywheel) throw new Error("expected the .flywheel directory")
    let now = 0
    try {
      return rebuildEventStore(flywheel, dbPath, { platform: "win32", sharingRetry: { rename, nowMs: () => now, pause: (ms) => { now += ms } } })
    } finally {
      flywheel.close()
    }
  }

  test("on Windows releases the store before the rename, and lands once the last reader lets go", () => {
    const { projectRoot, dbPath } = olderProject()
    const before = keptRows(dbPath)
    let attempts = 0
    windowsSwap(projectRoot, dbPath, (from, to) => {
      // Windows renames over no open file, so the run itself holds no lock here.
      expect(storeHeldElsewhere(dbPath, 0)).toBe(false)
      if (++attempts < 3) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      fs.renameSync(from, to)
    })
    expect(attempts).toBe(3)
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(true)
    expect(keptRows(dbPath)).toEqual(before)
  })

  test("on Windows a refusal that lasts, or a write after the copy, keeps the old store and removes the copy", () => {
    const { projectRoot, dbPath } = olderProject()
    const before = { rows: keptRows(dbPath), inode: statSync(dbPath).ino }
    const refuse = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }) }
    expect(() => windowsSwap(projectRoot, dbPath, refuse)).toThrow("Putting the copy in place failed: EPERM. The old store stays.")
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    expect({ rows: keptRows(dbPath), inode: statSync(dbPath).ino }).toEqual(before)

    let attempts = 0
    expect(() => windowsSwap(projectRoot, dbPath, () => {
      attempts += 1
      using late = new Database(dbPath)
      late.exec("create table written_late (x)")
      refuse()
    })).toThrow("Putting the copy in place failed: another program wrote the store during its rebuild. The old store stays.")
    expect(attempts).toBe(1)
    expect(storeFiles(dbPath)).toEqual(["flywheel.sqlite"])
    using db = new Database(dbPath, { readonly: true })
    expect(db.query("select name from sqlite_master where name = 'written_late'").all()).toHaveLength(1)
  })
})
