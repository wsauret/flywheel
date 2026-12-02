/** Metadata predicates applied before payload decoding. Payload predicates
 *  belong to the incremental consumer, which hydrates only when needed. The
 *  event store scan and the debug-log scan both apply it, so it sits below
 *  both. */
export interface EventScanFilter {
  afterPosition?: number
  /** Inclusive position window; takes precedence over afterPosition. */
  positionRange?: { start: number; end: number }
  sessionId?: string
  /** Exact payload `requestId`. A store with the request-id index seeks it in
   *  SQL. Without the index, only the store scan applies it, to decoded
   *  payloads, so it reads every row the other predicates select. */
  requestId?: string
  actor?: string
  /** Exact, case-sensitive type list (SQL IN). */
  types?: readonly string[]
  typePatterns?: readonly string[]
  sinceTimestamp?: number
  untilTimestamp?: number
  order?: "asc" | "desc"
  sortBy?: "timestamp"
  /** Positive row limit, only when no payload predicate remains. */
  limit?: number
}
