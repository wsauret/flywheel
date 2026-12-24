import { parseProjectionFact, reduceEvents } from "../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError, MAX_STATE_PAGE_ROWS, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseSessionRuntimeFact } from "./session-runtime-event-types.js"

export type SessionDurationProjectionState = {
  accumulatedActiveMs: number
}

export const SESSION_DURATION_FACT_TYPES = ["session.duration.recorded"] as const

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
 * `MAX_STATE_PAGE_ROWS` sessions and returns one fact for each. With `through`,
 * it reads the time that was recorded at that store position. A session with
 * no record reads zero. Store and strict fact-decoding failures propagate to
 * the caller. */
export async function readSessionDurationsFromReader(reader: AsyncEventStateReadSurface, sessionIds: readonly string[], through?: number): Promise<ReadonlyMap<string, SessionDurationProjectionState>> {
  const newest = new Map<string, StoredFact>()
  for (let start = 0; start < sessionIds.length; start += MAX_STATE_PAGE_ROWS) {
    const aggregateIds = sessionIds.slice(start, start + MAX_STATE_PAGE_ROWS).map((sessionId) => `session:${sessionId}`)
    const { facts } = await reader.readSlice({ aggregateIds, types: SESSION_DURATION_FACT_TYPES, order: "desc", limitPerAggregate: 1, limit: aggregateIds.length, ...(through === undefined ? {} : { beforePosition: through + 1 }) }, true)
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
