import { Database, SQLiteError } from "bun:sqlite"
import { copyFileSync, constants, existsSync, rmSync, statSync } from "node:fs"

import { errorMessage } from "../../diagnostics/error-message.js"
import type { EventStoreReadSurface } from "./event-store-types.js"
import { openReadonlyEventReader, type EventStoreReader } from "./sqlite-event-store.js"

/** How often a snapshot or a read starts again because another process opened
 *  or closed the store under it, which is rare. */
const ATTEMPTS = 5
const RETRY_MS = 200

/** Copies the event store at `source` to the new file `target` as one
 *  committed state, while other processes write and checkpoint it, and never
 *  writes `source`. The copy is a clone where the disk can make one.
 *
 *  With a `-wal` file, a read transaction holds the state: a reader stops
 *  the log from starting over, and no checkpoint passes its mark, so the
 *  database file and then its log are one state together. A store that
 *  nothing has open has no `-wal` file, and one left in WAL mode then opens
 *  for no reader without a write. Its file alone is the state, as long as
 *  nobody opened it during the copy.
 *
 *  The log can hold commits that came after that transaction began, so the
 *  copy is that state or a later one. It must open, hold the newest fact of
 *  the transaction, answer a count that reads one whole index, and be as
 *  long as it states. That finds a torn, short or stale copy. It does not
 *  read every page of a large store, so damage that the source already has
 *  in an unread page travels as it is. A copy that does not match starts
 *  again: on Linux, closing the copied file drops this process's lock on it,
 *  so the last other connection can fold the log away before the log is
 *  copied. Rejects, and leaves no file, when no copy matched. */
export async function snapshotEventStore(source: string, target: string): Promise<void> {
  try {
    for (let attempt = 1; ; attempt += 1) {
      const newest = existsSync(`${source}-wal`) ? copyHeld(source, target) : copyAtRest(source, target)
      if (newest !== undefined && settledCopyHolds(target, newest)) return
      removeDatabase(target)
      if (attempt === ATTEMPTS) throw new Error("no copy held what the store held")
      await Bun.sleep(RETRY_MS)
    }
  } catch (cause) {
    removeDatabase(target)
    throw new Error(`The sessions could not be copied: ${errorMessage(cause)}. Run setup again.`, { cause })
  }
}

/** Reads the event store at `file`, which another process can open, write, or
 *  close meanwhile, and never writes it. macOS opens no store read-only that
 *  was left in WAL mode with no log. Nothing has such a store open, so its
 *  file alone is the state, and a read that somebody opened it under starts
 *  again. */
export function readEventStoreFile<Result>(file: string, read: (reader: EventStoreReadSurface) => Result): Result {
  const readFrom = (reader: EventStoreReader): Result => {
    try { return read(reader) } finally { reader.close() }
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readFrom(openReadonlyEventReader(file))
    } catch (cause) {
      if (!(cause instanceof SQLiteError) || cause.code !== "SQLITE_CANTOPEN" || attempt === ATTEMPTS) throw cause
    }
    const before = restingIdentity(file)
    if (before === undefined) continue
    try {
      const result = readFrom(openReadonlyEventReader(file, { immutable: true }))
      if (restingIdentity(file) === before) return result
    } catch (cause) {
      if (restingIdentity(file) === before) throw cause
    }
  }
}

/** Copies under a read transaction, or answers nothing when the last
 *  connection closed before this one opened. */
function copyHeld(source: string, target: string): number | undefined {
  let db: Database
  try {
    db = new Database(source, { readonly: true })
  } catch (cause) {
    if (!existsSync(`${source}-wal`)) return undefined
    throw cause
  }
  try {
    db.exec("pragma busy_timeout = 5000")
    db.exec("begin")
    let newest: number
    try {
      newest = newestPosition(db)
    } catch (cause) {
      if (!existsSync(`${source}-wal`)) return undefined
      throw cause
    }
    copyFileSync(source, target, constants.COPYFILE_FICLONE)
    if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${target}-wal`, constants.COPYFILE_FICLONE)
    db.exec("rollback")
    return newest
  } finally {
    db.close()
  }
}

/** Copies a store that nothing has open, or answers nothing when somebody
 *  opened it meanwhile. */
function copyAtRest(source: string, target: string): number | undefined {
  const before = restingIdentity(source)
  copyFileSync(source, target, constants.COPYFILE_FICLONE)
  if (before === undefined || restingIdentity(source) !== before) return undefined
  const db = new Database(target)
  try {
    return newestPosition(db)
  } finally {
    db.close()
  }
}

/** What stays the same while nothing opens the store at `file`, or nothing
 *  when somebody has it open. */
function restingIdentity(file: string): string | undefined {
  if (existsSync(`${file}-wal`)) return undefined
  const { ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true })
  return [ino, size, mtimeNs, ctimeNs].join(":")
}

function newestPosition(db: Database): number {
  return db.query<{ position: number | null }, []>("select max(position) as position from event").get()?.position ?? 0
}

/** Folds the log into the copy, so that it is one file, and answers whether
 *  it holds the fact at `newest`. */
function settledCopyHolds(target: string, newest: number): boolean {
  const db = new Database(target)
  try {
    db.exec("pragma wal_checkpoint(truncate)")
    db.exec("pragma journal_mode = delete")
    db.query("select count(*) from event").get()
    const pages = db.query<{ page_count: number }, []>("pragma page_count").get()?.page_count
    const pageSize = db.query<{ page_size: number }, []>("pragma page_size").get()?.page_size
    return newestPosition(db) >= newest && pages !== undefined && pageSize !== undefined && statSync(target).size === pageSize * pages
  } catch (cause) {
    // A copy that SQLite cannot read is the mismatch this looks for.
    if (cause instanceof SQLiteError) return false
    throw cause
  } finally {
    db.close()
    for (const suffix of ["-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true })
  }
}

function removeDatabase(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true })
}
