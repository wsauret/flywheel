/** Joins the chats of a second store of a project into the store of its entry
 *  (ARCH-DIRECTORIES-041). */

import { Database } from "bun:sqlite"
import { constants, copyFileSync, existsSync, linkSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, sep } from "node:path"

import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import { resolveEventStoreDbFile, SESSION_ARTIFACT_ROOTS, SESSIONS_DIR } from "../../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { applySqliteDurabilityPragmas } from "../../../infra/platform/files/sqlite-durability.js"
import { createSqliteEventStore } from "../../../infra/substrate/store/sqlite-event-store.js"
import { installedStoreJoins } from "../../module-contract/module-catalog.js"
import type { JoiningCell, ModuleStoreJoin } from "../../module-contract/module-store-join.js"
import { folderMove, foldersWithoutRecord, moveFolders, namedFolders, relocateRows } from "../../workspace-state/fact-folders.js"
import { DATABASE_MEMBERS, EVENT_STORE_MEMBER } from "../../workspace-state/store-files.js"
import { COMPRESSED_CONTENT_STATE_EPOCH } from "../../workspace-state/workspace-state-generation.js"
import { OPEN_MARKER } from "../runtime/project-serving-lane.js"
import { bringFolder, entriesOf, flush, holdsTracked, place, removeEmpty } from "./data-files.js"
import type { PlaceStep } from "./project-data-work.js"

const log = Log.create({ service: "project-place" })

/** The aggregates that are the history of one chat, agent, or workflow. Every
 *  other one belongs to the project, which has it in both stores. */
const IS_HISTORY = "(aggregate_id glob 'session:*' or aggregate_id glob 'conversation:*' or aggregate_id glob 'workflow:*')"

/** Brings the chats of the store in `from` into the store in `into`, with their
 *  files. The caller owns both stores alone, folded the first one, and puts the
 *  stub over it once this returned: until then a cut join runs again, and finds
 *  in `into` what it brought. A store that has more of a history that both hold
 *  stays beside the stub under a name of its own. `addressName` is the lasting
 *  name of the project that gets the chats. `tracked` are the files of `from`
 *  that Git tracks, as POSIX paths below it, and they stay. `restFollows`: the
 *  caller brings every other file of `from` too, so each recorded folder goes
 *  with its files. */
export function joinProjectData({ projectRoot, addressName, from, into, tracked, restFollows, step }: { readonly projectRoot: string; readonly addressName: string; readonly from: ProjectStateDir; readonly into: ProjectStateDir; readonly tracked: ReadonlySet<string>; readonly restFollows: boolean; readonly step: PlaceStep }): void {
  const started = performance.now()
  const store = resolveEventStoreDbFile(from)
  const target = resolveEventStoreDbFile(into)
  const remove = (path: string): void => { if (!tracked.has(path)) rmSync(join(from, path), { force: true }) }
  // The store of the entry gets every table that a history can bring rows for.
  createSqliteEventStore(target).close()
  step("histories")
  const { cells, ...joined } = joinHistories(store, target, { projectRoot, addressName, from, into, restFollows })
  flush(target)
  step("files")
  for (const root of SESSION_ARTIFACT_ROOTS) {
    for (const entry of entriesOf(join(from, root))) {
      const path = `${root}/${entry.name}`
      // Its owner is proven gone, but its record can name a pid that another process has here.
      if (root === SESSIONS_DIR && entry.isDirectory()) remove(`${path}/owner.pid`)
      bringFolder(join(from, path), join(into, path), { stays: holdsTracked(path, tracked) })
    }
    removeEmpty(join(from, root))
  }
  step("module files")
  for (const [module, own] of cells) module.bring({ from, into, cells: own, tracked })
  const marker = join(from, OPEN_MARKER)
  // The claim of the next open reads the marker, and then continues what the other Flywheel left.
  if (existsSync(marker) && !existsSync(join(into, OPEN_MARKER))) copyFileSync(marker, join(into, OPEN_MARKER))
  remove(OPEN_MARKER)
  if (joined.kept > 0) {
    step("keep")
    const kept = join(from, keptStoreName(statSync(store).mtime))
    if (!existsSync(kept)) keep(store, kept)
  }
  // What rebuilds from the store has no reader here any more.
  for (const name of DATABASE_MEMBERS) if (!name.startsWith(EVENT_STORE_MEMBER)) remove(name)
  log.info("the chats of a second store joined the project", { projectRoot, ...joined, durationMs: durationMs(started) })
}

