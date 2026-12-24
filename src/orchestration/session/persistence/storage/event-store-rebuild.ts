import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as path from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { flushToDrive } from "../../../../infra/platform/files/atomic-write.js"
import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { applySqliteBusyTimeout, foldSqliteWal, isSqliteBusyError } from "../../../../infra/platform/files/sqlite-durability.js"
import { renameThroughSharing, systemSharingRetry, type SharingRetryOperations } from "../../../../infra/platform/files/windows/windows-file-replacement.js"
import { formatStorageBytes } from "../../../../protocol/store-reclaim.js"
import { AUTO_VACUUM_INCREMENTAL, pragmaNumber, readSizeStats, shouldVacuum, type EventStoreSizeStats, type StoreUsage } from "./event-store-maintenance.js"

/* The whole-store rebuild (ARCH-SUBSTRATE-057). The store is copied into a new
 * file beside it, and one rename gives the copy the store's name. The old file
 * stays whole until that rename. Every function here needs a caller that holds
 * the project's exclusive state generation. */

/** What the name of the unfinished copy adds to the name of the store. */
const REBUILD_SUFFIX = ".rebuild"

/** Free space kept beyond the copy, so the rebuild never fills the disk to its
 *  last byte. */
const REBUILD_MARGIN_BYTES = 256 * 1024 * 1024

const BUSY_TIMEOUT_MS = 5_000

/** The space that a rebuild needs on the store's volume, and what is free. */
export interface StoreRebuildSpace {
  readonly directory: string
  readonly neededBytes: number
  readonly freeBytes: number
}

/** The space for a rebuild of the store at `dbPath`: one copy of its live
 *  data and the margin. SQLite writes the copy straight to its file, so no
 *  other volume is used. The free bytes are read now. */
export function storeRebuildSpace(dbPath: string, usage: Pick<StoreUsage, "liveBytes">): StoreRebuildSpace {
  const directory = path.dirname(dbPath)
  const stats = fs.statfsSync(directory)
  return { directory, neededBytes: usage.liveBytes + REBUILD_MARGIN_BYTES, freeBytes: stats.bavail * stats.bsize }
}

/** The refusal of a run on a short volume, naming `command` and how much more
 *  space it needs, or undefined when the volume has room. */
export function storeRebuildRefusal(space: StoreRebuildSpace, command: string): string | undefined {
  if (space.freeBytes >= space.neededBytes) return undefined
  return `${command} needs ${formatStorageBytes(space.neededBytes)} free on the disk that holds ${space.directory}, and ${formatStorageBytes(space.freeBytes)} is free. Free ${formatStorageBytes(space.neededBytes - space.freeBytes)} more, then run it again. Nothing was changed.`
}

/** Whether another connection keeps the store from a rebuild: one that holds
 *  a lock, or any that has the store open in WAL mode. The generation lease
 *  does not know a program that takes none, such as a database browser. Asked
 *  before the first delete, so a run that cannot swap the store changes
 *  nothing. Only a writable connection can take the exclusive lock that finds
 *  such a holder. This one rolls back at once, so it changes no stored row,
 *  and it changes no journal mode and asks for no checkpoint. */
export function storeHeldElsewhere(dbPath: string, busyTimeoutMs = BUSY_TIMEOUT_MS): boolean {
  const db = new Database(dbPath)
  try {
    applySqliteBusyTimeout(db, busyTimeoutMs)
    db.exec("PRAGMA locking_mode = EXCLUSIVE")
    db.exec("begin exclusive")
    db.exec("rollback")
    return false
  } catch (error) {
    if (isSqliteBusyError(error)) return true
    throw error
  } finally {
    db.close()
  }
}

/** Removes the copy that an interrupted rebuild left in the held `.flywheel`
 *  directory. A project open calls it before its first frame, and it looks up
 *  two names, whatever the store's size. */
export function removeUnfinishedRebuild(flywheel: ContainedDirectory, dbPath: string): void {
  const name = path.basename(dbPath) + REBUILD_SUFFIX
  for (const suffix of ["-journal", ""]) flywheel.removeFile(name + suffix)
}

