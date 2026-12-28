/** The state generation of a project: the entries of `.flywheel` that belong to
 *  one epoch of the storage layout.
 *
 *  A release opens only the generations it knows (ARCH-SUBSTRATE-030). Any other
 *  is refused with its exact layout kept, because emptying a store on the word
 *  of a failed read would delete the person's history on a reader bug. */

import { Database, constants as sqlite } from "bun:sqlite"
import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { SESSION_ARTIFACT_ROOTS } from "../../infra/platform/files/paths.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { ServeStartupFailure, type ServeStartRefusal } from "../../protocol/runtime/serve-handshake.js"
import { redactSecrets } from "../../infra/redact-secrets.js"
import { ProjectDataMovedError, stubAt } from "./moved-store.js"
import { DATABASE_MEMBERS, EVENT_STORE_MEMBER, withSideFiles } from "./store-files.js"

/** The epoch of a store that this release creates, and the oldest that it
 *  reads. The only later raise of an epoch is one of the two below. */
export const CREATED_STATE_EPOCH = 2

/** In a store of this epoch, session content can be compressed
 *  (ARCH-SUBSTRATE-063). */
export const COMPRESSED_CONTENT_STATE_EPOCH = 3

/** A build that does not know the entries of the projects does not find all
 *  data of a project whose folder holds a store file of this epoch: the stub of a move, or a store whose
 *  settings are in the entry. Its content can be compressed too. */
export const ENTRIES_STATE_EPOCH = 4

const READABLE_STATE_EPOCHS: readonly number[] = [CREATED_STATE_EPOCH, COMPRESSED_CONTENT_STATE_EPOCH, ENTRIES_STATE_EPOCH]
export const NEWEST_READABLE_STATE_EPOCH = Math.max(...READABLE_STATE_EPOCHS)

const isReadable = (epoch: number): boolean => READABLE_STATE_EPOCHS.includes(epoch)

/** A refusal reason is an operator-facing string. It is redacted and bounded
 *  because it can carry a filesystem error. */
const REASON_MAX_CHARS = 500

/** Admit the generation in the project's held `.flywheel` directory, or create
 *  an empty one where there is none. `dbFile` is the event store path inside
 *  that directory. A created generation holds no facts, so no upgrade pass has
 *  work in it. A live owner requires SQLite locking for a WAL read.
 *
 *  Throws, having touched nothing, for state this release cannot read. */
export function settleWorkspaceGeneration(flywheel: ContainedDirectory, dbFile: string, otherOwnersLive = false): "created" | "current" {
  const present = DATABASE_MEMBERS.filter((name) => flywheel.hasRegularFile(name))
  const artifacts = SESSION_ARTIFACT_ROOTS.filter((name) => flywheel.hasEntry(name))
  if (present.length === 0 && artifacts.length === 0) {
    flywheel.makePrivate()
    createStampedDatabase(flywheel, dbFile, CREATED_STATE_EPOCH)
    return "created"
  }
  if (!present.includes(EVENT_STORE_MEMBER)) {
    throw generationRefusal(`orphaned workspace members without an event store: ${[...present, ...artifacts].join(", ")}`)
  }
  checkGeneration(flywheel, dbFile, present, otherOwnersLive)
  flywheel.makePrivate()
  return "current"
}

/** Refuse unless the held generation is one that this release reads.
 *
 *  Every database member is admitted through the descriptor first, so a link at
 *  the database, its write-ahead log, or its shared-memory file is refused
 *  before SQLite can follow it, and the directory the path names is proven to be
 *  the held one before the handle is opened. Set `otherOwnersLive` when a
 *  participant holds this generation open, including in this process. */
export function requireCurrentGeneration(flywheel: ContainedDirectory, dbFile: string, otherOwnersLive = false): void {
  checkGeneration(flywheel, dbFile, DATABASE_MEMBERS.filter((name) => flywheel.hasRegularFile(name)), otherOwnersLive)
}

/** Whether the held directory has an event store, for a reader that claims
 *  nothing and then opens the store by its path. Refuses a link at the store
 *  or at a side file of it, as every open of the project does. It looks at the
 *  entries only, so it changes nothing and drops no lock on them. */
export function hasEventStore(flywheel: ContainedDirectory): boolean {
  return withSideFiles(EVENT_STORE_MEMBER).filter((name) => flywheel.hasRegularFile(name)).includes(EVENT_STORE_MEMBER)
}

function checkGeneration(flywheel: ContainedDirectory, dbFile: string, present: readonly string[], otherOwnersLive: boolean): void {
  flywheel.requireSamePathAs(path.dirname(dbFile))
  const elsewhere = stubAt(dbFile)
  if (elsewhere) throw new ProjectDataMovedError(elsewhere)
  let stamp: GenerationStamp
  try {
    stamp = readGenerationStamp(dbFile, present.includes(`${EVENT_STORE_MEMBER}-wal`), otherOwnersLive)
  } catch (err) {
    throw generationRefusal(`event store could not be opened: ${errorMessage(err)}`)
  }
  const { epoch, contentSchema } = stamp
  const refusal = epochRefusal(epoch) ?? (contentSchema === "old" ? olderRefusal(epoch) : undefined)
  if (refusal) throw refusal
  for (const name of present) flywheel.admitPrivateFile(name)
}

