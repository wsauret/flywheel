import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { rowToStoredFact, type EventRow } from "../event-row.js"
import type { StoredFact } from "../event-store-types.js"
import { hydrateToolContentFact } from "../tool-content-hydration.js"
import { sharedTextRestorer } from "../../runtime-facts/shared-text/shared-text-store.js"
import { heapPop, heapPush } from "./binary-heap.js"
import { hasRequestIndex, REQUEST_ID_EXPRESSION } from "../sqlite-event-store-core.js"
import type { EventScanFilter } from "../../../diagnostics/event-scan-filter.js"

export interface EventTypeSummary {
  type: string
  count: number
  firstPosition: number
  lastPosition: number
  firstTimestamp: number
  lastTimestamp: number
}

interface EventSearchBindings {
  [placeholder: string]: string | number
}

interface EventIdentity {
  position: number
  timestamp: number
}

// Position order and timestamp order disagree between concurrent writers. In a
// 12.4M-row store, 1.6% of rows trailed the newest earlier timestamp, by at
// most 276,523 ms. Every timestamp read relies on this ten-minute bound: a
// timestamp window widens its position lookup by it, and a timestamp-ordered
// read releases a row once the position scan is past it by more than it. The
// margin costs rows read, never rows returned.
const timestampPositionMarginMs = 600_000

export interface EventSearchConnection {
  /** Consume before closing the connection. Strictly parses owned JSON without
   *  expanding content references. Corrupt consumed payloads throw. */
  scan(filter: EventScanFilter): Iterable<StoredFact>
  /** Expand references to exact verified text before closing. Missing or corrupt
   *  content throws. Already inline facts return unchanged. */
  hydrate(fact: StoredFact): StoredFact
  timestampRange(filter: EventScanFilter): { sinceTimestamp: number; untilTimestamp: number } | null
  /** Per-type counts and extents over the rows `filter` selects. */
  typeSummaries(filter: EventScanFilter): EventTypeSummary[]
  /** Whether the store has the request-id index, so a `requestId` filter
   *  seeks its rows instead of reading every selected row. */
  readonly indexesRequests: boolean
  close(): void
}

/** Read-only debug-path companion to `createSqliteEventStore`: same schema,
 *  same row mapping, no write surface, and it never creates the database.
 *  Returns null when no store exists at `dbPath`. */
