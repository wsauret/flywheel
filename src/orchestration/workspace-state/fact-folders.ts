import { Database } from "bun:sqlite"
import { join } from "node:path"

import { isRecord } from "../../infra/guards/record.js"
import { projectStateDir, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import type { FactFolder } from "../../infra/substrate/facts/event-registry.js"
import { WORKFLOW_RUN_FACT_FOLDERS } from "../../workflows/run/run-facts.js"
import { installedFactFolders } from "../module-contract/module-catalog.js"
import { SESSION_FACT_FOLDERS } from "../session/metadata/session-metadata-facts.js"
import { recordMigration } from "./migrations/engine.js"

/** The pass that brings recorded folders to another place. Its name is in stored facts. */
const RELOCATION_ID = "cloned-project-folders"

/** Rewrites every recorded folder where work runs through `moved`, in the
 *  store of a project that was copied from another computer. Only the fields
 *  that a fact family names as such a folder change (`FactFolder`): message
 *  text, tool input and tool output keep the paths that they showed. `moved`
 *  answers nothing for a folder that was not copied, and that work then keeps
 *  its refusal. The folders that the store names move too, so the other computer
 *  finds the recorded ones also when the project was renamed before its first
 *  open there. A project that was renamed here, and that nothing opened since,
 *  names a root that `moved` does not know. Its facts stay, and the first open
 *  there brings them all from the folders that the store names. The whole change
 *  is one transaction with the one fact that states it. Answers how many facts
 *  changed. */
export function relocateFactFolders(dbFile: string, moved: (folder: string) => string | undefined): number {
  return inStore(dbFile, (db) => inTransaction(db, () => {
    const named = namedFolders(db)
    if (named !== undefined) {
      const root = moved(named.root)
      if (root === undefined) return 0
      nameFolders(db, { root, data: moved(named.data) ?? named.data })
    }
    return relocateRows(db, moved)
  }))
}

/** The two folders of a project that its recorded folders are in. */
export interface NamedFolders {
  readonly root: string
  /** The project's data folder, where agents work in scratch folders. */
  readonly data: string
}

/** Brings the recorded folders where work runs to the places that the project's
 *  folder and its data folder have now, by the rules of `relocateFactFolders`.
 *  The store itself says which folders its facts name, and both change in one
 *  transaction. So a start that is cut moves them once, and a project whose
 *  folder moved several times while nothing opened it moves them from the right
 *  place. An open at an unchanged place costs one read. `started` is told before
 *  the work begins. The caller holds the exclusive state generation. Answers how
 *  many facts changed. */
export function followProjectFolders(dbFile: string, now: { readonly projectRoot: string; readonly stateDir: ProjectStateDir }, formerRoot: string | undefined, started: () => void): number {
  return inStore(dbFile, (db) => {
    const to: NamedFolders = { root: now.projectRoot, data: now.stateDir }
    return areNamed(db, to) ? 0 : inTransaction(db, () => moveFolders(db, to, formerRoot, started))
  })
}

/** Does the work of `followProjectFolders` in the caller's transaction. */
export function moveFolders(db: Database, to: NamedFolders, formerRoot: string | undefined, started: () => void = () => {}): number {
  if (areNamed(db, to)) return 0
  const from = namedFolders(db) ?? foldersWithoutRecord(formerRoot ?? to.root)
  const moves = (from.root !== to.root || from.data !== to.data) && hasTable(db, "event")
  if (moves) started()
  const changed = moves ? relocateRows(db, folderMove(from, to)) : 0
  nameFolders(db, to)
  return changed
}

function areNamed(db: Database, { root, data }: NamedFolders): boolean {
  const stated = namedFolders(db)
  return stated?.root === root && stated.data === data
}

/** The folders that the facts of a store name which records none: no build that
 *  records them opened it yet, such as v0.1.7. */
export const foldersWithoutRecord = (root: string): NamedFolders => ({ root, data: projectStateDir(root) })

/** Answers the place below `to` of a folder below `from`, and nothing for any
 *  other folder. The store can come from a system with other separators. */
export function folderMove(from: NamedFolders, to: NamedFolders): (folder: string) => string | undefined {
  // The data folder can be in the project's folder, so it is asked first.
  return (folder) => below(from.data, folder, to.data) ?? below(from.root, folder, to.root)
}

function below(from: string, folder: string, to: string): string | undefined {
  const names = namesBelow(from, folder)
  return names && join(to, ...names)
}

/** The names on the way from `from` to `folder`, or undefined for a folder that is not below it. */
function namesBelow(from: string, folder: string): readonly string[] | undefined {
  if (folder === from) return []
  if (!folder.startsWith(from) || !/^[\\/]/.test(folder.slice(from.length))) return undefined
  return folder.slice(from.length + 1).split(from.includes("\\") ? /[\\/]/ : "/")
}

function hasTable(db: Database, name: string): boolean {
  return db.query("select 1 from sqlite_schema where type = 'table' and name = ?").get(name) !== null
}

/** The folders that the recorded folders of this store are in, or undefined for a store that records none. */
export function namedFolders(db: Database): NamedFolders | undefined {
  return hasTable(db, "project_root") ? db.query<NamedFolders, []>("select root, data from project_root").get() ?? undefined : undefined
}

function nameFolders(db: Database, { root, data }: NamedFolders): void {
  db.exec("create table if not exists project_root (root text not null, data text not null)")
  db.exec("delete from project_root")
  db.query("insert into project_root (root, data) values (?, ?)").run(root, data)
}

function inStore<T>(dbFile: string, use: (db: Database) => T): T {
  const db = new Database(dbFile)
  try {
    db.exec("pragma busy_timeout = 5000")
    return use(db)
  } finally {
    db.close()
  }
}

function inTransaction<T>(db: Database, work: () => T): T {
  db.exec("begin immediate")
  try {
    const result = work()
    db.exec("commit")
    return result
  } catch (cause) {
    db.exec("rollback")
    throw cause
  }
}

/** Rewrites the recorded folders of the facts stored after `afterPosition` through `moved`, in the caller's
 *  transaction. Answers how many facts changed. */
export function relocateRows(db: Database, moved: (folder: string) => string | undefined, afterPosition = 0): number {
  const paths: ReadonlyMap<string, readonly FactFolder[]> = Map.groupBy([...SESSION_FACT_FOLDERS, ...WORKFLOW_RUN_FACT_FOLDERS, ...installedFactFolders()], ({ type }) => type)
  const select = db.query<{ position: number; payload: string }, { $type: string; $after: number }>("select position, payload from event where type = $type and position > $after and json_valid(payload)")
  const update = db.query<unknown, { $position: number; $payload: string }>("update event set payload = $payload where position = $position")
  const changedTypes = new Set<string>()
  let changed = 0
  for (const [type, fields] of paths) {
    for (const { position, payload } of select.all({ $type: type, $after: afterPosition })) {
      const value: unknown = JSON.parse(payload)
      let relocated = false
      for (const { path } of fields) relocated = relocateField(value, path, moved) || relocated
      if (!relocated) continue
      update.run({ $position: position, $payload: JSON.stringify(value) })
      changedTypes.add(type)
      changed += 1
    }
  }
  if (changed > 0) recordMigration(db, { migrationId: RELOCATION_ID, factTypes: [...changedTypes].sort(), repaired: changed })
  return changed
}

/** Changes the field at `path` in place, and answers whether it changed. */
function relocateField(value: unknown, [key, ...rest]: readonly string[], moved: (folder: string) => string | undefined): boolean {
  if (key === "*") {
    let changed = false
    for (const item of Array.isArray(value) ? value : []) changed = relocateField(item, rest, moved) || changed
    return changed
  }
  if (key === undefined || !isRecord(value)) return false
  const field = value[key]
  if (rest.length > 0) return relocateField(field, rest, moved)
  const target = typeof field === "string" ? moved(field) : undefined
  if (target === undefined) return false
  value[key] = target
  return true
}
