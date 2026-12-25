import { parseProjectionFact, reduceEvents } from "../../../infra/substrate/projection/event-projection.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { CorruptEventRowError, MAX_STATE_PAGE_ROWS, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseSessionRuntimeFact } from "./session-runtime-event-types.js"

export type SessionDurationProjectionState = {
  accumulatedActiveMs: number
}

export const SESSION_DURATION_FACT_TYPES = ["session.duration.recorded"] as const

/** The one version of `session.duration.recorded` this build writes and reads. */
export const DURATION_FACT_VERSION = 1
/** A provider request starts only inside an open episode: the active clock
 *  runs from the start of a logical turn, before its first request. */
const EPISODE_START_FACT_TYPES = ["model.requested"] as const
const log = Log.create({ service: "session-duration" })

/** Read the superseding duration fact through the owning asynchronous state port.
 * Store and strict fact-decoding failures propagate to the caller. */
export async function readSessionDurationFromReader(reader: AsyncEventStateReadSurface, sessionId: string): Promise<SessionDurationProjectionState> {
  const events = await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, SESSION_DURATION_FACT_TYPES)
  return reduceEvents(events, {
    factTypes: SESSION_DURATION_FACT_TYPES,
    initialState,
    reduce: reduceSessionDurationEvent,
  })
}

/** The recorded active time of each session from the newest duration fact of
 * each, in as few reads as one state page allows: each read names at most
 * `MAX_STATE_PAGE_ROWS` sessions and returns one fact for each. A session with
 * no record reads zero. Store and strict fact-decoding failures propagate to
 * the caller. */
export async function readSessionDurationsFromReader(reader: AsyncEventStateReadSurface, sessionIds: readonly string[]): Promise<ReadonlyMap<string, SessionDurationProjectionState>> {
  const newest = new Map<string, StoredFact>()
  for (let start = 0; start < sessionIds.length; start += MAX_STATE_PAGE_ROWS) {
    const aggregateIds = sessionIds.slice(start, start + MAX_STATE_PAGE_ROWS).map((sessionId) => `session:${sessionId}`)
    const { facts } = await reader.readSlice({ aggregateIds, types: SESSION_DURATION_FACT_TYPES, order: "desc", limitPerAggregate: 1, limit: aggregateIds.length }, true)
    for (const fact of facts) {
      if (fact instanceof CorruptEventRowError) throw fact
      newest.set(fact.aggregateId, fact)
    }
  }
  return new Map(sessionIds.map((sessionId) => {
    const fact = newest.get(`session:${sessionId}`)
    return [sessionId, fact ? reduceSessionDurationEvent(initialState(), fact) : initialState()]
  }))
}

interface RecordedDuration {
  readonly accumulatedActiveMs: number
  /** Workspace position of the record, 0 when the session has none. */
  readonly position: number
}

/** The session's last recorded duration, 0 at position 0 when none is
 *  recorded. Undefined when the latest row has a version this build does
 *  not know, which a newer build wrote: this build never records over that
 *  row, because the prune after its own write would delete it. A row of this
 *  build's version that fails its strict parse throws an InvariantViolation. */
export async function latestRecordedDuration(reader: AsyncEventStateReadSurface, sessionId: string): Promise<RecordedDuration | undefined> {
  const event = (await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, SESSION_DURATION_FACT_TYPES)).at(-1)
  if (!event) return { accumulatedActiveMs: 0, position: 0 }
  if (event.version !== DURATION_FACT_VERSION) {
    log.warn("session duration row has a shape this release cannot read; it is left in place", { sessionId, version: event.version, position: event.position })
    return undefined
  }
  return { ...reduceSessionDurationEvent(initialState(), event), position: event.position }
}

/** When the episode that no record ended made its first request, or undefined
 *  when no request came after the record at `afterPosition`. */
export async function readOpenEpisodeStart(reader: AsyncEventStateReadSurface, sessionId: string, afterPosition: number): Promise<number | undefined> {
  const [first] = (await reader.readSlice({ sessionId, types: EPISODE_START_FACT_TYPES, afterPosition, order: "asc", limit: 1 })).facts
  return !first || first instanceof CorruptEventRowError ? undefined : first.timestamp
}

/** The active time at the moment `at` of a session whose work goes on: the
 *  recorded time, and the open episode from its first request to `at`. A
 *  session that waits between two episodes has the recorded time alone. For a
 *  reader that holds no live clock. */
export async function readActiveMsAt(reader: AsyncEventStateReadSurface, sessionId: string, at: number): Promise<number> {
  const latest = await latestRecordedDuration(reader, sessionId)
  if (latest === undefined) return 0
  const start = await readOpenEpisodeStart(reader, sessionId, latest.position)
  return latest.accumulatedActiveMs + (start === undefined ? 0 : Math.max(0, at - start))
}

function initialState(): SessionDurationProjectionState {
  return { accumulatedActiveMs: 0 }
}

export function reduceSessionDurationEvent(state: SessionDurationProjectionState, event: StoredFact): SessionDurationProjectionState {
  const fact = parseProjectionFact(event, parseSessionRuntimeFact)
  switch (fact.type) {
    case "session.duration.recorded":
      return { accumulatedActiveMs: fact.payload.accumulatedActiveMs }
    default:
      return state
  }
}
