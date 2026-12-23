import { Database } from "bun:sqlite"

import { isRecord } from "../../infra/guards/record.js"
import type { FactFolder } from "../../infra/substrate/facts/event-registry.js"
import { WORKFLOW_RUN_FACT_FOLDERS } from "../../workflows/run/run-facts.js"
import { installedFactFolders } from "../module-contract/module-catalog.js"
import { SESSION_FACT_FOLDERS } from "../session/metadata/session-metadata-facts.js"
import { recordMigration } from "./migrations/engine.js"

const RELOCATION_ID = "cloned-project-folders"

/** Rewrites every recorded folder where work runs through `moved`, in the
 *  store of a project that was copied from another computer. Only the fields
 *  that a fact family names as such a folder change (`FactFolder`): message
 *  text, tool input and tool output keep the paths that they showed. `moved`
 *  answers nothing for a folder that was not copied, and that work then keeps
 *  its refusal. The whole change is one transaction with the one fact that
 *  states it. Answers how many facts changed. */
export function relocateFactFolders(dbFile: string, moved: (folder: string) => string | undefined): number {
  const paths = Map.groupBy([...SESSION_FACT_FOLDERS, ...WORKFLOW_RUN_FACT_FOLDERS, ...installedFactFolders()], ({ type }) => type)
  const db = new Database(dbFile)
  try {
    db.exec("pragma busy_timeout = 5000")
    db.exec("begin immediate")
    try {
      const changed = relocateRows(db, paths, moved)
      db.exec("commit")
      return changed
    } catch (cause) {
      db.exec("rollback")
      throw cause
    }
  } finally {
    db.close()
  }
}

function relocateRows(db: Database, paths: ReadonlyMap<string, readonly FactFolder[]>, moved: (folder: string) => string | undefined): number {
  const select = db.query<{ position: number; payload: string }, { $type: string }>("select position, payload from event where type = $type and json_valid(payload)")
  const update = db.query<unknown, { $position: number; $payload: string }>("update event set payload = $payload where position = $position")
  const changedTypes = new Set<string>()
  let changed = 0
  for (const [type, fields] of paths) {
    for (const { position, payload } of select.all({ $type: type })) {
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
