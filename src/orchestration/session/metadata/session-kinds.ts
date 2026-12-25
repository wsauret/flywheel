import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { CorruptEventRowError, type EventStoreReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { decodeSessionMetadataFactForReplay } from "./session-metadata-facts.js"

/** The time of one read grows faster than its sessions: 500 sessions held the
 *  thread for about 30 ms, and 32 for about 1 ms. */
const SESSIONS_PER_READ = 32

/** The kind of each named session, and `deleted` for a deleted one, from the
 *  newest creation or deletion fact of each. A session whose fact is missing
 *  or does not read has none. `moduleDeletionFacts` are the module fact types
 *  that delete a session, which the aggregate of its workflow run holds. It
 *  costs a few index seeks for each session, for an owner that holds no fold
 *  of the session catalog. Each batch, also the first, starts in a later task,
 *  so the read that asks and the reads that arrive do not wait for the rest. */
export async function readSessionKinds(
  reader: Pick<EventStoreReadSurface, "readTolerant">,
  sessionIds: readonly string[],
  moduleDeletionFacts: readonly string[],
): Promise<Pick<ReadonlyMap<string, string>, "get">> {
  const types = ["session.created", "session.deleted", ...moduleDeletionFacts]
  const kinds = new Map<string, string | undefined>()
  for (let start = 0; start < sessionIds.length; start += SESSIONS_PER_READ) {
    await yieldToNextTask()
    const aggregateIds = sessionIds.slice(start, start + SESSIONS_PER_READ).flatMap((id) => [`session:${id}`, `workflow:${id}`])
    for (const event of reader.readTolerant({ aggregateIds, types, order: "desc", limitPerAggregate: 1, limit: aggregateIds.length })) {
      // Both aggregates of a session can hold a fact, and the newest one decides.
      if (!kinds.has(event.sessionId)) kinds.set(event.sessionId, statedKind(event))
    }
  }
  return kinds
}

function statedKind(event: StoredFact | CorruptEventRowError): string | undefined {
  if (event instanceof CorruptEventRowError) return undefined
  if (event.type !== "session.created") return "deleted"
  const fact = decodeSessionMetadataFactForReplay({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
  return fact?.type === "session.created" ? fact.payload.kind : undefined
}
