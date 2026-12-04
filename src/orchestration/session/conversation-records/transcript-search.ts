import type { Database } from "bun:sqlite"
import type { ConversationSearchIndex } from "../../../infra/substrate/store/conversation-fts.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"

import { buildFtsMatch, countTranscriptIndex, indexedToolUseId, rankConversationsByBestMessage, searchTranscriptIndex, typedWordIsPrefix, type TranscriptIndexHit } from "../../../infra/substrate/store/conversation-recall-search.js"
import type { ChatSearchRequest, ChatSearchResult, FoundChat, TranscriptSearchHit, TranscriptSearchRequest, TranscriptSearchResult } from "../../../protocol/transcript/transcript-protocol-types.js"
import type { ReplayedSession } from "../metadata/schemas.js"
import { contentSearchable } from "../../../protocol/client/chat/search/chat-content-search.js"
import { describeChats } from "./chat-descriptions.js"

/** Transcript search for people, over the same index the agent's recall tool
 *  reads: every committed chat entry of every session in the project, kept
 *  current on the one writer seam. A hit names the session and the entry
 *  that produced its block, so a client can open the transcript there. */

const TRANSCRIPT_SEARCH_PAGE_SIZE = 20
/** The most chats that one chat search answers: one screen of a session list. */
const CHAT_SEARCH_LIMIT = 20

export interface TranscriptSearchService {
  search(request: TranscriptSearchRequest): Promise<TranscriptSearchResult>
  /** The root chats with a message that holds every keyword of the request (`rankConversationsByBestMessage`), each
   *  with the time of its newest entry, and an excerpt of where it stands. Work is bounded by the answer: one
   *  index catch-up, one ranked query, and two reads of the newest facts of the answered chats; an answered chat with
   *  no checkpoint and no final message in its newest batches pages back through its own history to its newest one.
   *  A query that is not `contentSearchable` only brings the index current and answers no chats, so a client sends
   *  one as its session list opens. Once `signal` aborts, the search stops at its next stage and rejects with the
   *  abort; a stage that runs finishes first, because SQLite here cannot stop a statement that runs. */
  findChats(request: ChatSearchRequest, signal?: AbortSignal): Promise<ChatSearchResult>
}

/** A session of the metadata catalog as a search reads it. */
export interface TranscriptSearchSession {
  readonly id: string
  readonly conversationId: string
  readonly name?: string
  readonly kind: ReplayedSession["kind"]
  readonly createdAt?: string
  /** ISO time of its newest metadata change, such as a turn's lifecycle change. */
  readonly lastUpdated: string
}

interface TranscriptSearchDeps {
  readonly index: Pick<ConversationSearchIndex, "through">
  readonly source: AsyncEventStateReadSurface
  /** The project's sessions, read per search so a session created since the
   *  last one is searchable at once. */
  readonly sessions: () => Promise<readonly TranscriptSearchSession[]>
}

/** The sessions of a metadata catalog that a search reads: every session with a conversation. */
export function searchableSessions(sessions: readonly { readonly id: string; readonly data: ReplayedSession }[]): TranscriptSearchSession[] {
  return sessions.flatMap(({ id, data }) => data.kind !== "workflow"
    ? [{
      id, conversationId: data.conversationId, kind: data.kind, lastUpdated: data.lastUpdated,
      ...(data.name === undefined ? {} : { name: data.name }),
      ...(data.createdAt === undefined ? {} : { createdAt: data.createdAt }),
    }]
    : [])
}

function hitRole(role: string): TranscriptSearchHit["role"] {
  if (role === "user" || role === "assistant") return role
  if (role === "tool_result") return "tool"
  return "summary"
}