export function openEventSearch(dbPath: string): EventSearchConnection | null {
  if (!fs.existsSync(dbPath)) return null
  const db = new Database(dbPath, { readonly: true })
  const indexesRequests = hasRequestIndex(db)
  const restore = sharedTextRestorer(db)
  const toolContent = {
    resolve: (sessionId: string, sha256: string): string | null =>
      db.query<{ content: string }, [string, string]>(
        "select content from tool_content where session_id = ? and sha256 = ?",
      ).get(sessionId, sha256)?.content ?? null,
    // Search prints a stored image as its reference, which is the evidence a
    // debugger needs, and never reads its bytes, so a missing image tree
    // cannot end a search.
    resolveSessionContent: (): string | null => null,
  }

  function timestampPosition(timestamp: number, strictlyAfter: boolean): number {
    const first = db.query<{ position: number }, []>("select position from event order by position limit 1").get()
    const last = db.query<{ position: number }, []>("select position from event order by position desc limit 1").get()
    if (!first || !last) return 0
    let lower = first.position
    let upper = last.position + 1
    const next = db.query<{ position: number; timestamp: number }, [number]>(
      "select position, timestamp from event where position >= ? order by position limit 1",
    )
    while (lower < upper) {
      const middle = lower + Math.floor((upper - lower) / 2)
      const row = next.get(middle)
      if (!row || (strictlyAfter ? row.timestamp > timestamp : row.timestamp >= timestamp)) upper = middle
      else lower = row.position + 1
    }
    return lower
  }

  function predicates(filter: EventScanFilter) {
    const clauses: string[] = []
    const params: EventSearchBindings = {}
    let afterPosition = filter.positionRange ? filter.positionRange.start - 1 : filter.afterPosition ?? 0
    let endPosition = filter.positionRange?.end
    if (filter.sinceTimestamp !== undefined) {
      afterPosition = Math.max(afterPosition, timestampPosition(filter.sinceTimestamp - timestampPositionMarginMs, false) - 1)
    }
    if (filter.untilTimestamp !== undefined) {
      const untilPosition = timestampPosition(filter.untilTimestamp + timestampPositionMarginMs, true) - 1
      endPosition = endPosition === undefined ? untilPosition : Math.min(endPosition, untilPosition)
    }
    // SQLite can seek from the weaker of redundant rowid bounds. Intersect
    // them here so the only lower bound is the one the scan must start at.
    clauses.push("position > $afterPosition")
    params.$afterPosition = afterPosition
    if (endPosition !== undefined) {
      clauses.push("position <= $endPosition")
      params.$endPosition = endPosition
    }
    if (filter.sessionId) {
      clauses.push("session_id = $sessionId")
      params.$sessionId = filter.sessionId
    }
    const seekedRequestId = indexesRequests ? filter.requestId : undefined
    if (seekedRequestId !== undefined) {
      // The text must equal the index expression byte for byte, or SQLite
      // cannot use the index.
      clauses.push(`${REQUEST_ID_EXPRESSION} = $requestId`)
      params.$requestId = seekedRequestId
    }
    if (filter.actor) {
      clauses.push("actor = $actor")
      params.$actor = filter.actor
    }
    if (filter.sinceTimestamp !== undefined) {
      clauses.push("timestamp >= $sinceTimestamp")
      params.$sinceTimestamp = filter.sinceTimestamp
    }
    if (filter.untilTimestamp !== undefined) {
      clauses.push("timestamp <= $untilTimestamp")
      params.$untilTimestamp = filter.untilTimestamp
    }
    if (filter.types && filter.types.length > 0) {
      const placeholders = filter.types.map((_, i) => `$t${i}`).join(", ")
      clauses.push(`type in (${placeholders})`)
      for (const [i, type] of filter.types.entries()) params[`$t${i}`] = type
    }
    if (filter.typePatterns?.length) {
      // SQLite's LIKE/lower only fold ASCII. Resolve the indexed vocabulary
      // with the existing JS semantics, then bind exact types in the row query.
      // Skip-scan event_type_idx one seek per distinct type; `select distinct`
      // reads every index entry, which takes seconds on a large store.
      const placeholders: string[] = []
      const nextType = db.query<{ type: string }, [string]>("select type from event where type > ? order by type limit 1")
      for (let row = nextType.get(""); row; row = nextType.get(row.type)) {
        if (!matchesEventType(row.type, filter.typePatterns)) continue
        const placeholder = `$patternType${placeholders.length}`
        placeholders.push(placeholder)
        params[placeholder] = row.type
      }
      clauses.push(placeholders.length ? `type in (${placeholders.join(", ")})` : "0")
    }
    // Without statistics SQLite prefers event_type_idx for a type predicate,
    // which walks that type across every session. One session is a far
    // narrower seek, so a session-scoped read pins its index. One request is
    // narrower still, and SQLite picks event_request_idx for it unpinned.
    const source = filter.sessionId && seekedRequestId === undefined ? "event indexed by event_session_idx" : "event"
    return { source, where: clauses.join(" and "), params }
  }

  /** Identities of the selected rows. No timestamp index exists, and a SQL
   *  timestamp sort sorts every match before the first row, so a
   *  timestamp-ordered read reorders the position-ordered stream instead. */
  function identities(filter: EventScanFilter): Iterable<EventIdentity> {
    const { source, where, params } = predicates(filter)
    const descending = filter.order === "desc"
    const rows = db.query<EventIdentity, [EventSearchBindings]>(`
      select position, timestamp
      from ${source}
      where ${where}
      order by position ${descending ? "desc" : "asc"}
    `).iterate(params)
    return filter.sortBy === "timestamp" ? timestampOrder(rows, descending) : rows
  }

  function* scan(filter: EventScanFilter): Generator<StoredFact> {
    const limit = filter.limit !== undefined && filter.limit > 0 ? filter.limit : Infinity
    const decodedRequestId = indexesRequests ? undefined : filter.requestId
    const rowByPosition = db.query<EventRow, [number]>("select * from event where position = ?")
    // A reordered row waits after its identity is read, possibly past the end
    // of the identity statement. One read transaction keeps every
    // primary-key read in the snapshot that selected the row.
    db.run("begin")
    try {
      let yielded = 0
      for (const { position } of identities(filter)) {
        // SAFETY: the open read transaction holds the view that selected this identity, so its primary-key row still exists.
        const fact = rowToStoredFact(rowByPosition.get(position)!)
        if (decodedRequestId !== undefined && fact.payload.requestId !== decodedRequestId) continue
        yield fact
        if (++yielded === limit) return
      }
    } finally {
      db.run("commit")
    }
  }

  function timestampRange(filter: EventScanFilter): { sinceTimestamp: number; untilTimestamp: number } | null {
    const { source, where, params } = predicates(filter)
    const range = db.query<{ sinceTimestamp: number | null; untilTimestamp: number | null }, [EventSearchBindings]>(`
      select min(timestamp) as sinceTimestamp, max(timestamp) as untilTimestamp
      from ${source} where ${where}
    `).get(params)
    return range?.sinceTimestamp != null && range.untilTimestamp != null
      ? { sinceTimestamp: range.sinceTimestamp, untilTimestamp: range.untilTimestamp }
      : null
  }

  // Counts and positions come from the index alone when every predicate is
  // indexed. A timestamp needs the table row, so each type's extents read only
  // its rows within the margin of its earliest and latest.
  function typeSummaries(filter: EventScanFilter): EventTypeSummary[] {
    return db.transaction(() => {
      const { source, where, params } = predicates(filter)
      const counts = db.query<Omit<EventTypeSummary, "firstTimestamp" | "lastTimestamp">, [EventSearchBindings]>(`
        select type, count(*) as count, min(position) as firstPosition, max(position) as lastPosition
        from ${source}
        where ${where}
        group by type
        order by type asc
      `).all(params)
      const { typePatterns: _resolved, ...rest } = filter
      return counts.map((summary) => {
        const typeFilter = { ...rest, types: [summary.type], sortBy: "timestamp" as const }
        const [first] = identities({ ...typeFilter, order: "asc" })
        const [last] = identities({ ...typeFilter, order: "desc" })
        // SAFETY: the same transaction counted at least one row of this type under these predicates.
        return { ...summary, firstTimestamp: first!.timestamp, lastTimestamp: last!.timestamp }
      })
    })()
  }

  return {
    scan,
    hydrate: (fact) => hydrateToolContentFact(restore(fact), toolContent),
    timestampRange,
    typeSummaries,
    indexesRequests,
    close: () => db.close(),
  }
}