/** Which store a failed step leaves, as the person who started the run reads it. */
export const OLD_STORE_STAYS = "The old store stays."
export const STORE_WAS_REBUILT = "The store was rebuilt."

/** The failure of one step of a run, in words for the person who started it:
 *  what failed, why, and which store is in place now. */
export function storeStepFailure(step: string, error: unknown, inPlace: string): Error {
  return new Error(`${step} failed: ${errorMessage(error).replace(/\.$/, "")}. ${inPlace}`, { cause: error })
}

/** Runs one step, and throws its failure as `storeStepFailure` states it. */
export function storeStep<T>(step: string, inPlace: string, work: () => T): T {
  try {
    return work()
  } catch (error) {
    throw storeStepFailure(step, error, inPlace)
  }
}

/** What one rebuild did: the size of the new file, and how long its checks took. */
export interface StoreRebuild {
  readonly rebuiltBytes: number
  readonly verifyMs: number
}

/** The platform of the swap, so a test can stand in for Windows. */
interface SwapHost {
  readonly platform: NodeJS.Platform
  readonly sharingRetry: SharingRetryOperations
}

/** Rebuilds the store at `dbPath` in the held `.flywheel` directory, which
 *  returns its free pages to the disk and gives it incremental auto-vacuum
 *  mode. Synchronous, and minutes long on a large store.
 *
 *  Throws a `storeStepFailure` when the store is held elsewhere, the disk
 *  fills, a check of the copy fails, or Windows refuses the swap. The old
 *  store then stays, and the copy is removed. Only a failed flush of the swap
 *  itself throws with the rebuilt store in place. */
export function rebuildEventStore(
  flywheel: ContainedDirectory,
  dbPath: string,
  host: SwapHost = { platform: process.platform, sharingRetry: systemSharingRetry },
): StoreRebuild {
  const rebuilt = dbPath + REBUILD_SUFFIX
  const directory = path.dirname(dbPath)
  storeStep("Removing an earlier unfinished copy", OLD_STORE_STAYS, () => { removeUnfinishedRebuild(flywheel, dbPath) })
  const guard = storeStep("Locking the store", OLD_STORE_STAYS, () => holdWriteLock(dbPath))
  try {
    const rebuiltBytes = storeStep("Copying the store", OLD_STORE_STAYS, () => {
      copyInto(dbPath, rebuilt)
      flywheel.admitPrivateFile(path.basename(rebuilt))
      return fs.statSync(rebuilt).size
    })
    const checked = performance.now()
    storeStep("The check of the copy", OLD_STORE_STAYS, () => { requireEqualCopy(guard, rebuilt) })
    const verifyMs = Math.round(performance.now() - checked)
    // SQLite writes the copy without a flush, so the rename could otherwise
    // reach the drive before the bytes that it names.
    storeStep("Flushing the copy to the drive", OLD_STORE_STAYS, () => {
      flushToDrive(rebuilt, host.platform)
      flushToDrive(directory, host.platform)
    })
    storeStep("Putting the copy in place", OLD_STORE_STAYS, () => {
      if (host.platform === "win32") swapAfterRelease(guard, rebuilt, dbPath, host.sharingRetry)
      else fs.renameSync(rebuilt, dbPath)
    })
    storeStep("Flushing the swap to the drive", STORE_WAS_REBUILT, () => { flushToDrive(directory, host.platform) })
    return { rebuiltBytes, verifyMs }
  } catch (error) {
    removeUnfinishedRebuild(flywheel, dbPath)
    throw error
  } finally {
    guard.close()
  }
}

/** A connection that holds the store's write lock and changes no row, so what
 *  the copy reads is what the swap replaces. The store is one file in rollback
 *  mode first: a log beside the store's name would belong to the old file and
 *  damage the new one. */
