import type { Database } from "bun:sqlite"
import { CONVERSATION_FTS_TABLE } from "./conversation-fts.js"

/** The words of a ranked conversation's snippet. A session list shows it on one line, so the window stays short and
 *  `conversationSnippet` starts it `CONVERSATION_SNIPPET_LEAD` words before the first match; a 32-token window put a
 *  late match past the line's end. */
const CONVERSATION_SNIPPET_TOKENS = 10
/** The recency window of a conversation ranking: the most index matches, newest first, that it orders by BM25. FTS5
 *  computes bm25() for every row that it sorts, so a word as common as "the" or "test" (500,000 to 900,000 rows in a
 *  large project) took 1.2 to 2.5 s to rank. The window counts every match, tool results included, because the role
 *  of a row is not indexed and a filter on it read every match (1 to 19 s). At this size the queries a person uses to
 *  find a session, such as "provider auth" (154,000 matches in this project's own index), rank over all or nearly all
 *  history in under 700 ms; only common words reach the window and rank over their newest matches. The index assigns
 *  rowids in the order that it indexes entries, so the newest matches have the highest rowids. */
const CONVERSATION_RANK_MATCH_CAP = 150_000
/** The words of a ranked conversation's snippet before its first match. */
const CONVERSATION_SNIPPET_LEAD = 4

export interface RecallSearchHit {
  entryId: string
  entryKind: string
  role: string
  snippet: string
  /** BM25 rank from FTS5; lower (more negative) is more relevant. */
  rank: number
}

export interface RecallSearchQuery {
  /** Inclusive primary snapshot ceiling, shared by page and count. */
  upperPosition: number
  conversationId: string
  /** FTS5 MATCH expression that the caller built with buildFtsMatch (see its
   *  FTS5 MATCH contract); this module runs it as given. */
  match: string
  /** When set, restrict to these entry ids (the active-branch lineage scope).
   *  When undefined, search the whole conversation (scope:all). */
  entryIds?: ReadonlySet<string>
  /** Top-K to retrieve. The caller derives this from its page count; this
   *  module owns NO page-size magic number. */
  limit: number
  offset?: number
}

interface RecallSearchSqlRow {
  entry_id: string
  entry_kind: string
  role: string
  snippet: string
  rank: number
}

interface SqlParameters {
  [name: string]: string | number
}
// Builds the scope predicate (conversation + optional lineage allowlist) shared
// by the page-window search and the total-count query, so both range over
// exactly the same rows - the count is the true total the search would page
// through, never a per-page-capped approximation.
interface ScopePredicate {
  clause: string
  params: SqlParameters
}

/** One hit from the whole index, with the conversation it came from. */
export interface TranscriptIndexHit extends RecallSearchHit {
  conversationId: string
}

export interface TranscriptIndexQuery {
  upperPosition: number
  /** FTS5 MATCH expression, built by the caller as for recall. */
  match: string
  /** The conversations to search; undefined searches every conversation in
   *  the store, which is every session of the project. */
  conversationIds?: ReadonlySet<string>
  limit: number
  offset?: number
}

function buildConversationsPredicate(conversationIds: ReadonlySet<string> | undefined): ScopePredicate | null {
  if (!conversationIds) return { clause: "", params: {} }
  const ids = [...conversationIds]
  if (ids.length === 0) return null
  const params: SqlParameters = {}
  for (const [i, id] of ids.entries()) params[`$c${i}`] = id
  return { clause: ` and conversation_id in (${ids.map((_, i) => `$c${i}`).join(", ")})`, params }
}

/** Ranked hits across one or every conversation: the same MATCH, ranking,
 *  and snippet as recall, scoped by conversation rather than by lineage. */
export function searchTranscriptIndex(db: Database, query: TranscriptIndexQuery): TranscriptIndexHit[] {
  const scope = buildConversationsPredicate(query.conversationIds)
  if (!scope) return []
  const sql = `
    select conversation_id, entry_id, entry_kind, role,
      snippet(${CONVERSATION_FTS_TABLE}, 0, '[', ']', '...', 32) as snippet,
      bm25(${CONVERSATION_FTS_TABLE}) as rank
    from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match${scope.clause} and source_position <= $upperPosition
    order by rank
    limit $limit offset $offset
  `
  return db.query<RecallSearchSqlRow & { conversation_id: string }, [SqlParameters]>(sql)
    .all({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition, $limit: query.limit, $offset: query.offset ?? 0 })
    .map((r) => ({ conversationId: r.conversation_id, entryId: r.entry_id, entryKind: r.entry_kind, role: r.role, snippet: r.snippet, rank: r.rank }))
}