/** Reorders identities read in position order into timestamp order, ties in
 *  position order. Every row read later is within the margin of the current
 *  one, so a buffered identity more than the margin before the current row
 *  can no longer be overtaken.
 *  @yields {EventIdentity} every identity of `rows`, in timestamp order. */
function* timestampOrder(rows: Iterable<EventIdentity>, descending: boolean): Generator<EventIdentity> {
  const direction = descending ? -1 : 1
  const compare = (a: EventIdentity, b: EventIdentity) => ((a.timestamp - b.timestamp) || (a.position - b.position)) * direction
  const pending: EventIdentity[] = []
  for (const row of rows) {
    // SAFETY: the loop condition checks that the heap is not empty.
    while (pending.length > 0 && (row.timestamp - pending[0]!.timestamp) * direction > timestampPositionMarginMs) {
      yield heapPop(pending, compare)
    }
    heapPush(pending, row, compare)
  }
  while (pending.length > 0) yield heapPop(pending, compare)
}

/** Case-insensitive substring patterns, or anchored globs with `*` only. */
export function matchesEventType(type: string, patterns: readonly string[]): boolean {
  return patterns.length === 0 || patterns.some((pattern) => {
    if (!pattern.includes("*")) return type.toLowerCase().includes(pattern.toLowerCase())
    const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
    return new RegExp(`^${escaped}$`, "i").test(type)
  })
}
