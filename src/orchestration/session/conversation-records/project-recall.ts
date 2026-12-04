import type { Database } from "bun:sqlite"
import { CorruptEventRowError, type AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { ConversationSearchIndex } from "../../../infra/substrate/store/conversation-fts.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import {
  bestMessageSnippet,
  buildFtsMatch,
  followsCompactionInFact,
  newestMatchesFloor,
  rankedRecallRows,
  recallSnippet,
  typedWordIsPrefix,
  type RankedRecallRow,
} from "../../../infra/substrate/store/conversation-recall-search.js"
import {
  parseRecallTime,
  recallUntilExclusive,
  RECALL_LIST_PAGE_SIZE,
  RECALL_PAGE_SIZE,
  RECALL_RANGE_DEFAULT_COUNT,
  RECALL_READ_DEFAULT_LIMIT,
  type RecallChat,
  type RecallHit,
  type RecallInput,
  type RecallResult,
  type RecallRole,
} from "../../../protocol/transcript/conversation-recall.js"
import { parseConversationTreeFact } from "../conversation/conversation-facts.js"
import { describeChats } from "./chat-descriptions.js"
import { contextOpeningIds, dateRowFilter, expandResult, rangeResult, readScopedEntries, recentResult, searchRowFilter, type RecallOperation, type ScopedEntries } from "./recall-reads.js"
import type { TranscriptSearchSession } from "./transcript-search.js"

/** A project search keeps what the person and the model said unless it names roles: tool results and workflow rows
 *  are most of the index and drown the chats' own words. */
const PROJECT_DEFAULT_ROLES: readonly RecallRole[] = ["user", "assistant"]
/** SQLite caps one compound select at 500 terms, and a newest read of many aggregates takes one term for each. */
const NEWEST_READ_CHATS = 500
const ROOT_CHAT_ONLY = "Only a root chat can search, list, or read the other chats of the project. Search this conversation instead: leave out scope project, action list, and conversation."

interface ProjectRecallDeps {
  readonly store: AsyncEventStateReadSurface
  readonly index: ConversationSearchIndex
  readonly conversationId: string
  readonly sessions: () => Promise<readonly TranscriptSearchSession[]>
}

/** Recall across the root chats of the project: a list of them, a search of all or one of them, or a read of one's
 *  active branch. A caller that is not a root chat is refused before anything is read. */
export async function projectRecall(deps: ProjectRecallDeps, input: RecallInput, operation: RecallOperation, upperPosition: number): Promise<RecallResult> {
  // The catalog holds no deleted session, and every root chat, and only a root chat, has kind chat.
  const chats = (await deps.sessions()).filter((session) => session.kind === "chat")
  if (!chats.some((chat) => chat.conversationId === deps.conversationId)) return { hits: [], refusal: ROOT_CHAT_ONLY }
  if (operation.kind === "list") return listChats(deps, chats, input, upperPosition)
  const target = input.conversation === undefined ? undefined : chats.find((chat) => chat.id === input.conversation)
  if (input.conversation !== undefined && target === undefined) {
    return { hits: [], refusal: `${input.conversation} is not a root chat of this project. Use action list to find one.` }
  }
  if (operation.kind === "search") return searchChats(deps, target ? [target] : chats, operation.query, input, upperPosition)
  if (target === undefined) return { hits: [], refusal: "A read in project scope needs conversation: the session id of one root chat." }
  const scoped = await readScopedEntries(deps.store, target.conversationId, "lineage", upperPosition, { foreign: true })
  const conversation = { sessionId: target.id, ...(target.name === undefined ? {} : { title: target.name }) }
  if (operation.kind === "recent") return { ...recentResult(scoped), conversation }
  if (input.from !== undefined) return { ...rangeResult(scoped, input.from, input.count ?? RECALL_RANGE_DEFAULT_COUNT, input.limit), conversation }
  return { ...expandResult(scoped, input.expand ?? [], input.offset ?? 0, input.limit ?? RECALL_READ_DEFAULT_LIMIT), conversation }
}

/** The best hits of `chats`, every word matching unless `match` is any. A ranked row is a hit only when a read of its
 *  chat shows it: on the chat's active branch, and not an entry that only the chat's own agent reads
 *  (`readScopedEntries` with `foreign`). So each chat that the ranked rows reach folds once, and its fold numbers the
 *  hit as a read of that chat does. */