/** Why this release does not read state of `epoch`, or nothing when it does. */
export function epochRefusal(epoch: number): ServeStartupFailure | undefined {
  // Only a later release stamps an epoch above this one, and only updating
  // Flywheel opens its state; resetting the service never does.
  if (epoch > NEWEST_READABLE_STATE_EPOCH) {
    return generationRefusal(
      `a newer release wrote workspace state epoch ${epoch}; this release reads no epoch above ${NEWEST_READABLE_STATE_EPOCH}`,
      { kind: "state-from-newer-release", stateEpoch: epoch, readableEpoch: NEWEST_READABLE_STATE_EPOCH },
    )
  }
  return epoch < CREATED_STATE_EPOCH ? olderRefusal(epoch) : undefined
}

function olderRefusal(epoch: number): ServeStartupFailure {
  return generationRefusal(
    `an earlier release wrote this workspace state (epoch ${epoch}), and this release no longer reads it. Move the .flywheel folder of the project aside, then open the project again.`,
    { kind: "state-from-older-release", stateEpoch: epoch },
  )
}

function generationRefusal(reason: string, refusal?: ServeStartRefusal): ServeStartupFailure {
  return new ServeStartupFailure(`workspace state cannot be prepared: ${redactSecrets(reason).slice(0, REASON_MAX_CHARS)}`, refusal)
}

interface GenerationStamp {
  readonly epoch: number
  readonly contentSchema?: "absent" | "old" | "current"
}

function readGenerationStamp(dbFile: string, hasWal: boolean, otherOwnersLive: boolean): GenerationStamp {
  // The epoch is stamped before WAL mode, and no writer removes the content
  // column. So the main file alone answers, except in two states that need its
  // log: a missing table or column can be an uncheckpointed upgrade, and a
  // checkpoint that is running or was cut can leave a main file that is
  // readable only with its log. A later release can raise the epoch of a store
  // in WAL mode. A raise inside the readable range changes no answer here, and
  // a raise beyond it is seen only once that release folded its log.
  try {
    // Bun's bundled SQLite on Linux and Windows reads a file: URI only with SQLITE_OPEN_URI;
    // without it the URI is taken as a relative file name and the open fails.
    const main = inspectStore(`${pathToFileURL(dbFile).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI)
    if (!isReadable(main.epoch) || main.contentSchema === "current" || !hasWal) return main
  } catch (err) {
    if (!hasWal) throw err
  }
  // A live owner has already admitted the store. SQLite must coordinate with
  // its locks: closing an ordinary copy descriptor can release them on POSIX.
  if (otherOwnersLive) return inspectStore(dbFile)

  // Even a readonly SQLite open rebuilds a stopped writer's shared memory.
  // Let SQLite recover the committed schema on a private copy instead.
  const directory = mkdtempSync(path.join(tmpdir(), "flywheel-generation-"))
  try {
    const copy = path.join(directory, EVENT_STORE_MEMBER)
    for (const suffix of ["", "-wal"]) copyFileSync(dbFile + suffix, copy + suffix, constants.COPYFILE_FICLONE)
    return inspectStore(copy, { readwrite: true, create: false })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function inspectStore(file: string, options: ConstructorParameters<typeof Database>[1] = { readonly: true }): GenerationStamp {
  const db = new Database(file, options)
  try {
    const epoch = db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version
    if (epoch === undefined) throw new Error("the event store states no epoch")
    if (!isReadable(epoch)) return { epoch }
    const columns = db.query<{ name: string }, []>("pragma table_info(tool_content)").all()
    if (columns.length === 0) return { epoch, contentSchema: "absent" }
    return { epoch, contentSchema: columns.some(({ name }) => name === "session_content_node") ? "current" : "old" }
  } finally {
    db.close()
  }
}

/** Create an empty event store at `dbFile`, a new entry of the held directory,
 *  and stamp it with `epoch`. The entry is created through the descriptor, so
 *  the file SQLite then opens by path is the one this start just made, and the
 *  bytes are flushed before any caller is told the database exists. `also` adds
 *  what the store states from its start. */
export function createStampedDatabase(flywheel: ContainedDirectory, dbFile: string, epoch: number, also: (db: Database) => void = () => {}): void {
  const member = path.basename(dbFile)
  if (!flywheel.createExclusive(member, "")) throw new Error(`workspace state refuses an existing ${member}`)
  flywheel.requireSamePathAs(path.dirname(dbFile))
  const db = new Database(dbFile, { create: true })
  try {
    // Incremental auto-vacuum lets the service give freed pages back to the
    // file system in small idle steps. SQLite fixes the mode when the first
    // page is written, so it is set before the epoch stamp; an older store
    // changes mode only through a rebuild.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL")
    db.exec(`PRAGMA user_version = ${epoch}`)
    also(db)
  } finally {
    db.close()
  }
  flywheel.admitPrivateFile(member)
  flywheel.syncFile(member)
}
