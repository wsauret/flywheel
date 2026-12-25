import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { isRecord } from "../../../../infra/guards/record.js"
import { ToolContentReferenceSchema } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { markNamedIn, markReachable, type NamedContentNodes } from "../../../../infra/substrate/content-lifetime/content-names.js"
import { CONTENT_HOLD_IN_FLIGHT_KIND } from "../../../../infra/substrate/content-lifetime/content-holds.js"

/* The whole-store scan for content that nothing names (ARCH-SUBSTRATE-056).
 * Every function here needs a caller that owns the store alone: a stager beside
 * it could name a node after the scan passed. So it needs no hold, and it also
 * finds content that lost its facts or that predates holds. */

/** Leaf nodes that one transaction deletes. It bounds the size of the WAL. */
const LEAVES_PER_COMMIT = 1_000

export interface CollectedContent {
  readonly rows: number
  readonly bytes: number
}

/** What a run deleted. Each transaction adds its counts after it commits. */
interface CollectedTotal {
  rows: number
  bytes: number
}

function add(total: CollectedTotal, committed: CollectedContent): void {
  total.rows += committed.rows
  total.bytes += committed.bytes
}

/** Deletes the tool text that no fact references and the content nodes that
 *  nothing names. A run that deleted something writes one record, also when it
 *  failed after some of its transactions committed. */
export function deleteUnnamedContent(db: Database): CollectedContent {
  const started = performance.now()
  const text: CollectedTotal = { rows: 0, bytes: 0 }
  const nodes: CollectedTotal = { rows: 0, bytes: 0 }
  let complete = false
  try {
    deleteUnreferencedToolText(db, text)
    deleteUnnamedNodes(db, nodes)
    complete = true
    return { rows: text.rows + nodes.rows, bytes: text.bytes + nodes.bytes }
  } finally {
    if (text.rows + nodes.rows > 0) {
      DebugLog.record({ type: "event_store.unnamed_content.collected", payload: {
        textRows: text.rows, textBytes: text.bytes, nodes: nodes.rows, nodeBytes: nodes.bytes, complete, durationMs: Math.round(performance.now() - started),
      } })
    }
  }
}

/** Deletes each content node whose hash is in no fact, in no in-flight cell,
 *  and in no node of its session that stays. A fact of any session counts,
 *  because the scan reads no payload shape and so cannot tell a reference from
 *  a mention.
 *
 *  A stager takes a stored index as proof that its whole tree is stored. So one
 *  transaction deletes all the unnamed indexes of a session before any leaf
 *  goes, and a run that is cut leaves no index without its children. */
function deleteUnnamedNodes(db: Database, collected: CollectedTotal): void {
  const stored: NamedContentNodes = new Map()
  for (const { sha256 } of db.query<{ sha256: string }, []>("select sha256 from tool_content where session_content_node = 1").iterate()) stored.set(sha256, false)
  if (stored.size === 0) return
  for (const { payload } of db.query<{ payload: string }, []>("select payload from event").iterate()) markNamedIn(payload, stored)
  for (const { payload } of db.query<{ payload: string }, [string]>("select payload from in_flight where kind <> ?").iterate(CONTENT_HOLD_IN_FLIGHT_KIND)) markNamedIn(payload, stored)
  const sessions = db.query<{ sessionId: string }, []>("select distinct session_id as sessionId from tool_content where session_content_node = 1").all()
  const nodesOf = db.query<{ sha256: string }, [string]>("select sha256 from tool_content where session_id = ? and session_content_node = 1")
  const nodeText = db.query<{ content: string }, [string, string]>("select content from tool_content where session_id = ? and sha256 = ?")
  const nodeKind = db.query<{ kind: string | null }, [string, string]>(
    "select json_extract(case when json_valid(content) then content else '{}' end, '$.kind') as kind from tool_content where session_id = ? and sha256 = ?",
  )
  const deleteNode = db.query<{ bytes: number }, [string, string]>("delete from tool_content where session_id = ? and sha256 = ? returning bytes")
  const retireHold = db.query<unknown, [string, string, string]>("delete from in_flight where session_id = ? and kind = ? and key = ?")
  const deleteNodes = db.transaction((sessionId: string, nodes: readonly string[]): CollectedContent => {
    let bytes = 0
    for (const sha256 of nodes) {
      bytes += deleteNode.get(sessionId, sha256)?.bytes ?? 0
      retireHold.run(sessionId, CONTENT_HOLD_IN_FLIGHT_KIND, sha256)
    }
    return { rows: nodes.length, bytes }
  })
  for (const { sessionId } of sessions) {
    const nodes: NamedContentNodes = new Map(nodesOf.all(sessionId).map(({ sha256 }) => [sha256, stored.get(sha256) === true]))
    markReachable(nodes, (sha256) => nodeText.get(sessionId, sha256)?.content ?? null)
    const indexes: string[] = []
    const leaves: string[] = []
    for (const [sha256, named] of nodes) {
      if (!named) (nodeKind.get(sessionId, sha256)?.kind === "index" ? indexes : leaves).push(sha256)
    }
    add(collected, deleteNodes(sessionId, indexes))
    for (let offset = 0; offset < leaves.length; offset += LEAVES_PER_COMMIT) add(collected, deleteNodes(sessionId, leaves.slice(offset, offset + LEAVES_PER_COMMIT)))
  }
}

const isToolContentReference = Schema.is(ToolContentReferenceSchema)

/** Ordinary tool text is live exactly when a fact of its session names its
 *  sha256. References sit at different paths in different families (a tool
 *  fact's `output`, a chat entry's `text_reference` part), so the scan walks
 *  each payload for the reference shape instead of naming paths. Every payload
 *  is serialized JSON, so a payload that holds a reference contains the literal
 *  `"sha256"` key, and the scan parses only those. */
function deleteUnreferencedToolText(db: Database, collected: CollectedTotal): void {
  const sessions = db.query<{ sessionId: string }, []>("select distinct session_id as sessionId from tool_content").all()
  const referencing = db.query<{ payload: string }, { $sessionId: string }>(
    `select payload from event where session_id = $sessionId and instr(payload, '"sha256"') > 0`,
  )
  const stored = db.query<{ sha256: string; bytes: number }, { $sessionId: string }>(
    "select sha256, bytes from tool_content where session_id = $sessionId and session_content_node = 0",
  )
  const deleteRow = db.query<unknown, { $sessionId: string; $sha256: string }>(
    "delete from tool_content where session_id = $sessionId and sha256 = $sha256",
  )
  const collectSession = db.transaction((sessionId: string): CollectedContent => {
    const deleted = { rows: 0, bytes: 0 }
    const referenced = new Set<string>()
    for (const { payload } of referencing.iterate({ $sessionId: sessionId })) collectReferences(JSON.parse(payload), referenced)
    for (const row of stored.all({ $sessionId: sessionId })) {
      if (referenced.has(row.sha256)) continue
      deleteRow.run({ $sessionId: sessionId, $sha256: row.sha256 })
      deleted.rows += 1
      deleted.bytes += row.bytes
    }
    return deleted
  })
  for (const { sessionId } of sessions) add(collected, collectSession(sessionId))
}

function collectReferences(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectReferences(item, into)
    return
  }
  if (!isRecord(value)) return
  if (isToolContentReference(value)) into.add(value.sha256)
  for (const child of Object.values(value)) collectReferences(child, into)
}