/** The name of a store that stays beside the stub, because it has more of a history than the store that it joined. */
const keptStoreName = (writtenAt: Date): string => `flywheel-kept-${writtenAt.toISOString().replace(/[-:]|\.\d+/g, "")}.sqlite`

function keep(store: string, kept: string): void {
  try {
    linkSync(store, kept)
  } catch {
    // boundary: a file system without hard links
    copyFileSync(store, `${kept}.part`)
    place(`${kept}.part`, kept)
  }
  flush(kept)
  flush(dirname(kept))
}

interface JoinedHistories {
  readonly histories: number
  readonly chats: number
  /** The histories that both stores hold and of which the second one has more. */
  readonly kept: number
  /** The cells of the second store that a module adopts. */
  readonly cells: ReadonlyMap<ModuleStoreJoin, readonly JoiningCell[]>
}

/** Copies each history that only `store` has into `target`, whole and as it is
 *  stored, in one transaction. Only the recorded folders change: they name the
 *  project's folders on the system that wrote them, and the cells that a module
 *  adopts, which name the project. The facts of `target` follow the project to
 *  its folders first, and it names those, so the next open moves nothing twice.
 *  A store without any fact also gets what belongs to the project. Answers how many histories and chats joined, and of
 *  how many that both hold `store` has more. */
function joinHistories(store: string, target: string, { projectRoot, addressName, from, into, restFollows }: { readonly projectRoot: string; readonly addressName: string; readonly from: ProjectStateDir; readonly into: ProjectStateDir; readonly restFollows: boolean }): JoinedHistories {
  const db = new Database(target)
  try {
    applySqliteDurabilityPragmas(db, 5_000)
    // The stub replaces the second store next. A reader can keep the checkpoint below from the main file, so the commit itself reaches the disk.
    db.exec("pragma synchronous = full")
    db.query("attach database ? as other").run(store)
    const count = (sql: string): number => db.query<{ n: number }, []>(sql).get()?.n ?? 0
    const otherHas = (table: string): boolean => count(`select count(*) as n from other.sqlite_schema where type = 'table' and name = '${table}'`) > 0
    // A Flywheel that ended right after it made the store left what it states and no table of the chats.
    if (!otherHas("event") || !otherHas("event_sequence")) return { histories: 0, chats: 0, kept: 0, cells: new Map(installedStoreJoins().map((module) => [module, []])) }
    const epochOf = (schema: "main" | "other"): number => db.query<{ user_version: number }, []>(`pragma ${schema}.user_version`).get()?.user_version ?? 0
    // A build that does not read compressed content must refuse the store before such a row is in it (ARCH-SUBSTRATE-063).
    if (epochOf("other") >= COMPRESSED_CONTENT_STATE_EPOCH && epochOf("main") < COMPRESSED_CONTENT_STATE_EPOCH) db.exec(`pragma main.user_version = ${COMPRESSED_CONTENT_STATE_EPOCH}`)
    const other = new Database(store, { readonly: true })
    let named: ReturnType<typeof namedFolders>
    try {
      named = namedFolders(other)
    } finally {
      other.close()
    }
    db.exec("begin immediate")
    try {
      const kept = count(`
        select count(distinct aggregate_id) as n from other.event theirs
        where ${IS_HISTORY} and aggregate_id in (select aggregate_id from main.event_sequence)
          and not exists (select 1 from main.event ours where ours.id = theirs.id)`)
      moveFolders(db, { root: projectRoot, data: into }, isAbsolute(addressName) ? addressName : undefined)
      const through = count("select coalesce(max(position), 0) as n from main.event")
      const joins = through === 0 ? "true" : IS_HISTORY
      db.exec(`
        create temp table joining as select aggregate_id, seq from other.event_sequence
          where ${joins} and aggregate_id not in (select aggregate_id from main.event_sequence);
        create temp table joining_session as select distinct session_id from other.event where aggregate_id in (select aggregate_id from joining);
        insert into main.event_sequence (aggregate_id, seq) select aggregate_id, seq from joining;
        insert into main.event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, run_id, payload)
          select id, aggregate_id, seq, type, version, timestamp, actor, session_id, run_id, payload from other.event
          where aggregate_id in (select aggregate_id from joining) order by position;
      `)
      if (otherHas("tool_content")) db.exec(`
        insert or ignore into main.tool_content (session_id, sha256, content, bytes, session_content_node)
          select session_id, sha256, content, bytes, session_content_node from other.tool_content where session_id in (select session_id from joining_session)`)
      if (otherHas("in_flight")) db.exec(`
        insert or ignore into main.in_flight (session_id, kind, key, payload)
          select session_id, kind, key, payload from other.in_flight where session_id in (select session_id from joining_session) order by rowid`)
      if (otherHas("shared_content_use")) db.exec(`
        insert into main.shared_content (sha256, content)
          select sha256, content from other.shared_content where id in (select content_id from other.shared_content_use where session_id in (select session_id from joining_session))
          on conflict (sha256) do nothing;
        insert or ignore into main.shared_content_use (session_id, content_id)
          select used.session_id, ours.id from other.shared_content_use used
            join other.shared_content theirs on theirs.id = used.content_id join main.shared_content ours on ours.sha256 = theirs.sha256
          where used.session_id in (select session_id from joining_session)`)
      const cells = otherHas("in_flight") ? adoptCells(db, addressName) : new Map(installedStoreJoins().map((module) => [module, []]))
      const histories = count("select count(*) as n from joining")
      const chats = count("select count(*) as n from joining where aggregate_id glob 'session:*'")
      if (histories > 0) {
        const recorded = named ?? foldersWithoutRecord(projectRoot)
        const brought = folderMove(recorded, { root: projectRoot, data: into })
        const here = folderMove(recorded, { root: projectRoot, data: from })
        relocateRows(db, restFollows ? brought : (folder) => staysIn(from, here(folder)) ? here(folder) : brought(folder), through)
      }
      db.exec("drop table joining; drop table joining_session; commit")
      db.exec("pragma wal_checkpoint(truncate)")
      return { histories, chats, kept, cells }
    } catch (cause) {
      db.exec("rollback")
      throw cause
    }
  } finally {
    db.close()
  }
}