/** Which conversations to rank and how many to answer. */
export interface ConversationRankQuery {
  upperPosition: number
  /** FTS5 MATCH expression, built by the caller as for recall. */
  match: string
  /** The words of the query that the snippet marks, as the index splits them, in query order. */
  terms: readonly string[]
  /** True when the last of `terms` matched as a prefix, as the word being typed does. */
  lastTermIsPrefix: boolean
  /** The conversations that may rank; a hit in any other is dropped. */
  conversationIds: ReadonlySet<string>
  limit: number
}

/** A conversation that ranked, with the entry of its best message and a snippet of it. */
export interface RankedConversation {
  conversationId: string
  entryId: string
  snippet: string
}

/** The conversations whose messages best match, best first, each with its best hit: only the person's and the
 *  model's messages rank, never tool results or summaries. A conversation ranks by the BM25 rank of its best message
 *  alone, so a long conversation gains nothing from many weak hits. FTS5 refuses bm25() under an aggregate, so the
 *  grouping happens here: the hits stream in rank order and stop at the `limit`-th conversation. The ranked query
 *  selects the rowid alone, because a column that a filter or the sort reads is read for every hit, and a common word
 *  in a large project matches about 500,000 rows (22 s to filter in SQL, about 1 s to rank). Only the newest
 *  `CONVERSATION_RANK_MATCH_CAP` matches rank, and only the hits that the stream reaches read their columns. An
 *  answered hit's snippet comes from its content (`conversationSnippet`): FTS5 builds a snippet only under a MATCH,
 *  and that MATCH ran again per answered hit, which took 50 ms to 3 s each. */
export function rankConversationsByBestMessage(db: Database, query: ConversationRankQuery): RankedConversation[] {
  const floor = db.query<{ rowid: number }, [SqlParameters]>(
    `select rowid from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match $match order by rowid desc limit 1 offset $offset`,
  ).get({ $match: query.match, $offset: CONVERSATION_RANK_MATCH_CAP - 1 })?.rowid ?? 0
  const ranked = db.query<{ rowid: number }, [SqlParameters]>(
    `select rowid from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match $match and rowid >= $floor order by rank`,
  )
  const columns = db.query<{ conversation_id: string; role: string; source_position: number }, [SqlParameters]>(
    `select conversation_id, role, source_position from ${CONVERSATION_FTS_TABLE} where rowid = $rowid`,
  )
  const best = new Map<string, number>()
  for (const { rowid } of ranked.iterate({ $match: query.match, $floor: floor })) {
    const row = columns.get({ $rowid: rowid })
    if (row === null || (row.role !== "user" && row.role !== "assistant") || row.source_position > query.upperPosition) continue
    if (!query.conversationIds.has(row.conversation_id) || best.has(row.conversation_id)) continue
    best.set(row.conversation_id, rowid)
    if (best.size === query.limit) break
  }
  const answered = db.query<{ entry_id: string; content: string }, [SqlParameters]>(
    `select entry_id, content from ${CONVERSATION_FTS_TABLE} where rowid = $rowid`,
  )
  return [...best].flatMap(([conversationId, rowid]) => {
    const row = answered.get({ $rowid: rowid })
    return row ? [{ conversationId, entryId: row.entry_id, snippet: conversationSnippet(row.content, query.terms, query.lastTermIsPrefix) }] : []
  })
}

/** About `CONVERSATION_SNIPPET_TOKENS` words of `content` from a little before its first match of `terms`, with each
 *  match in brackets, as FTS5 marks its own snippets, and "..." where the text goes on. A word is a run of letters and
 *  digits, as the index's tokenizer splits them. A word matches a term as the index does: by its stem, and, for a last
 *  term that matched as a prefix, also when it starts with the term or its stem starts with the term's stem. */
function conversationSnippet(content: string, terms: readonly string[], lastTermIsPrefix: boolean): string {
  const words = [...content.matchAll(/[\p{L}\p{N}]+/gu)]
  const wanted = terms.map((term, index) => ({ lower: term.toLowerCase(), stem: snippetStem(term), prefix: lastTermIsPrefix && index === terms.length - 1 }))
  const matches = (word: string): boolean => {
    const lower = word.toLowerCase()
    const stem = snippetStem(word)
    return wanted.some((term) => stem === term.stem || term.prefix && (lower.startsWith(term.lower) || stem.startsWith(term.stem)))
  }
  const first = Math.max(0, words.findIndex((word) => matches(word[0])))
  const start = Math.max(0, first - CONVERSATION_SNIPPET_LEAD)
  const end = Math.min(words.length, start + CONVERSATION_SNIPPET_TOKENS)
  if (end === 0) return ""
  let text = ""
  let at = words[start]?.index ?? 0
  let open = false
  for (const word of words.slice(start, end)) {
    const between = content.slice(at, word.index)
    const match = matches(word[0])
    // Matched words that only punctuation separates, such as "dim_land", share one bracket, as a phrase does in FTS5.
    if (open && (!match || /\s/.test(between))) { text += "]"; open = false }
    text += between + (match && !open ? "[" : "") + word[0]
    open = match
    at = word.index + word[0].length
  }
  const flat = `${text}${open ? "]" : ""}`.replace(/\s+/g, " ")
  return `${start > 0 ? "..." : ""}${flat}${end < words.length ? "..." : ""}`
}

