import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { ConversationSearchIndex } from "../../../infra/substrate/store/conversation-fts.js"
import {
  buildFtsMatch,
  countConversationRecall,
  searchConversationRecall,
  type RecallSearchHit,
  type RecallSearchQuery,
} from "../../../infra/substrate/store/conversation-recall-search.js"
import {
  RECALL_PAGE_SIZE,
  RECALL_RANGE_DEFAULT_COUNT,
  RECALL_READ_DEFAULT_LIMIT,
  type RecallPort,
  type RecallHit,
  type RecallInput,
  type RecallResult,
} from "../../../protocol/transcript/conversation-recall.js"
import { expandResult, rangeResult, readScopedEntries, recentResult, renderRecallRecord, resolveRecallOperation, searchRowFilter, type ScopedEntries } from "./recall-reads.js"
import { projectRecall } from "./project-recall.js"
import type { TranscriptSearchSession } from "./transcript-search.js"

interface RecallDeps {
  store: AsyncEventStateReadSurface
  index: ConversationSearchIndex
  /** The caller's own conversation. */
  conversationId: string
  /** The project's sessions, as transcript search reads them. A caller whose conversation belongs to a root chat may
   *  read the other root chats; any other caller reads only its own conversation (PI-AGENT-145). */
  sessions: () => Promise<readonly TranscriptSearchSession[]>
}

/** Recall for the agent of one conversation. Every call reads at one captured position: a read of the caller's own
 *  conversation, or of another root chat, folds that one conversation; a search reads the index; a project search
 *  folds the chats that its ranked rows reach, and a list folds none. */
export function createConversationRecall(deps: RecallDeps): RecallPort {
  return async (input: RecallInput): Promise<RecallResult> => {
    const operation = resolveRecallOperation(input)
    if ("refusal" in operation) return { hits: [], refusal: operation.refusal }
    const upperPosition = await deps.store.capturePosition()
    if (operation.kind === "list" || input.scope === "project" || input.conversation !== undefined) {
      return projectRecall(deps, input, operation, upperPosition)
    }
    const scope = input.scope
    const scoped = await readScopedEntries(deps.store, deps.conversationId, scope, upperPosition)
    if (operation.kind === "read") {
      return input.from === undefined
        ? expandResult(scoped, input.expand ?? [], input.offset ?? 0, input.limit ?? RECALL_READ_DEFAULT_LIMIT)
        : rangeResult(scoped, input.from, input.count ?? RECALL_RANGE_DEFAULT_COUNT, input.limit)
    }
    if (operation.kind === "recent") return recentResult(scoped)

    const page = Math.max(1, input.page ?? 1)
    const match = buildFtsMatch(operation.query, { all: input.match === "all" })
    if (match.length === 0) return { hits: [], totalMatches: 0 }
    const db = await deps.index.through(upperPosition)
    const searchQuery: RecallSearchQuery = {
      upperPosition,
      conversationId: deps.conversationId,
      match,
      ...(scope === "lineage" ? { entryIds: new Set(scoped.indexById.keys()) } : {}),
      ...await searchRowFilter(db, deps.store, input, { match, conversationIds: new Set([deps.conversationId]), upperPosition }),
      limit: RECALL_PAGE_SIZE + 1,
      offset: (page - 1) * RECALL_PAGE_SIZE,
    }
    const hits = searchConversationRecall(db, searchQuery)
    const rendered = hits.map((hit) => toRecallHit(hit, scoped, {
      conversationId: deps.conversationId,
      page,
      limit: searchQuery.limit,
    }))
    // totalMatches is the TRUE in-scope match count from a scoped COUNT query,
    // not rendered.length: the latter is capped by the per-page fetch limit and
    // would grow each page, so the tool's "N total" / totalPages would be wrong.
    return {
      hits: rendered.slice(0, RECALL_PAGE_SIZE),
      totalMatches: countConversationRecall(db, searchQuery),
    }
  }
}

interface RecallMappingContext {
  conversationId: string
  page: number
  limit: number
}

function toRecallHit(hit: RecallSearchHit, scoped: ScopedEntries, context: RecallMappingContext): RecallHit {
  const index = scoped.indexById.get(hit.entryId)
  const entry = scoped.entryById.get(hit.entryId)
  if (index === undefined || entry === undefined) {
    throw new Error(`recall: selected FTS hit did not map exactly once (conversation=${context.conversationId}, entry=${hit.entryId}, page=${context.page}, limit=${context.limit}, availableReadPositions=${scoped.ordered.length})`)
  }
  return { ...renderRecallRecord(entry, index), snippet: hit.snippet }
}