async function searchChats(deps: ProjectRecallDeps, chats: readonly TranscriptSearchSession[], query: string, input: RecallInput, upperPosition: number): Promise<RecallResult> {
  const match = buildFtsMatch(query, { all: input.match !== "any" })
  if (match.length === 0) return { hits: [], hasMore: false }
  const db = await deps.index.through(upperPosition)
  const byConversation = new Map(chats.map((chat) => [chat.conversationId, chat]))
  const conversationIds = new Set(byConversation.keys())
  const filter = await searchRowFilter(db, deps.store, input, { match, conversationIds, upperPosition }, PROJECT_DEFAULT_ROLES)
  const folds = new Map<string, ScopedEntries>()
  const admitted: { readonly row: RankedRecallRow; readonly scoped: ScopedEntries; readonly index: number }[] = []
  let skip = (Math.max(1, input.page ?? 1) - 1) * RECALL_PAGE_SIZE
  for (const row of rankedRecallRows(db, { ...filter, match, conversationIds, upperPosition })) {
    let scoped = folds.get(row.conversationId)
    if (scoped === undefined) {
      scoped = await readScopedEntries(deps.store, row.conversationId, "lineage", upperPosition, { foreign: true })
      folds.set(row.conversationId, scoped)
    }
    const index = scoped.indexById.get(row.entryId)
    if (index === undefined) continue
    if (skip > 0) {
      skip--
      continue
    }
    admitted.push({ row, scoped, index })
    if (admitted.length > RECALL_PAGE_SIZE) break
  }
  const hits = admitted.slice(0, RECALL_PAGE_SIZE).map(({ row, scoped, index }): RecallHit => {
    // SAFETY: the ranked rows come only from the conversations of `byConversation`.
    const chat = byConversation.get(row.conversationId)!
    const timestamp = scoped.entriesById[row.entryId]?.timestamp
    return {
      index,
      entryId: row.entryId,
      role: row.role,
      snippet: recallSnippet(db, match, row.rowid),
      sessionId: chat.id,
      ...(chat.name === undefined ? {} : { sessionTitle: chat.name }),
      ...(timestamp === undefined ? {} : { timestamp }),
    }
  })
  return { hits, hasMore: admitted.length > RECALL_PAGE_SIZE }
}

/** The root chats that were active between `since` and `until`, newest activity first; with a query, the chats with
 *  a message of those dates that holds every word, best first, as the session list ranks them. A chat's activity is
 *  the time of its newest entry batch, which orders, filters, and shows it. */
async function listChats(deps: ProjectRecallDeps, chats: readonly TranscriptSearchSession[], input: RecallInput, upperPosition: number): Promise<RecallResult> {
  const since = input.since === undefined ? undefined : parseRecallTime(input.since)
  const until = input.until === undefined ? undefined : recallUntilExclusive(input.until)
  const activity = await newestEntryTimes(deps.store, chats)
  // A chat with no entry yet is as active as its newest metadata change.
  const activeAt = (chat: TranscriptSearchSession): number => activity.get(chat.conversationId) ?? Date.parse(chat.lastUpdated)
  const eligible = chats
    .filter((chat) => (since === undefined || activeAt(chat) >= since) && (until === undefined || chat.createdAt === undefined || Date.parse(chat.createdAt) < until))
    .toSorted((left, right) => activeAt(right) - activeAt(left))
  const first = (Math.max(1, input.page ?? 1) - 1) * RECALL_LIST_PAGE_SIZE
  const query = input.query?.trim()
  if (!query) {
    return { hits: [], chats: await describe(deps, eligible.slice(first, first + RECALL_LIST_PAGE_SIZE).map((chat) => ({ chat })), activeAt), totalChats: eligible.length }
  }
  const match = buildFtsMatch(query, { typing: true })
  if (match.length === 0 || first >= eligible.length) return { hits: [], chats: [], hasMore: false }
  const db = await deps.index.through(upperPosition)
  const byConversation = new Map(eligible.map((chat) => [chat.conversationId, chat]))
  const conversationIds = new Set(byConversation.keys())
  const window = await dateRowFilter(db, deps.store, input, { match, conversationIds, upperPosition })
  const limit = Math.min(first + RECALL_LIST_PAGE_SIZE + 1, eligible.length)
  const best = new Map<string, number>()
  const openings = new Map<number, ReadonlySet<string> | null>()
  const rows = rankedRecallRows(db, {
    ...window,
    rowidFloor: Math.max(window.rowidFloor ?? 0, newestMatchesFloor(db, match)),
    roles: ["user", "assistant"],
    match,
    conversationIds,
    upperPosition,
  })
  for (const row of rows) {
    if (best.has(row.conversationId) || await opensContextReset(db, deps.store, row, openings)) continue
    best.set(row.conversationId, row.rowid)
    if (best.size === limit) break
  }
  const terms = query.split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 0)
  const found = [...best].slice(first, first + RECALL_LIST_PAGE_SIZE).flatMap(([conversationId, rowid]) => {
    const snippet = bestMessageSnippet(db, rowid, terms, typedWordIsPrefix(query))
    // SAFETY: the ranked rows come only from the conversations of `byConversation`.
    return snippet ? [{ chat: byConversation.get(conversationId)!, best: snippet }] : []
  })
  return { hits: [], chats: await describe(deps, found, activeAt), hasMore: best.size > first + RECALL_LIST_PAGE_SIZE }
}

