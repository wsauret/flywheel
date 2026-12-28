/** Deletes each chat that holds a record in a retired version, with its
 *  subagents and workflows, when its project opens (ARCH-SUBSTRATE-052).
 *
 *  Selection runs before every reader and needs none of them: it reads only
 *  row ids, types, versions, and the parent ids of the ownership rows. It
 *  appends the marks of an ordinary deletion, so the idle erase then takes
 *  the rows as it takes those of any deleted chat. The pass is permanent, and
 *  `RETIRED_FACT_VERSIONS` alone decides what it selects. */

import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { isRecord } from "../../../infra/guards/record.js"
import { admitPrivateDatabaseFiles } from "../../../infra/platform/files/private-path.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { deletionReturns } from "../../session/control/messaging/session-input-delivery.js"
import { decodeQueuedUserInputCell, QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../session/conversation/queued-user-inputs.js"
import type { EventStoreAppend, InFlightRecord } from "../../../infra/substrate/store/event-store-types.js"
import { retiredFactVersions } from "../../../infra/substrate/store/fact-retention-registry.js"
import { createSqliteEventInserter } from "../../../infra/substrate/store/sqlite-event-store-core.js"
import { workflowRunOwner } from "../../module-contract/module-catalog.js"
import { buildSessionDeletionAppends } from "../../session/metadata/catalog/session-metadata-store.js"
import { foldOwnership, ownershipFactTypes, type StoredOwnership } from "../../session/metadata/catalog/stored-ownership.js"
import { storedDeletionFacts } from "../../session/metadata/session-metadata-projection.js"
import { deleteSessionArtifacts, deleteWorkflowArtifacts } from "../../session/persistence/storage/session-artifacts.js"
import { checkedThrough, headPosition, recordChecked, tableExists } from "./engine.js"

const BUSY_TIMEOUT_MS = 5000
const log = Log.create({ service: "workspace.migration" })

/** The pass's watermark and settlement name. It follows the list, so a store
 *  that an earlier list examined is examined again from its start when a
 *  version joins the list. */
export const RETIRED_FORMAT_PASS_ID = `retired-format-chats-${createHash("sha256").update(JSON.stringify(retiredFactVersions())).digest("hex").slice(0, 12)}`

interface DoomedMember {
  readonly id: string
  readonly kind: string
}

/** One chat to delete, or what is left of one that is already gone. */
interface DoomedTree {
  readonly rootId: string
  /** Every session and workflow of the tree without a deletion mark, leaves
   *  first and the root last, because a chat's own mark proves that its whole
   *  deletion settled. */
  readonly members: readonly DoomedMember[]
  /** The listed versions that selected the tree, as `type@version`. */
  readonly versions: readonly string[]
}

/** A listed row names a candidate, never an owner. Walk up to its root,
 *  then down only the selected trees. A missing binding is not proof of
 *  absence if the owner still holds work. */
function planRetiredFormatDeletion(db: Database, afterPosition: number): readonly DoomedTree[] {
  const versionsById = listedVersions(db, afterPosition)
  if (versionsById.size === 0) return []
  const binding = db.query<{ owner: string | null; kind: string | null }, [string]>(
    "select owner, kind from retirement_ownership_v1 where id = ?",
  )
  // Deleting an orphan can itself append an unlink under the absent parent.
  const exists = db.query("select 1 from event indexed by event_session_idx where session_id = ? and type <> 'session.child.unlinked' limit 1")
  const marked = deletionLookup(db)
  function rootOf(id: string): string | undefined {
    const seen = new Set<string>()
    for (let current = id; !seen.has(current);) {
      const row = binding.get(current)
      if (!row) return seen.size > 0 && (marked(current) || !exists.get(current)) ? current : undefined
      if (row.kind === null) return undefined
      if (row.owner === null) return current
      seen.add(current)
      current = row.owner
    }
    return undefined
  }

  const selected = new Map<string, Set<string>>()
  for (const [id, versions] of versionsById) {
    const root = rootOf(id)
    if (!root || (marked(id) && marked(root))) continue
    const held = selected.get(root) ?? new Set<string>()
    for (const version of versions) held.add(version)
    selected.set(root, held)
  }
  const children = db.query<DoomedMember, [string]>("select id, kind from retirement_ownership_v1 where owner = ?")
  const trees: DoomedTree[] = []
  for (const [rootId, versions] of selected) {
    const root = binding.get(rootId)
    const queue: DoomedMember[] = [{ id: rootId, kind: root?.kind ?? "absent" }]
    const members: DoomedMember[] = []
    for (const member of queue) {
      if (!marked(member.id)) members.push(member)
      for (const child of children.all(member.id)) queue.push(child)
    }
    if (members.length) trees.push({ rootId, members: members.toReversed(), versions: [...versions].sort() })
  }
  return trees
}

function deletionLookup(db: Database) {
  const types = JSON.stringify(storedDeletionFacts().types)
  // The aggregate index exists even on a populated store without the session-type index.
  const marker = db.query(`select 1 from event indexed by event_aggregate_type_position_idx
    where aggregate_id in ('session:' || ?1, 'workflow:' || ?1) and session_id = ?1
      and type in (select value from json_each(?2)) limit 1`)
  return (id: string) => marker.get(id, types) !== null
}

/** The listed versions that each session holds above `afterPosition`. A row
 *  that is not JSON is damage, which never selects a chat. */
function listedVersions(db: Database, afterPosition: number): ReadonlyMap<string, readonly string[]> {
  const held = new Map<string, string[]>()
  for (const [type, versions] of retiredFactVersions()) {
    const rows = db.query<{ id: string; version: number }, { $type: string; $versions: string; $after: number }>(`
      select distinct session_id as id, version from event indexed by event_type_idx
      where type = $type and position > $after
        and version in (select value from json_each($versions)) and case when json_valid(payload) then json_type(payload) = 'object' else 0 end
    `).all({ $type: type, $versions: JSON.stringify(versions), $after: afterPosition })
    for (const { id, version } of rows) held.set(id, [...held.get(id) ?? [], `${type}@${version}`])
  }
  return held
}

/** The type index finds new bindings but cannot seek children by parent.
 *  This rebuildable reverse lookup advances with the pass watermark, never
 *  on append. Rewrites below that watermark invalidate just the changed ids.
 *  A null kind distinguishes an unreadable binding from an absent one. */
function advanceOwnership(db: Database, checked: number): void {
  const types = ownershipFactTypes()
  const rebuild = !checked || !tableExists(db, "retirement_ownership_v1")
  if (rebuild) {
    const families = types.map((type) => `'${type.replaceAll("'", "''")}'`).join(",")
    db.exec(`
      create table if not exists retirement_ownership_v1 (id text primary key, kind text, owner text) without rowid;
      create index if not exists retirement_children on retirement_ownership_v1(owner);
      create table if not exists retirement_changed (id text primary key) without rowid;
      create trigger if not exists retirement_updated after update on event
      when old.type in (${families}) or new.type in (${families}) begin
        insert or ignore into retirement_changed values (old.session_id), (new.session_id);
      end;
      create trigger if not exists retirement_removed after delete on event when old.type in (${families}) begin
        insert or ignore into retirement_changed values (old.session_id);
      end;
      delete from retirement_ownership_v1;
    `)
  }
  if (!rebuild) {
    const append = db.query(`insert or ignore into retirement_changed
      select session_id from event indexed by event_type_idx where type = ? and position > ?`)
    for (const type of types) append.run(type, checked)
    if (!db.query("select 1 from retirement_changed limit 1").get()) return
    db.exec("delete from retirement_ownership_v1 where id in (select id from retirement_changed)")
  }
  // Fold creations before adoptions and converted run registrations. Only
  // the latest binding of each type can affect the current owner.
  const rows = db.query<{ id: string; aggregateId: string; payload: string }, [string]>(rebuild
    ? "select session_id as id, aggregate_id as aggregateId, payload from event indexed by event_type_idx where type = ? order by position"
    : `select session_id as id, aggregate_id as aggregateId, payload from event where position in (
        select (select position from event indexed by event_aggregate_type_position_idx
          where aggregate_id in ('session:' || changed.id, 'workflow:' || changed.id)
            and session_id = changed.id and type = ? order by position desc limit 1)
        from retirement_changed as changed
      )`)
  const updates = new Map<string, StoredOwnership | undefined>()
  for (const type of types) {
    for (const row of rows.iterate(type)) {
      const payload = parsePayload(row.payload)
      updates.set(row.id, payload && foldOwnership(updates.get(row.id), { type, aggregateId: row.aggregateId, payload }))
    }
  }
  const put = db.query("insert into retirement_ownership_v1 values (?, ?, ?)")
  for (const [id, binding] of updates) put.run(id, binding?.kind ?? null, binding?.owner ?? null)
  db.exec("delete from retirement_changed")
}

function parsePayload(text: string): { readonly [key: string]: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Runs the pass over what was stored since it last ran. The caller owns the
 *  store alone, so no session of a doomed chat runs. Each tree commits whole,
 *  so an exit between two leaves the rest for the next open. A tree whose
 *  files cannot be removed keeps its rows and stops no other tree and no
 *  open; the watermark then stays, so a later run tries that tree again.
 *  Returns false if the workspace must leave this pass unsettled. */
export function deleteRetiredFormatChats(dbFile: string, stateDir: ProjectStateDir): boolean {
  if (!fs.existsSync(dbFile)) return true
  admitPrivateDatabaseFiles(dbFile)
  const db = new Database(dbFile)
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    if (!tableExists(db, "event")) return true
    const checked = checkedThrough(db, RETIRED_FORMAT_PASS_ID)
    if (headPosition(db) <= checked) return true
    const started = performance.now()
    db.transaction(() => advanceOwnership(db, checked)).immediate()
    const deleted: DoomedTree[] = []
    let refused = 0
    for (const tree of planRetiredFormatDeletion(db, checked)) {
      try {
        // The files go first, as an ordinary deletion removes them: no reader names them once the marks land.
        for (const { id, kind } of tree.members) {
          if (kind === "workflow-run") deleteWorkflowArtifacts(id, stateDir)
          else if (kind !== "absent") deleteSessionArtifacts(id, stateDir)
        }
      } catch (error) {
        refused += 1
        log.warn("chat in a retired format kept; its files could not be removed", { sessionId: tree.rootId, error: errorMessage(error) })
        continue
      }
      markDeleted(db, tree)
      deleted.push(tree)
    }
    if (refused === 0) db.transaction(() => { recordChecked(db, RETIRED_FORMAT_PASS_ID) }).immediate()
    if (deleted.length === 0) return refused === 0
    const kinds = deleted.flatMap(({ members }) => members.map(({ kind }) => kind)).filter((kind) => kind !== "absent")
    const chats = kinds.filter((kind) => kind === "chat").length
    const workflows = kinds.filter((kind) => kind === "workflow-run" || kind === "workflow").length
    log.info("chats in a retired format deleted", {
      trees: deleted.length, chats, workflows, agents: kinds.length - chats - workflows, refused,
      versions: [...new Set(deleted.flatMap(({ versions }) => versions))].sort(),
      durationMs: Math.round(performance.now() - started),
    })
    return refused === 0
  } finally {
    db.close()
  }
}

function markDeleted(db: Database, { members }: DoomedTree): void {
  const now = Date.now()
  const marks: EventStoreAppend[] = members.flatMap(({ id, kind }) => kind === "workflow-run"
    ? workflowRunOwner().deletion(id, now)
    : buildSessionDeletionAppends(id, kind, now))
  const inserter = createSqliteEventInserter(db)
  const marked = deletionLookup(db)
  const ending = new Set(members.map(({ id }) => id))
  db.transaction(() => {
    const held = db.query<{ id: string; key: string; kind: string; raw: string }, [string, string]>(`
      select session_id as id, key, kind, payload as raw from in_flight
      where session_id in (select value from json_each(?)) and kind = ?
      order by rowid
    `).all(JSON.stringify([...ending]), QUEUED_USER_INPUT_IN_FLIGHT_KIND)
    for (const [id, rows] of Map.groupBy(held, (row) => row.id)) {
      const inputs: InFlightRecord[] = rows.map((row) => ({ ...row, payload: parsePayload(row.raw) ?? {} }))
      const cells = inputs.map((row) => decodeQueuedUserInputCell(row, id)).filter((cell) => cell !== null)
      for (const { senderSessionId, hold } of deletionReturns(id, cells)) {
        if (!ending.has(senderSessionId) && !marked(senderSessionId)) inserter.writeInFlight(senderSessionId, hold)
      }
    }
    inserter.insertEventRows(marks.map((mark) => ({ ...mark, id: crypto.randomUUID() })))
  }).immediate()
}
