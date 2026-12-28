/** What a store file in a project's folder says of chats that are in another
 *  place (ARCH-DIRECTORIES-040). A move leaves a stub there: a store file with
 *  one view, whose state version every earlier release refuses. A Flywheel that
 *  cannot reach the entry that a stub names starts a store of its own there,
 *  which says the same in a table. */

import { constants as sqlite, Database } from "bun:sqlite"
import { existsSync, statSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { readStoreUnowned } from "./project-state-lease.js"

/** Where the chats of a project are. */
export interface ChatsElsewhere {
  /** The project's entry, as its own computer names it. */
  readonly entry: string
  /** The name of that computer. */
  readonly computer: string
}

/** The page size and so the size of a stub: a view has no page of its own. */
const STUB_BYTES = 4_096
const STUB_VIEW = "moved"
/** A table, because its page makes the store larger than one without content
 *  (`holdsStore`), so a start that is cut right after keeps its place. */
const EARLIER_CHATS_TABLE = "earlier_chats"

const text = (value: string): string => `'${value.replaceAll("'", "''")}'`
const selectOf = ({ entry, computer }: ChatsElsewhere): string => `select ${text(entry)} as entry, ${text(computer)} as computer`

/** Makes the stub at `file`, where no file is, with the state version `epoch`. */
export function writeStubFile(file: string, epoch: number, place: ChatsElsewhere): void {
  writeFileSync(file, "", { flag: "wx", mode: 0o600 })
  const db = new Database(file)
  try {
    db.exec(`pragma page_size = ${STUB_BYTES}; pragma user_version = ${epoch}; create view ${STUB_VIEW} as ${selectOf(place)}`)
  } finally {
    db.close()
  }
}

/** Records in a store that a Flywheel starts beside a stub where the earlier chats of the project are. */
export function recordEarlierChats(db: Database, place: ChatsElsewhere): void {
  db.exec(`create table ${EARLIER_CHATS_TABLE} as ${selectOf(place)}`)
}

/** What the stub in a data folder says, or undefined where no stub is. A real
 *  store is larger, so a look at one opens nothing. */
export const stubIn = (stateDir: ProjectStateDir): ChatsElsewhere | undefined => stubAt(resolveEventStoreDbFile(stateDir))

/** `stubIn` for the store file at `file`. */
export function stubAt(file: string): ChatsElsewhere | undefined {
  if (statSync(file, { throwIfNoEntry: false })?.size !== STUB_BYTES) return undefined
  // Immutable, because a store that a cut open left without a table has the same size, and this look must not touch its log.
  const db = new Database(`${pathToFileURL(file).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI)
  try {
    return readPlace(db, STUB_VIEW)
  } catch {
    return undefined // boundary: a file of this size that is no store is for the open that follows to judge
  } finally {
    db.close()
  }
}

/** Where the earlier chats of the project are, as a store records it, or
 *  undefined for a store that began the project. */
export const readEarlierChats = (db: Database): ChatsElsewhere | undefined => readPlace(db, EARLIER_CHATS_TABLE)

/** `readEarlierChats` for the store in a data folder that this process or its account service has open. */
export function earlierChatsIn(stateDir: ProjectStateDir): ChatsElsewhere | undefined {
  const file = resolveEventStoreDbFile(stateDir)
  if (!existsSync(file)) return undefined
  const db = new Database(file, { readonly: true })
  try {
    return readEarlierChats(db)
  } finally {
    db.close()
  }
}

/** `earlierChatsIn` for a process that does not have the store open yet.
 *  Answers undefined for a store that a Flywheel on another system may have
 *  open, which it leaves as it is, and for one that cannot be read. The open
 *  that follows gives the reason in its own words. */
export async function earlierChatsUnowned(stateDir: ProjectStateDir): Promise<ChatsElsewhere | undefined> {
  try {
    return await readStoreUnowned(stateDir, async () => earlierChatsIn(stateDir))
  } catch {
    return undefined // boundary: the open that follows judges the store and records why it is refused
  }
}

function readPlace(db: Database, name: string): ChatsElsewhere | undefined {
  if (db.query("select 1 from sqlite_schema where name = ?").get(name) === null) return undefined
  return db.query<ChatsElsewhere, []>(`select entry, computer from ${name}`).get() ?? undefined
}

/** The project's data is not in the folder that was opened: another process
 *  moved it since this one looked, or it is on another computer. */
export class ProjectDataMovedError extends Error {
  override readonly name = "ProjectDataMovedError"
  constructor({ entry, computer }: ChatsElsewhere) {
    super(`The sessions of this project are in ${entry} on ${computer}. If that is this computer, open the project again. Otherwise open it there.`)
  }
}