/** The time of each chat's newest entry batch: one fact per chat, read for `NEWEST_READ_CHATS` chats at a time. */
async function newestEntryTimes(store: AsyncEventStateReadSurface, chats: readonly TranscriptSearchSession[]): Promise<ReadonlyMap<string, number>> {
  const times = new Map<string, number>()
  for (let start = 0; start < chats.length; start += NEWEST_READ_CHATS) {
    const chunk = chats.slice(start, start + NEWEST_READ_CHATS)
    const { facts } = await store.readSlice({
      aggregateIds: chunk.map((chat) => `conversation:${chat.conversationId}`),
      types: ["chat.entries.appended"],
      order: "desc",
      limitPerAggregate: 1,
      limit: chunk.length,
    }, true)
    for (const fact of facts) {
      const { aggregateId, timestamp } = fact instanceof CorruptEventRowError ? fact.row : fact
      times.set(aggregateId.slice("conversation:".length), timestamp)
    }
  }
  return times
}

/** True when `row` is the opening of a context reset, which a list never shows of another chat (`contextOpeningIds`).
 *  Only a row whose fact also wrote a compaction can be one, and such a fact is read once per position. A fact that
 *  this release cannot read hides each of its rows. */
async function opensContextReset(db: Database, store: AsyncEventStateReadSurface, row: RankedRecallRow, openings: Map<number, ReadonlySet<string> | null>): Promise<boolean> {
  let ids = openings.get(row.sourcePosition)
  if (ids === undefined) {
    if (!followsCompactionInFact(db, row.rowid, row.sourcePosition)) return false
    ids = await factContextOpenings(store, row.sourcePosition)
    openings.set(row.sourcePosition, ids)
  }
  return ids === null || ids.has(row.entryId)
}

async function factContextOpenings(store: AsyncEventStateReadSurface, position: number): Promise<ReadonlySet<string> | null> {
  const [fact] = (await store.readSlice({ positions: [position] }, true)).facts
  if (fact === undefined || fact instanceof CorruptEventRowError) return null
  try {
    const parsed = parseProjectionFact(fact, parseConversationTreeFact)
    return parsed.type === "chat.entries.appended" ? contextOpeningIds(parsed.payload.entries) : null
  } catch {
    return null
  }
}

/** List rows never read a checkpoint: only the agent of a chat reads its checkpoint (PI-AGENT-010). */
async function describe(
  deps: ProjectRecallDeps,
  rows: readonly { readonly chat: TranscriptSearchSession; readonly best?: { entryId: string; snippet: string } }[],
  activeAt: (chat: TranscriptSearchSession) => number,
): Promise<RecallChat[]> {
  const descriptions = await describeChats(deps.store, rows.map(({ chat }) => chat), { checkpoints: false })
  return rows.map(({ chat, best }, index): RecallChat => {
    // SAFETY: describeChats answers one description for each chat, in order.
    const { excerpt } = descriptions[index]!
    return {
      sessionId: chat.id,
      ...(chat.name === undefined ? {} : { title: chat.name }),
      ...(chat.createdAt === undefined ? {} : { createdAt: chat.createdAt }),
      lastActivityAt: new Date(activeAt(chat)).toISOString(),
      ...(excerpt ? { excerpt: excerpt.text } : {}),
      ...best,
    }
  })
}