function holdWriteLock(dbPath: string): Database {
  const db = new Database(dbPath)
  try {
    applySqliteBusyTimeout(db, BUSY_TIMEOUT_MS)
    const held = foldSqliteWal(db)
    db.exec("begin immediate")
    // Read under the lock, where no other connection can change the mode.
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode
    if (mode !== "delete") throw new Error("another connection keeps the store in WAL mode", { cause: held })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Copies the committed store. It needs a connection of its own, because
 *  SQLite copies no database from inside a transaction. */
function copyInto(dbPath: string, rebuilt: string): void {
  const source = new Database(dbPath, { readonly: true })
  try {
    // Names the mode of the copy, and the store that is read keeps its own. A
    // copy of an incremental store takes the mode over, and there the pragma
    // is a write, which this connection refuses.
    if (pragmaNumber(source, "auto_vacuum") !== AUTO_VACUUM_INCREMENTAL) source.exec("PRAGMA auto_vacuum = INCREMENTAL")
    source.run("VACUUM INTO ?1", [rebuilt])
  } finally {
    source.close()
  }
}

/** Throws unless the copy is sound and holds what `store` holds. SQLite makes
 *  the copy from one read transaction, so equal counts and positions prove it
 *  complete, and no row is compared. */
function requireEqualCopy(store: Database, rebuilt: string): void {
  const copy = new Database(rebuilt, { readonly: true })
  try {
    const problems = copy.query<{ quick_check: string }, []>("PRAGMA quick_check").all().map((row) => row.quick_check)
    if (problems.length !== 1 || problems[0] !== "ok") throw new Error(problems[0] ?? "SQLite gave no answer")
    if (pragmaNumber(copy, "auto_vacuum") !== AUTO_VACUUM_INCREMENTAL) throw new Error("it is not in incremental auto-vacuum mode")
    const tables = store.query<{ name: string }, []>("select name from sqlite_master where type = 'table'").all().map((row) => row.name)
    const equal = (what: string, sql: string): void => {
      if (JSON.stringify(store.query(sql).values()) === JSON.stringify(copy.query(sql).values())) return
      throw new Error(`it differs from the old store in its ${what}`)
    }
    equal("epoch", "PRAGMA user_version")
    equal("schema", "select type, name, tbl_name, sql from sqlite_master order by type, name")
    for (const name of tables) equal(`row count of ${name}`, `select count(*) from "${name.replaceAll('"', '""')}"`)
    if (tables.includes("event")) equal("newest position", "select max(position) from event")
    if (tables.includes("sqlite_sequence")) equal("sequences", "select name, seq from sqlite_sequence order by name")
  } finally {
    copy.close()
  }
}

/** The swap on Windows, which renames over no open file. The write lock ends
 *  before the rename, so each attempt first proves that nobody wrote the store
 *  since. A refusal past the retry's bound leaves the old store in place. */
function swapAfterRelease(guard: Database, rebuilt: string, dbPath: string, sharingRetry: SharingRetryOperations): void {
  const copied = writeStamp(dbPath)
  guard.close()
  renameThroughSharing(rebuilt, dbPath, {
    ...sharingRetry,
    rename: (from, to) => {
      if (writeStamp(dbPath) !== copied) throw new Error("another program wrote the store during its rebuild")
      sharingRetry.rename(from, to)
    },
  })
}

function writeStamp(file: string): string {
  const { size, mtimeNs } = fs.statSync(file, { bigint: true })
  return `${size}:${mtimeNs}`
}

export interface VacuumResult {
  storeFound: true
  dbPath: string
  skippedReason?: "below-threshold"
  before: EventStoreSizeStats
  after?: EventStoreSizeStats
}

/** Rebuilds the store when enough of it is free pages, or always with `force`:
 *  the vacuum of `flywheel events maintain`. */
export function vacuumEventStore(flywheel: ContainedDirectory, dbPath: string, options: { force?: boolean } = {}): VacuumResult {
  const before = sizeOf(dbPath)
  if (!options.force && !shouldVacuum(before)) return { storeFound: true, dbPath, skippedReason: "below-threshold", before }
  rebuildEventStore(flywheel, dbPath)
  return { storeFound: true, dbPath, before, after: sizeOf(dbPath) }
}

function sizeOf(dbPath: string): EventStoreSizeStats {
  const db = new Database(dbPath, { readonly: true })
  try {
    return readSizeStats(db, dbPath)
  } finally {
    db.close()
  }
}
