import type { Database } from "bun:sqlite"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { checkoutKind } from "../../../../infra/environment/flywheel-checkout.js"
import { CorruptEventRowError, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { factTypesOutlivingSession } from "../../../../infra/substrate/store/fact-retention-registry.js"
import { createSqliteEventReadSurface } from "../../../../infra/substrate/store/sqlite-event-read-surface.js"
import { factRowsChanged } from "../../../../infra/substrate/store/sqlite-event-store-core.js"
import { installedConversationDeletionFacts, workflowRunOwner } from "../../../module-contract/module-catalog.js"
import { decodeSessionMetadataFactForReplay } from "../../metadata/session-metadata-facts.js"
import { openMaintenanceDb, tableExists } from "./event-store-maintenance.js"

/* The erase of deleted chats (ARCH-SUBSTRATE-050). A session or workflow, both
 * named by the `session_id` of their rows, is erased once its own deletion
 * marker and that of the chat that owns it are stored. A chat's marker is the
 * last write of its whole deletion, so it proves that the deletion settled. */

/** How long one step beside a live project deletes rows, which with its
 *  commit is the longest wait of a write that arrives meanwhile. On an 11 GB
 *  store a whole step took 12 ms at the median and 56 ms at the 95th
 *  percentile, where SQLite also checkpoints. A row count does not bound the
 *  time: 500 rows took between 34 ms and 2.1 s on a loaded Mac. */
const ERASE_STEP_MS = 10

/** Sessions one step may name. Most deleted sessions are small, so one step
 *  erases several, and the step's checks of the named sessions stay short. */
export const ERASE_STEP_SESSIONS = 32

/** Positions one read of a session's newest rows takes. */
const ERASE_READ_ROWS = 256

/** The fact types that state a deletion of a session or a workflow. */
export function sessionDeletionFactTypes(): readonly string[] {
  return ["session.deleted", ...installedConversationDeletionFacts()]
}

/** The facts that name what a session belongs to. */
function bindingFactTypes(): readonly string[] {
  return ["session.created", "session.ownership.adopted", ...workflowRunOwner().accounting.factTypes]
}

/** What the store on `db` lets an erase take, read within one transaction or
 *  on a connection that sees no change between its reads. */
function erasableSessions(db: Database) {
  const reader = createSqliteEventReadSurface(db)
  const deletionTypes = sessionDeletionFactTypes()
  const kept = JSON.stringify(factTypesOutlivingSession())
  const runTypes = workflowRunOwner().accounting.factTypes
  const verdicts = new Map<string, boolean>()

  const newest = (aggregateId: string, types: readonly string[]): StoredFact | CorruptEventRowError | undefined =>
    reader.readTolerant({ aggregateId, types, order: "desc", limit: 1 })[0]

  const isDeleted = (id: string): boolean => newest(`session:${id}`, deletionTypes) !== undefined || newest(`workflow:${id}`, deletionTypes) !== undefined

  /** The session or workflow that `id` belongs to now: a string names it,
   *  `null` says that `id` stands alone, and undefined says that its binding
   *  does not read. A binding goes in the last delete of its session, so a
   *  deleted session without one was erased, which its owner's deletion
   *  allowed. */
  function ownerOf(id: string): string | null | undefined {
    const run = newest(`workflow:${id}`, runTypes)
    if (run) {
      try { return run instanceof CorruptEventRowError ? undefined : workflowRunOwner().accounting.ancestry(run)?.parent } catch { return undefined }
    }
    const created = newest(`session:${id}`, ["session.created"])
    if (!created) return null
    const session = bindingFact(created)
    if (session?.type !== "session.created") return undefined
    if (session.payload.kind === "chat") return null
    // Membership is immutable, so a workflow's agent follows its workflow.
    if (session.payload.kind === "workflow-agent") return session.payload.workflowMembership.workflowId
    const adopted = newest(`session:${id}`, ["session.ownership.adopted"])
    if (!adopted) return session.payload.launchedFrom?.parentSessionId ?? null
    const adoption = bindingFact(adopted)
    return adoption?.type === "session.ownership.adopted" ? adoption.payload.parentSessionId : undefined
  }

  /** Whether `id` and the chat that owns it are both deleted. Anything that
   *  does not prove it counts as living. */
  function settled(id: string): boolean {
    const known = verdicts.get(id)
    if (known !== undefined) return known
    // Also the answer for a session that damaged bindings make its own ancestor.
    verdicts.set(id, false)
    if (!isDeleted(id)) return false
    const owner = ownerOf(id)
    const verdict = owner === null || owner !== undefined && settled(owner)
    verdicts.set(id, verdict)
    return verdict
  }

  const head = db.query<{ sessionId: string; kept: number }, { $kept: string }>(
    "select session_id as sessionId, type in (select value from json_each($kept)) as kept from event order by position desc limit 1",
  ).get({ $kept: kept })

  return {
    settled,
    /** Whether `id` still holds a row that an erase takes. */
    holdsRows: (id: string): boolean => db.query<{ found: number }, { $id: string; $kept: string }>(
      "select 1 as found from event indexed by event_session_idx where session_id = $id and type not in (select value from json_each($kept)) limit 1",
    ).get({ $id: id, $kept: kept }) !== null,
    /** Whether the store's newest row is one that an erase of `id` takes. It
     *  must stay: the store's position is its newest row, and a position that
     *  moves back makes every derived index rebuild. The session is erased by
     *  a later run, once any other write follows. */
    holdsHead: (id: string): boolean => head?.sessionId === id && head.kept === 0,
  }
}

function bindingFact(fact: StoredFact | CorruptEventRowError) {
  return fact instanceof CorruptEventRowError ? undefined
    : decodeSessionMetadataFactForReplay({ type: fact.type, version: fact.version, actor: fact.actor, payload: fact.payload }, fact.timestamp)
}

/** The deleted sessions and workflows of a project whose rows can be erased
 *  now, read on a read-only connection. Its cost follows the deletion markers,
 *  never the history of living sessions. A checkout of Flywheel's own source
 *  keeps its deleted chats (PI-INTERACTION-229), and so does a project whose
 *  package file does not read, because it can be one. */
export function planDeletedSessionErase(projectRoot: string): readonly string[] {
  if (checkoutKind(projectRoot) !== "other") return []
  const db = openMaintenanceDb(resolveEventStoreDbFile(projectRoot), { readonly: true })
  if (!db) return []
  try {
    if (!tableExists(db, "event")) return []
    const erasable = erasableSessions(db)
    // Pinned, because the planner can prefer to walk every session in order.
    const deleted = db.query<{ sessionId: string }, { $types: string }>(
      "select session_id as sessionId from event indexed by event_type_idx where type in (select value from json_each($types))",
    ).all({ $types: JSON.stringify(sessionDeletionFactTypes()) })
    return [...new Set(deleted.map((row) => row.sessionId))].filter((id) => erasable.holdsRows(id) && erasable.settled(id) && !erasable.holdsHead(id))
  } finally {
    db.close()
  }
}

/** One bounded step of the erase, run by the store's writer: deletes rows of
 *  the named sessions for about `budgetMs` and at least one row, and answers
 *  how many it deleted; 0 says that the named sessions hold nothing more to
 *  erase. It checks each session itself and refuses one that is not deleted
 *  or whose owning chat lives, so no caller can erase a living session.
 *
 *  Rows go newest first, so a reader between two steps folds a shorter
 *  history and never a damaged one. The binding rows go last and together, so
 *  a later step can still prove whose session it is. Deletion markers, the
 *  families that outlive a session, and every sequence row stay. */
export function eraseDeletedSessionsStep(dbPath: string, sessionIds: readonly string[], budgetMs = ERASE_STEP_MS): number {
  const db = openMaintenanceDb(dbPath, { readonly: false })
  if (!db) return 0
  try {
    if (!tableExists(db, "event")) return 0
    return db.transaction(() => {
      const deadline = performance.now() + budgetMs
      const erasable = erasableSessions(db)
      let erased = 0
      for (const id of sessionIds) {
        if (!erasable.holdsRows(id)) continue
        if (!erasable.settled(id)) throw new Error(`Session ${id} is not deleted with its owning chat`)
        if (erasable.holdsHead(id)) continue
        erased += eraseSession(db, id, deadline)
        if (erased > 0 && performance.now() >= deadline) break
      }
      return erased
    }).immediate()
  } finally {
    db.close()
  }
}

/** Deletes the rows of one session until none is left or `deadline` passed.
 *  The deletion itself clears the session's content and in-flight cells, but
 *  a write that settled after it can leave some, so they go here too. */
function eraseSession(db: Database, id: string, deadline: number): number {
  const bindings = bindingFactTypes()
  const stays = JSON.stringify([...factTypesOutlivingSession(), ...bindings])
  // Pinned, because the planner can prefer the type index and then sort every row of the session.
  const newestRows = db.query<{ position: number }, { $id: string; $stays: string }>(`
    select position from event indexed by event_session_idx
    where session_id = $id and type not in (select value from json_each($stays))
    order by position desc limit ${ERASE_READ_ROWS}
  `)
  const deleteRow = db.query<unknown, { $position: number }>("delete from event where position = $position")
  const deleteContentRow = db.query<unknown, { $id: string }>(
    "delete from tool_content where rowid = (select rowid from tool_content where session_id = $id limit 1)",
  )
  let erased = 0
  while (deleteContentRow.run({ $id: id }).changes > 0) {
    erased += 1
    if (performance.now() >= deadline) return erased
  }
  for (;;) {
    const rows = newestRows.all({ $id: id, $stays: stays })
    if (rows.length === 0) break
    for (const { position } of rows) {
      deleteRow.run({ $position: position })
      erased += 1
      if (performance.now() >= deadline) return erased
    }
  }
  db.query<unknown, { $id: string }>("delete from in_flight where session_id = $id").run({ $id: id })
  db.query<unknown, { $id: string; $bindings: string }>(
    "delete from event indexed by event_session_idx where session_id = $id and type in (select value from json_each($bindings))",
  ).run({ $id: id, $bindings: JSON.stringify(bindings) })
  return erased + factRowsChanged(db)
}

export interface DeletedSessionEraseResult {
  readonly sessionsErased: number
  readonly rowsErased: number
}

/** Erases every deleted chat of a project that can be erased now. `eraseStep`
 *  runs one `eraseDeletedSessionsStep`; beside a live project it asks the
 *  state Worker, the store's sole writer (ARCH-SUBSTRATE-018), which serves
 *  other work between two steps. An aborted run stops before its next step,
 *  and a later run plans what is left from the store. */
export async function eraseDeletedSessions(
  projectRoot: string,
  eraseStep: (sessionIds: readonly string[]) => number | Promise<number>,
  signal?: AbortSignal,
): Promise<DeletedSessionEraseResult> {
  signal?.throwIfAborted()
  const planned = planDeletedSessionErase(projectRoot)
  let rowsErased = 0
  for (let offset = 0; offset < planned.length; offset += ERASE_STEP_SESSIONS) {
    const sessionIds = planned.slice(offset, offset + ERASE_STEP_SESSIONS)
    for (;;) {
      signal?.throwIfAborted()
      const erased = await eraseStep(sessionIds)
      if (erased === 0) break
      rowsErased += erased
    }
  }
  return { sessionsErased: planned.length, rowsErased }
}
