import { constants, type Database } from "bun:sqlite"

/**
 * Durability contract shared by every Flywheel SQLite store: WAL lets
 * concurrent processes read while one writes, and NORMAL synchronous is the
 * WAL-safe fsync level. The log returns to at most `WAL_SIZE_LIMIT_BYTES`
 * when it starts over. The busy timeout is each store's own lock posture, so
 * the caller states it: bun:sqlite blocks synchronously for the whole wait,
 * which an event store spends to land a write, an availability authority
 * spends only while it acquires its file, and a store the request path reads
 * through must not spend at all.
 *
 * The busy timeout goes first. `journal_mode = WAL` takes an exclusive lock,
 * so a handle that sets it before the timeout fails instantly whenever
 * another process holds the database, which is exactly the moment the timeout
 * exists for.
 */
export function applySqliteBusyTimeout(db: Database, busyTimeoutMs: number): void {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
}

/** Pause between two attempts of the switch to WAL. */
const WAL_SWITCH_RETRY_MS = 5

/** The size that the log file returns to at the first commit after a
 *  checkpoint that lets the log start over (ARCH-SUBSTRATE-062). Without a
 *  limit, SQLite on Linux and Windows never shrinks the `-wal` file while the
 *  store is open, so one long read leaves it at its peak: 79 MB stayed in a
 *  Linux container, and 8 MB with this limit. SQLite on macOS defaults to
 *  32 KiB. The limit belongs to the connection, not to the file, so it holds
 *  when a connection that states it starts the log over. */
const WAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024

export function applySqliteDurabilityPragmas(db: Database, busyTimeoutMs: number): void {
  applySqliteBusyTimeout(db, busyTimeoutMs)
  switchToWal(db, busyTimeoutMs)
  db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`)
  db.exec("PRAGMA synchronous = NORMAL")
}

/** The busy timeout does not cover the switch of a database that is not yet in
 *  WAL mode, which is every new store. SQLite reads the header in a read
 *  transaction and then upgrades it to a write. It never calls the busy
 *  handler for a connection that holds a read lock, because two such waiters
 *  can deadlock. So when two connections create one store at the same moment,
 *  the one that loses the upgrade fails at once with SQLITE_BUSY. After the
 *  winner commits, the file is in WAL mode and the same statement is a no-op.
 *  So the switch tries again until the caller's busy timeout passes. That is
 *  the wait the caller already accepts, and a zero timeout still fails at
 *  once. */
function switchToWal(db: Database, busyTimeoutMs: number): void {
  const deadline = performance.now() + busyTimeoutMs
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL")
      return
    } catch (error) {
      if (!isSqliteBusyError(error) || performance.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_SWITCH_RETRY_MS)
    }
  }
}

/** Folds the log into the main file and leaves the store in rollback mode, so
 *  that a store at rest is one file. Two switches make the sidecars disappear:
 *  Bun keeps SQLITE_FCNTL_PERSIST_WAL on by default, and only a database left
 *  in rollback mode opens read-only with no -shm beside it.
 *
 *  Answers the error that kept the store in WAL mode, such as another
 *  connection that has it open. The sidecars then stay after a close, because
 *  a read-only open needs them, also when the other connection is gone by
 *  then. */
export function foldSqliteWal(db: Database): Error | undefined {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0)
    db.exec("PRAGMA journal_mode = DELETE")
    return undefined
  } catch (error) {
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
    return error instanceof Error ? error : new Error(String(error))
  }
}

/** True when a failed statement lost a race for the database write lock rather
 *  than carrying a bad write. bun:sqlite raises this after `busy_timeout`
 *  expires, so the caller's own patience (an async retry that does not park the
 *  loop) decides what happens next: the statement is still valid and landing it
 *  later is correct. */
export function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = "code" in error ? error.code : undefined
  if (typeof code === "string") return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED"
  return error.message.includes("database is locked") || error.message.includes("database table is locked")
}

/** Primary result codes that say the storage cannot take a write at all: the
 *  disk is full, the file cannot be written, opened, or read as a database.
 *  Trying the same write again meets the same fault until a person frees
 *  space or repairs the file. */
const STORAGE_FAULT_CODES = ["SQLITE_FULL", "SQLITE_IOERR", "SQLITE_READONLY", "SQLITE_CANTOPEN", "SQLITE_CORRUPT", "SQLITE_NOTADB"]

/** The SQLite result code of `error` when it is a storage fault, else
 *  undefined. An extended code, such as `SQLITE_IOERR_WRITE`, counts as its
 *  primary code. */
export function sqliteStorageFaultCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined
  const code = error.code
  return STORAGE_FAULT_CODES.some((fault) => code === fault || code.startsWith(`${fault}_`)) ? code : undefined
}
