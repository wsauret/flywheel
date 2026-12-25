import { errorMessage } from "../../diagnostics/error-message.js"
import { CorruptEventRowError } from "./event-store-types.js"
import type { EventPayload, StoredFact } from "./event-store-types.js"

/** One `event` table row as SQLite returns it, before mapping to `StoredFact`. */
export interface EventRow {
  position: number
  id: string
  aggregate_id: string
  seq: number
  type: string
  version: number
  timestamp: number
  actor: string
  session_id: string
  run_id: string | null
  payload: string
}

/** Maps one row to its fact. `restore` lowers a fact from its stored version to
 *  the version that readers know; without it the fact stays as it is stored.
 *  Throws `CorruptEventRowError` for a row that does not read. */
export function rowToStoredFact(row: EventRow, restore?: (fact: StoredFact) => StoredFact): StoredFact {
  try {
    const fact: StoredFact = {
      position: row.position,
      id: row.id,
      aggregateId: row.aggregate_id,
      seq: row.seq,
      type: row.type,
      version: row.version,
      timestamp: row.timestamp,
      actor: row.actor,
      sessionId: row.session_id,
      ...(row.run_id ? { runId: row.run_id } : {}),
      payload: parsePayload(row.payload),
    }
    return restore ? restore(fact) : fact
  } catch (err) {
    // The typed error carries the row's session identity so the tolerant read
    // path can scope the damage to the owning session.
    throw new CorruptEventRowError({
      aggregateId: row.aggregate_id,
      seq: row.seq,
      type: row.type,
      version: row.version,
      timestamp: row.timestamp,
      actor: row.actor,
      sessionId: row.session_id,
      eventId: row.id,
      position: row.position,
      rawPayload: row.payload,
    }, errorMessage(err))
  }
}

/** Row mapping for the tolerant read variants: corruption becomes a value in
 *  sequence position instead of aborting the batch. */
export function rowToStoredFactTolerant(row: EventRow, restore?: (fact: StoredFact) => StoredFact): StoredFact | CorruptEventRowError {
  try {
    return rowToStoredFact(row, restore)
  } catch (err) {
    if (err instanceof CorruptEventRowError) return err
    throw err
  }
}

// Our own SQLite substrate: the writer always serializes a JSON object payload,
// so anything else here means the store is corrupt (ARCH-BOUNDARIES-001: the reader throws,
// it does not widen).
function parsePayload(payload: string): EventPayload {
  const parsed: unknown = JSON.parse(payload)
  if (!isPayload(parsed)) throw new Error("payload is not a JSON object")
  return parsed
}

function isPayload(value: unknown): value is EventPayload {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}