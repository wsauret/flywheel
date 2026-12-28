import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { carriesDiffStats, DIFF_STAT_FACT_TYPES, foldDiffStatEvent, type DiffStatState } from "../../session/metadata/catalog/diff-stat-summary.js"
import type { CommittedDiffStats } from "../../session/metadata/catalog/summary-index/session-summary-fold.js"
import { sessionDisplayName } from "../../session/metadata/schemas.js"
import { reduceSessionTitle, type SessionTitle } from "../../session/metadata/session-metadata-projection.js"
import type { ChatTitleRow } from "../projections/catalog/listed-chats.js"

/** The facts of a chat's title and lifecycle state. The rest of the metadata
 *  shows in no list, and its fold takes seconds on a large store. */
export const TITLE_FACT_TYPES = ["session.label.updated", "session.lifecycle.changed", "session.deleted"]
const DIFF_STAT_TYPE_NAMES: ReadonlySet<string> = new Set(DIFF_STAT_FACT_TYPES)
/** How many aggregates one statement of the first read names, so that the
 *  newest entry batches of many long chats never hold the thread together. */
export const AGGREGATES_PER_READ = 32

/** Reads a closed project's store. */
export type ClosedStoreReader = Pick<AsyncEventStateReadSurface, "capturePosition" | "readPage" | "readSlice">

/** Gives `take` each fact of `query` after `afterPosition`, one page of the
 *  store at a time. */
async function readFacts(reader: ClosedStoreReader, query: Parameters<ClosedStoreReader["readPage"]>[0], afterPosition: number, take: (fact: StoredFact | CorruptEventRowError) => void): Promise<void> {
  const upper = await reader.capturePosition()
  for (let position: number | null = afterPosition; position !== null && position < upper;) {
    const page: Awaited<ReturnType<ClosedStoreReader["readPage"]>> = await reader.readPage(query, upper, position, true, "deferred")
    for (const fact of page.facts) take(fact)
    position = page.continuationPosition
  }
}

/** One query of `types` for each batch of the chats. */
function queriesOfChats(sessionIds: Iterable<string>, types: readonly string[]): { readonly aggregateIds: readonly string[]; readonly types: readonly string[] }[] {
  const aggregateIds = Array.from(sessionIds, (sessionId) => `session:${sessionId}`)
  return Array.from({ length: Math.ceil(aggregateIds.length / AGGREGATES_PER_READ) }, (_, batch) => ({ aggregateIds: aggregateIds.slice(batch * AGGREGATES_PER_READ, (batch + 1) * AGGREGATES_PER_READ), types }))
}

/** The diff stats of the chats: those of the index, and then each later file
 *  change, folded with the reducer of the index. Without an index that can
 *  say, the first read folds every file change of the chats. */
export function createChatDiffStats(committed: CommittedDiffStats | undefined, states = new Map<string, DiffStatState | null>()) {
  const from = committed?.position ?? 0
  // `null` marks a chat with a change that cannot be read, so its counts are unknown.
  /** Whether the fact can have changed the counts of its session. */
  const fold = (fact: StoredFact): boolean => {
    const { sessionId } = fact
    if (fact.position <= from || !DIFF_STAT_TYPE_NAMES.has(fact.type) || fact.aggregateId !== `session:${sessionId}`) return false
    const before = states.get(sessionId)
    if (before === null) return false
    try {
      const after = foldDiffStatEvent(before ?? { stats: null, lineStatsMutationId: null }, fact)
      states.set(sessionId, after)
      return after.stats !== before?.stats
    } catch {
      states.set(sessionId, null)
      return true
    }
  }
  const take = (fact: StoredFact | CorruptEventRowError): void => {
    if (!(fact instanceof CorruptEventRowError)) fold(fact)
    else if (carriesDiffStats(fact.row)) states.set(fact.sessionId, null)
  }
  return {
    states, fold,
    async read(reader: ClosedStoreReader, chats: ReadonlyMap<string, SessionTitle>): Promise<void> {
      // The summary also holds agents. Only a root chat can have a row.
      if (committed) for (const id of chats.keys()) {
        const stats = committed.stats.get(id)
        if (stats !== undefined) states.set(id, stats && { stats, lineStatsMutationId: null })
      }
      // Few changes are later than an index, so one query finds them for all
      // chats. Without one, the many changes of the agents stay unread.
      const queries = committed ? [{ types: DIFF_STAT_FACT_TYPES }] : queriesOfChats(chats.keys(), DIFF_STAT_FACT_TYPES)
      for (const query of queries) await readFacts(reader, query, from, (fact) => { if (chats.has(fact.sessionId)) take(fact) })
    },
    of: (sessionId: string) => states.get(sessionId)?.stats ?? undefined,
  }
}

/** The title rows of the root chats, folded with the reducer of the session
 *  catalog, so a chat has the same title in both. */
export function createChatTitles(chats = new Map<string, SessionTitle>()) {
  /** Whether the fact can have changed the title row of a root chat. */
  const fold = (fact: StoredFact): boolean => {
    const { sessionId } = fact
    // Most creations of a large project are of agents, so the kind is read
    // before the payload is decoded.
    const created = fact.type === "session.created" && fact.payload.kind === "chat"
    if (!created && (!chats.has(sessionId) || !TITLE_FACT_TYPES.includes(fact.type))) return false
    if (fact.type === "session.deleted") chats.delete(sessionId)
    else {
      const title = reduceSessionTitle(chats.get(sessionId), fact)
      if (title) chats.set(sessionId, title)
      else chats.delete(sessionId)
    }
    return true
  }
  // A row that cannot be parsed decorates its chat with nothing, as in the catalog.
  const take = (fact: StoredFact | CorruptEventRowError): void => { if (!(fact instanceof CorruptEventRowError)) fold(fact) }
  return {
    chats, fold,
    async readUpdates(reader: ClosedStoreReader): Promise<void> {
      for (const query of queriesOfChats(chats.keys(), TITLE_FACT_TYPES)) await readFacts(reader, query, 0, take)
    },
    ids: () => chats.keys(),
    has: (sessionId: string) => chats.has(sessionId),
    of(sessionId: string): ChatTitleRow | undefined {
      const session = chats.get(sessionId)
      if (session === undefined) return undefined
      return {
        title: sessionDisplayName({ id: sessionId, session }),
        ...(session.shortLabel ? { shortTitle: session.shortLabel } : {}),
        active: session.lifecycleState === "active",
        createdAt: Date.parse(session.createdAt ?? session.lastUpdated),
      }
    },
  }
}