/** A rough stem of a word for snippet marks: the index's porter stemmer is in SQLite, so this trims the usual English
 *  suffixes, such that "searches" and "search", "running" and "run", and "provides" and "provide" share one stem. A
 *  stem keeps at least three letters. */
function snippetStem(word: string): string {
  let stem = word.toLowerCase()
  const suffix = ["ies", "ing", "es", "ed", "s"].find((ending) => stem.endsWith(ending) && !stem.endsWith("ss") && stem.length - ending.length >= 3)
  if (suffix !== undefined) {
    stem = suffix === "ies" ? `${stem.slice(0, -3)}y` : stem.slice(0, -suffix.length)
    // "running" -> "runn" -> "run"
    if ((suffix === "ing" || suffix === "ed") && /([^aeiouslz])\1$/.test(stem)) stem = stem.slice(0, -1)
  }
  return stem.length > 3 && stem.endsWith("e") ? stem.slice(0, -1) : stem
}

export function countTranscriptIndex(db: Database, query: TranscriptIndexQuery): number {
  const scope = buildConversationsPredicate(query.conversationIds)
  if (!scope) return 0
  const sql = `
    select count(*) as total
    from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match${scope.clause} and source_position <= $upperPosition
  `
  const row = db.query<{ total: number }, [SqlParameters]>(sql).get({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition })
  return row?.total ?? 0
}

/** The tool use id a tool result row names: the index stores a result as
 *  `[toolUseId] text`, and the tool block a hit should land on is keyed by
 *  that id, not by the result entry's own. */
export function indexedToolUseId(db: Database, conversationId: string, entryId: string): string | undefined {
  const row = db.query<{ content: string }, [SqlParameters]>(
    `select content from ${CONVERSATION_FTS_TABLE} where conversation_id = $conversationId and entry_id = $entryId limit 1`,
  ).get({ $conversationId: conversationId, $entryId: entryId })
  return row?.content.match(/^\[([^\]]+)\]/)?.[1]
}

function buildScopePredicate(query: RecallSearchQuery): ScopePredicate | null {
  const params: SqlParameters = { $conversationId: query.conversationId }
  if (!query.entryIds) {
    return { clause: " and conversation_id = $conversationId", params }
  }
  const ids = [...query.entryIds]
  if (ids.length === 0) return null
  const placeholders = ids.map((_, i) => `$e${i}`).join(", ")
  for (const [i, id] of ids.entries()) params[`$e${i}`] = id
  return { clause: ` and conversation_id = $conversationId and entry_id in (${placeholders})`, params }
}

export function searchConversationRecall(db: Database, query: RecallSearchQuery): RecallSearchHit[] {
  // Named params throughout, matching the whole codebase (search/event-store-search.ts).
  // The lineage allowlist is pushed INTO the SQL so FTS5 ranks only in-scope
  // rows and `limit` cuts the in-scope top-K - a JS post-filter would drop
  // in-scope hits that ranked below the cut.
  const scope = buildScopePredicate(query)
  if (!scope) return []
  const sql = `
    select entry_id, entry_kind, role,
      snippet(${CONVERSATION_FTS_TABLE}, 0, '[', ']', '...', 32) as snippet,
      bm25(${CONVERSATION_FTS_TABLE}) as rank
    from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match${scope.clause} and source_position <= $upperPosition
    order by rank
    limit $limit offset $offset
  `
  return db.query<RecallSearchSqlRow, [SqlParameters]>(sql)
    .all({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition, $limit: query.limit, $offset: query.offset ?? 0 })
    .map((r) => ({ entryId: r.entry_id, entryKind: r.entry_kind, role: r.role, snippet: r.snippet, rank: r.rank }))
}

// True total number of in-scope matches, independent of any page window. The
// session layer reports this as totalMatches so "N total" and totalPages reflect
// the real match count rather than a fetch-limit-capped slice. Ranges over the
// SAME scope predicate as searchConversationRecall, so the count is exactly the
// number of rows the search would page through.
export function countConversationRecall(db: Database, query: RecallSearchQuery): number {
  const scope = buildScopePredicate(query)
  if (!scope) return 0
  const sql = `
    select count(*) as total
    from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match${scope.clause} and source_position <= $upperPosition
  `
  const row = db.query<{ total: number }, [SqlParameters]>(sql).get({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition })
  return row?.total ?? 0
}
