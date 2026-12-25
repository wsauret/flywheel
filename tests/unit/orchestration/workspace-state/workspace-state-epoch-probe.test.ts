/** The generation epoch probe's openability contract.
 *
 *  Startup classifies a workspace by reading the store's user_version. That
 *  probe must classify every store SQLite can recover, because a refusal
 *  makes the runtime worker respawn against the same refusal forever. */

import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSqliteEventInserter } from "../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { CREATED_STATE_EPOCH } from "../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { testDirectories } from "../../../helpers/directories.js"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"

const tmpRoot = path.join(os.tmpdir(), `flywheel-epoch-probe-${process.pid}-${Date.now()}`)

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function makeWorkspace(): ProjectDirectories {
  const dir = path.join(tmpRoot, crypto.randomUUID())
  fs.mkdirSync(dir, { recursive: true })
  return testDirectories(dir)
}

function prepareAndRelease(directories: ProjectDirectories): void {
  prepareWorkspaceState(directories).generation.release()
}

/** A project whose store was cut with a log: the main file states `epoch`, and
 *  `write` runs in WAL mode. */
function stoppedStore(epoch: number, write: (db: Database) => void) {
  const directories = makeWorkspace()
  const dbFile = resolveEventStoreDbFile(directories.projectRoot)
  fs.mkdirSync(path.dirname(dbFile))
  const source = path.join(directories.projectRoot, "source.sqlite")
  const db = new Database(source)
  try {
    db.exec(`pragma user_version = ${epoch}; pragma journal_mode = wal`)
    write(db)
    for (const suffix of ["", "-wal", "-shm"]) fs.copyFileSync(source + suffix, dbFile + suffix)
  } finally {
    db.close()
  }
  return { directories, dbFile }
}

function readEpoch(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true })
  try {
    const row = db.query<{ user_version?: unknown }, []>("PRAGMA user_version").get()
    return typeof row?.user_version === "number" ? row.user_version : 0
  } finally {
    db.close()
  }
}

describe("the generation epoch probe", () => {
  // The epoch of the main file, and the epoch that the log states.
  it.each([[2, 2], [3, 3], [2, 3]].flatMap(([main, log]) => [false, true].map((current) => ({ main: main!, log: log!, current }))))("classifies a store of epoch $main, and $log in its log, whose current tool content column exists only in the log: $current", ({ main, log, current }) => {
    const { directories, dbFile } = stoppedStore(main, (db) => {
      db.exec("create table tool_content(session_id text, sha256 text, content text, bytes integer, primary key(session_id, sha256))")
      if (current) db.exec("alter table tool_content add column session_content_node integer not null default 0")
      db.exec(`pragma user_version = ${log}`)
    })
    if (current) {
      expect(() => prepareAndRelease(directories)).not.toThrow()
      expect(readEpoch(dbFile)).toBe(log)
    } else {
      const before = fs.readFileSync(`${dbFile}-shm`)
      expect(() => prepareAndRelease(directories)).toThrow("Move the .flywheel folder")
      expect(fs.readFileSync(`${dbFile}-shm`)).toEqual(before)
    }
  })

  it("opens a store whose main file is whole and whose log alone raised the epoch", () => {
    const { directories, dbFile } = stoppedStore(2, (db) => {
      createSqliteEventInserter(db)
      db.exec("pragma wal_checkpoint(truncate); pragma user_version = 3")
    })
    expect(() => prepareAndRelease(directories)).not.toThrow()
    expect(readEpoch(dbFile)).toBe(3)
  })

  it("classifies a WAL store whose stale shm blocks a readonly open instead of refusing the workspace", () => {
    const directories = makeWorkspace()
    prepareAndRelease(directories)
    const dbFile = resolveEventStoreDbFile(directories.projectRoot)

    // Rebuild the state a crash or copy leaves: a WAL-flagged main file with
    // a stale -shm and no -wal. SQLite then refuses a readonly open with
    // SQLITE_CANTOPEN because WAL-index recovery must write the sidecars.
    const db = new Database(dbFile)
    try {
      db.exec("PRAGMA journal_mode = WAL")
      db.exec("CREATE TABLE probe (id integer primary key)")
    } finally {
      db.close()
    }
    fs.rmSync(`${dbFile}-wal`, { force: true })
    fs.writeFileSync(`${dbFile}-shm`, Buffer.alloc(32768))

    // Precondition where the platform's SQLite enforces it: the readonly
    // probe cannot open this state (SQLITE_CANTOPEN, WAL-index recovery must
    // write the sidecars). Some builds recover the sidecars even readonly;
    // there the fallback fixture does not exist and only classification is
    // assertable.
    try {
      readEpoch(dbFile)
    } catch (err) {
      expect(String(err)).toContain("unable to open database file")
    }

    // Admission reads the main file without opening stale sidecars. The
    // first write-capable open of the admitted store can then recover them.
    expect(() => prepareAndRelease(directories)).not.toThrow()
    expect(readEpoch(dbFile)).toBe(CREATED_STATE_EPOCH)
  })

  it("opens a store whose checkpoint was cut after its first page", () => {
    const directories = makeWorkspace()
    prepareAndRelease(directories)
    const dbFile = resolveEventStoreDbFile(directories.projectRoot)
    const members = ["", "-wal", "-shm"].map((suffix) => dbFile + suffix)
    const db = new Database(dbFile)
    let cut: Buffer[]
    try {
      db.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0; create table probe (content text)")
      const insert = db.prepare("insert into probe values (?)")
      for (let row = 0; row < 200; row++) insert.run("x".repeat(4000))
      insert.finalize()
      cut = members.map((file) => fs.readFileSync(file))
      db.exec("pragma wal_checkpoint(passive)")
      // A checkpoint overwrites the main file page by page, so a cut one can
      // leave the new first page over old pages, with the whole log beside it.
      fs.readFileSync(dbFile).copy(cut[0]!, 0, 0, 4096)
    } finally {
      db.close()
    }
    for (const [index, file] of members.entries()) fs.writeFileSync(file, cut[index]!)

    expect(() => prepareAndRelease(directories)).not.toThrow()
    using reopened = new Database(dbFile)
    expect(reopened.query("select count(*) as rows, min(length(content)) as shortest from probe").get()).toEqual({ rows: 200, shortest: 4000 })
  })

  it("still refuses a damaged store that has a log", () => {
    const directories = makeWorkspace()
    const dbFile = resolveEventStoreDbFile(directories.projectRoot)
    fs.mkdirSync(path.dirname(dbFile))
    const main = Buffer.alloc(8192, 7)
    const log = Buffer.alloc(4152, 9)
    fs.writeFileSync(dbFile, main)
    fs.writeFileSync(`${dbFile}-wal`, log)

    expect(() => prepareAndRelease(directories)).toThrow("event store could not be opened")
    expect(fs.readFileSync(dbFile)).toEqual(main)
    expect(fs.readFileSync(`${dbFile}-wal`)).toEqual(log)
  })
})