/** Whether `folder` is one of the data folder `from` that a join does not bring. */
function staysIn(from: ProjectStateDir, folder: string | undefined): boolean {
  if (folder === undefined) return false
  const [name = ""] = relative(from, folder).split(sep)
  return !["", "..", ...SESSION_ARTIFACT_ROOTS].includes(name)
}

/** Writes the cells that joined as the project's own, for each module that
 *  names the project in them, and answers every such cell of the second store. */
function adoptCells(db: Database, addressName: string): JoinedHistories["cells"] {
  const update = db.query<unknown, [string, string, string, string]>("update main.in_flight set payload = ? where session_id = ? and kind = ? and key = ?")
  return new Map(installedStoreJoins().map((module) => [module, module.kinds.flatMap((kind) => db.query<{ sessionId: string; key: string; was: string; is: string | null; joins: number }, [string]>(`
    select theirs.session_id as sessionId, theirs.key, theirs.payload as was, ours.payload as "is", theirs.session_id in (select session_id from joining_session) as joins
      from other.in_flight theirs left join main.in_flight ours on ours.session_id = theirs.session_id and ours.kind = theirs.kind and ours.key = theirs.key
      where theirs.kind = ?`).all(kind).map(({ sessionId, key, was, is, joins }): JoiningCell => {
    const cell: JoiningCell = { sessionId, kind, was: JSON.parse(was) }
    const own = module.adopt(cell, addressName)
    const adopted = JSON.stringify(own)
    if (joins === 1) update.run(adopted, sessionId, kind, key)
    return joins === 1 || is === adopted ? { ...cell, is: own } : cell
  }))]))
}

/** How many chats of the store in `from` the store in `into` does not have, or
 *  undefined when the copy that it reads is not whole. A process on another
 *  system can have the store open, so only its bytes are read: no connection to
 *  it is opened, because even a reader changes its shared memory (ARCH-RUNTIME-094). */
export function countWaitingChats(from: ProjectStateDir, into: ProjectStateDir): number | undefined {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-waiting-chats-"))
  try {
    const copy = join(directory, EVENT_STORE_MEMBER)
    for (const suffix of ["", "-wal"]) {
      const file = `${resolveEventStoreDbFile(from)}${suffix}`
      if (existsSync(file)) copyFileSync(file, `${copy}${suffix}`, constants.COPYFILE_FICLONE)
    }
    const db = new Database(copy)
    try {
      db.query("attach database ? as entry").run(resolveEventStoreDbFile(into))
      return db.query<{ n: number }, []>(`
        select count(*) as n from main.event created where type = 'session.created' and json_extract(payload, '$.kind') = 'chat'
          and aggregate_id not in (select aggregate_id from entry.event_sequence)
          and not exists (select 1 from main.event where aggregate_id = created.aggregate_id and type = 'session.deleted')`).get()?.n
    } finally {
      db.close()
    }
  } catch {
    return undefined
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