export function createTranscriptSearch(deps: TranscriptSearchDeps): TranscriptSearchService {
  const empty = (page: number): TranscriptSearchResult => ({ hits: [], total: 0, page, pageSize: TRANSCRIPT_SEARCH_PAGE_SIZE })

  async function search(request: TranscriptSearchRequest): Promise<TranscriptSearchResult> {
    const page = Math.max(1, Math.floor(request.page))
    const match = buildFtsMatch(request.query)
    if (match.length === 0) return empty(page)
    const upperPosition = await deps.source.capturePosition()
    const sessions = (await deps.sessions()).filter((row) => row.conversationId !== undefined)
    const byConversation = new Map(sessions.map((row) => [row.conversationId, row]))
    let conversationIds: ReadonlySet<string> | undefined
    if (request.sessionId !== undefined) {
      const conversationId = sessions.find((row) => row.id === request.sessionId)?.conversationId
      if (conversationId === undefined) return empty(page)
      conversationIds = new Set([conversationId])
    }
    const connection = await deps.index.through(upperPosition)
    const query = { upperPosition, match, ...(conversationIds ? { conversationIds } : {}), limit: TRANSCRIPT_SEARCH_PAGE_SIZE, offset: (page - 1) * TRANSCRIPT_SEARCH_PAGE_SIZE }
    const hits = searchTranscriptIndex(connection, query).flatMap((hit): TranscriptSearchHit[] => {
      const session = byConversation.get(hit.conversationId)
      // A conversation no session lists is one being deleted or a child the
      // catalog does not carry; nothing a person can open.
      if (!session) return []
      return [{
        sessionId: session.id,
        ...(session.name === undefined ? {} : { sessionTitle: session.name }),
        entryId: anchorEntryId(connection, hit),
        role: hitRole(hit.role),
        snippet: hit.snippet,
      }]
    })
    return { hits, total: countTranscriptIndex(connection, query), page, pageSize: TRANSCRIPT_SEARCH_PAGE_SIZE }
  }

  async function findChats(request: ChatSearchRequest, signal?: AbortSignal): Promise<ChatSearchResult> {
    const upperPosition = await deps.source.capturePosition()
    if (!contentSearchable(request.query)) {
      await deps.index.through(upperPosition)
      return { chats: [] }
    }
    // The session list searches as the person types: every word must match, and the word being typed is a prefix
    // from its fourth letter.
    const match = buildFtsMatch(request.query, { typing: true })
    const excluded = new Set(request.exclude)
    // The catalog holds no deleted session, and every root chat, and only a root chat, has kind chat.
    const chats = new Map((await deps.sessions()).flatMap((row) => row.kind === "chat" && !excluded.has(row.id) ? [[row.conversationId, row] as const] : []))
    signal?.throwIfAborted()
    const connection = await deps.index.through(upperPosition)
    // The ranking holds the thread for up to a second. Searches that a person typed past queue behind it, and each
    // one's withdrawal is a message that arrives only once the thread yields to its event loop, so the search yields
    // to it once before it ranks.
    if (signal !== undefined) await new Promise((resolve) => { setImmediate(resolve) })
    signal?.throwIfAborted()
    const terms = request.query.split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 0)
    const found = rankConversationsByBestMessage(connection, { upperPosition, match, terms, lastTermIsPrefix: typedWordIsPrefix(request.query), conversationIds: new Set(chats.keys()), limit: CHAT_SEARCH_LIMIT })
      .flatMap((hit) => { const chat = chats.get(hit.conversationId); return chat ? [{ chat, entryId: hit.entryId, snippet: hit.snippet }] : [] })
    signal?.throwIfAborted()
    if (found.length === 0) return { chats: [] }
    const descriptions = await describeChats(deps.source, found.map(({ chat }) => chat), { checkpoints: true }, signal)
    return {
      chats: found.map(({ chat, entryId, snippet }, index): FoundChat => {
        // SAFETY: describeChats answers one description for each chat, in order.
        const { lastActivityAt, excerpt } = descriptions[index]!
        return { sessionId: chat.id, ...(lastActivityAt === undefined ? {} : { lastActivityAt }), entryId, snippet, ...(excerpt ? { excerpt } : {}) }
      }),
    }
  }

  return { search, findChats }
}

/** The id the transcript resolves to a block: the entry's own, except a tool
 *  result, whose block is the tool use it answers. */
function anchorEntryId(db: Database, hit: TranscriptIndexHit): string {
  if (hit.role !== "tool_result") return hit.entryId
  return indexedToolUseId(db, hit.conversationId, hit.entryId) ?? hit.entryId
}
