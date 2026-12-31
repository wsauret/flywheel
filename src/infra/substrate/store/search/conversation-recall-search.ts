import type { Database } from "bun:sqlite"
import { CONVERSATION_FTS_TABLE, type TranscriptSpeaker } from "../conversation-fts.js"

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
/** The characters of a recall snippet. An agent picks the entry to open from it, or answers from it: in a replay of
 *  316 agent searches over 99 questions, the first ten hits stated the answer for 60 questions with FTS5's 32-token
 *  snippet, 71 with its 64-token maximum, 81 with this window, and 85 with twice this window. */
const RECALL_SNIPPET_CHARS = 1_000
/** The most characters that a recall snippet grows at each end to keep a word whole. */
const RECALL_SNIPPET_WORD_CHARS = 40

export interface RecallSearchHit {
  entryId: string
  entryKind: string
  role: string
  snippet: string
  /** BM25 rank from FTS5; lower (more negative) is more relevant. */
  rank: number
}

/** Row filters that every recall search may add: the index roles to keep, and the rows that a date bound keeps, as a
 *  rowid window and the rows inside it that the bound still leaves out. An absent field filters nothing. */
export interface RecallRowFilter {
  /** Index roles: user, assistant, tool_result, compaction, branch_summary. */
  roles?: readonly string[]
  /** Inclusive lowest rowid. */
  rowidFloor?: number
  /** Exclusive highest rowid. */
  rowidCeiling?: number
  /** Rows of the window to leave out. */
  excludedRowids?: readonly number[]
}

export interface RecallSearchQuery extends RecallRowFilter {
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

/** One entry that a person's search found and the transcript shows. */
interface TranscriptIndexHit {
  conversationId: string
  /** The chat entry or tool use that names the row to open. */
  anchorId: string
  speaker: TranscriptSpeaker
  snippet: string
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

/** Ranked hits across one or every conversation, only of entries that the
 *  transcript shows. A tool result lands on its tool use, not on the result
 *  entry. Keep that anchor out of the snippet. */
export function searchTranscriptIndex(db: Database, query: TranscriptIndexQuery): TranscriptIndexHit[] {
  const scope = buildConversationsPredicate(query.conversationIds)
  if (!scope) return []
  const sql = `
    select conversation_id as conversationId, anchor_id as anchorId, speaker,
      snippet(${CONVERSATION_FTS_TABLE}, 0, '\uE000', '\uE001', '...', 32) as snippet
    from ${CONVERSATION_FTS_TABLE}
    where content match $match${scope.clause} and speaker is not null and source_position <= $upperPosition
    order by bm25(${CONVERSATION_FTS_TABLE})
    limit $limit offset $offset
  `
  return db.query<TranscriptIndexHit, [SqlParameters]>(sql)
    .all({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition, $limit: query.limit, $offset: query.offset ?? 0 })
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

/** A conversation that ranked, with a snippet of its best message and the entry or tool use that names its row. */
export interface RankedConversation {
  conversationId: string
  anchorId: string
  snippet: string
}

/** The conversations whose messages best match, best first, each with its best hit: only the person's and the
 *  model's messages that the transcript shows rank, never tool results, summaries, or runtime messages. A conversation ranks by the BM25 rank of its best message
 *  alone, so a long conversation gains nothing from many weak hits. FTS5 refuses bm25() under an aggregate, so the
 *  grouping happens here: the hits stream in rank order and stop at the `limit`-th conversation. The ranked query
 *  selects the rowid alone, because a column that a filter or the sort reads is read for every hit, and a common word
 *  in a large project matches about 500,000 rows (22 s to filter in SQL, about 1 s to rank). Only the newest
 *  `CONVERSATION_RANK_MATCH_CAP` matches rank, and only the hits that the stream reaches read their columns. An
 *  answered hit's snippet comes from its content (`conversationSnippet`): FTS5 builds a snippet only under a MATCH,
 *  and that MATCH ran again per answered hit, which took 50 ms to 3 s each. */
export function rankConversationsByBestMessage(db: Database, query: ConversationRankQuery): RankedConversation[] {
  const best = new Map<string, { readonly rowid: number; readonly anchorId: string }>()
  // Only the words that the transcript shows, never the whole text that an agent recalls.
  const match = `content : (${query.match})`
  for (const row of rankedRecallRows(db, { ...query, match, rowidFloor: newestMatchesFloor(db, match) })) {
    if (best.has(row.conversationId) || row.anchorId === null || (row.speaker !== "user" && row.speaker !== "assistant")) continue
    best.set(row.conversationId, { rowid: row.rowid, anchorId: row.anchorId })
    if (best.size === query.limit) break
  }
  return [...best].flatMap(([conversationId, { rowid, anchorId }]) => {
    const found = bestMessageSnippet(db, rowid, query, "person")
    return found ? [{ conversationId, anchorId, snippet: found.snippet }] : []
  })
}

/** The lowest rowid of the newest `CONVERSATION_RANK_MATCH_CAP` matches, which a conversation ranking orders. */
export function newestMatchesFloor(db: Database, match: string): number {
  return db.query<{ rowid: number }, [SqlParameters]>(
    `select rowid from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match $match order by rowid desc limit 1 offset $offset`,
  ).get({ $match: match, $offset: CONVERSATION_RANK_MATCH_CAP - 1 })?.rowid ?? 0
}

/** The entry of a ranked conversation's best message and its short snippet (`conversationSnippet`), or undefined when
 *  a session deletion removed the row since it ranked. A person gets the words that the transcript shows, and an agent
 *  the whole text. */
export function bestMessageSnippet(db: Database, rowid: number, { terms, lastTermIsPrefix }: Pick<ConversationRankQuery, "terms" | "lastTermIsPrefix">, reader: "person" | "agent"): { entryId: string; snippet: string } | undefined {
  const row = db.query<{ entry_id: string; content: string }, [SqlParameters]>(
    `select entry_id, ${reader === "person" ? "content" : "coalesce(whole_text, content) as content"} from ${CONVERSATION_FTS_TABLE} where rowid = $rowid`,
  ).get({ $rowid: rowid })
  return row ? { entryId: row.entry_id, snippet: conversationSnippet(row.content, terms, lastTermIsPrefix) } : undefined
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
    where content match $match${scope.clause} and speaker is not null and source_position <= $upperPosition
  `
  const row = db.query<{ total: number }, [SqlParameters]>(sql).get({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition })
  return row?.total ?? 0
}

function rowFilterPredicate(filter: RecallRowFilter): ScopePredicate {
  const params: SqlParameters = {}
  let clause = ""
  if (filter.roles) {
    for (const [i, role] of filter.roles.entries()) params[`$r${i}`] = role
    clause += ` and role in (${filter.roles.map((_, i) => `$r${i}`).join(", ")})`
  }
  if (filter.rowidFloor !== undefined) {
    params.$rowidFloor = filter.rowidFloor
    clause += " and rowid >= $rowidFloor"
  }
  if (filter.rowidCeiling !== undefined) {
    params.$rowidCeiling = filter.rowidCeiling
    clause += " and rowid < $rowidCeiling"
  }
  if (filter.excludedRowids && filter.excludedRowids.length > 0) {
    for (const [i, rowid] of filter.excludedRowids.entries()) params[`$x${i}`] = rowid
    clause += ` and rowid not in (${filter.excludedRowids.map((_, i) => `$x${i}`).join(", ")})`
  }
  return { clause, params }
}

function buildScopePredicate(query: RecallSearchQuery): ScopePredicate | null {
  const filter = rowFilterPredicate(query)
  const params: SqlParameters = { ...filter.params, $conversationId: query.conversationId }
  if (!query.entryIds) {
    return { clause: ` and conversation_id = $conversationId${filter.clause}`, params }
  }
  const ids = [...query.entryIds]
  if (ids.length === 0) return null
  const placeholders = ids.map((_, i) => `$e${i}`).join(", ")
  for (const [i, id] of ids.entries()) params[`$e${i}`] = id
  return { clause: ` and conversation_id = $conversationId and entry_id in (${placeholders})${filter.clause}`, params }
}

export function searchConversationRecall(db: Database, query: RecallSearchQuery): RecallSearchHit[] {
  // Named params throughout, matching the whole codebase (search/event-store-search.ts).
  // The lineage allowlist is pushed INTO the SQL so FTS5 ranks only in-scope
  // rows and `limit` cuts the in-scope top-K - a JS post-filter would drop
  // in-scope hits that ranked below the cut.
  const scope = buildScopePredicate(query)
  if (!scope) return []
  const sql = `
    select rowid, entry_id, entry_kind, role, bm25(${CONVERSATION_FTS_TABLE}) as rank
    from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match${scope.clause} and source_position <= $upperPosition
    order by rank
    limit $limit offset $offset
  `
  return db.query<Omit<RecallSearchSqlRow, "snippet"> & { rowid: number }, [SqlParameters]>(sql)
    .all({ ...scope.params, $match: query.match, $upperPosition: query.upperPosition, $limit: query.limit, $offset: query.offset ?? 0 })
    .map((r) => ({ entryId: r.entry_id, entryKind: r.entry_kind, role: r.role, snippet: recallSnippet(db, query.match, r.rowid), rank: r.rank }))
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

/** Which rows `rankedRecallRows` streams. */
export interface RankedRecallQuery extends RecallRowFilter {
  upperPosition: number
  /** FTS5 MATCH expression, built by the caller with buildFtsMatch. */
  match: string
  /** The conversations whose rows may stream. */
  conversationIds: ReadonlySet<string>
}

/** One index row of a ranked stream. */
export interface RankedRecallRow {
  rowid: number
  conversationId: string
  entryId: string
  role: string
  sourcePosition: number
  /** Whose words the transcript shows the entry as, and what names its row; null when the transcript hides it. */
  speaker: TranscriptSpeaker | null
  anchorId: string | null
}

/** The rows that match `query`, best first, one at a time, so a caller can admit each one and stop. The ranked query
 *  selects the rowid alone under FTS5's own `order by rank`: a column that a filter, the sort, or snippet() reads is
 *  read for every match before the first row returns (1.2 to 12.9 s for a project search on a large index, against
 *  0.25 to 2 s this way). Each streamed row reads its columns by rowid, and the caller builds a snippet only for the
 *  rows it answers (`recallSnippet`). The ranked statement is prepared for this stream alone, so a caller may await
 *  between rows while other searches use the same connection.
 *  @yields {RankedRecallRow} Each row that passes the conversation, role, position, and excluded-row filters, best
 *  first. */
export function* rankedRecallRows(db: Database, query: RankedRecallQuery): Generator<RankedRecallRow, void, undefined> {
  if (query.conversationIds.size === 0) return
  const window = rowFilterPredicate({ ...(query.rowidFloor === undefined ? {} : { rowidFloor: query.rowidFloor }), ...(query.rowidCeiling === undefined ? {} : { rowidCeiling: query.rowidCeiling }) })
  const ranked = db.prepare<{ rowid: number }, [SqlParameters]>(
    `select rowid from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match $match${window.clause} order by rank`,
  )
  const columns = db.query<{ conversation_id: string; entry_id: string; role: string; source_position: number; speaker: TranscriptSpeaker | null; anchor_id: string | null }, [SqlParameters]>(
    `select conversation_id, entry_id, role, source_position, speaker, anchor_id from ${CONVERSATION_FTS_TABLE} where rowid = $rowid`,
  )
  const roles = query.roles ? new Set(query.roles) : undefined
  const excluded = new Set(query.excludedRowids)
  try {
    for (const { rowid } of ranked.iterate({ ...window.params, $match: query.match })) {
      if (excluded.has(rowid)) continue
      const row = columns.get({ $rowid: rowid })
      if (row === null || row.source_position > query.upperPosition || !query.conversationIds.has(row.conversation_id)) continue
      if (roles && !roles.has(row.role)) continue
      yield { rowid, conversationId: row.conversation_id, entryId: row.entry_id, role: row.role, sourcePosition: row.source_position, speaker: row.speaker, anchorId: row.anchor_id }
    }
  } finally {
    ranked.finalize()
  }
}

/** About `RECALL_SNIPPET_CHARS` characters of one matched row, around the part that holds the most different matched
 *  words, with each match in brackets and "..." where the text goes on. */
export function recallSnippet(db: Database, match: string, rowid: number): string {
  const marked = db.query<{ marked: string }, [SqlParameters]>(
    `select coalesce('[' || highlight(${CONVERSATION_FTS_TABLE}, 1, '\uE000', '\uE001') || '] ', '')
      || coalesce(highlight(${CONVERSATION_FTS_TABLE}, 2, '\uE000', '\uE001'), highlight(${CONVERSATION_FTS_TABLE}, 0, '\uE000', '\uE001')) as marked
      from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match $match and rowid = $rowid`,
  ).get({ $match: match, $rowid: rowid })?.marked ?? ""
  const matches = [...marked.matchAll(/\uE000([^\uE001]*)\uE001/g)].map((found) => ({ word: found[1]?.toLowerCase(), start: found.index, end: found.index + found[0].length }))
  let densest = { words: 0, start: 0, end: 0 }
  for (const [first, { start }] of matches.entries()) {
    const words = new Set<string | undefined>()
    let end = start
    for (let next = first; next < matches.length; next++) {
      // SAFETY: next is bounded by matches.length.
      const found = matches[next]!
      if (found.end - start > RECALL_SNIPPET_CHARS) break
      words.add(found.word)
      end = found.end
    }
    if (words.size > densest.words) densest = { words: words.size, start, end }
  }
  const centered = Math.floor((densest.start + densest.end - RECALL_SNIPPET_CHARS) / 2)
  const from = Math.max(0, Math.min(centered, marked.length - RECALL_SNIPPET_CHARS))
  const to = Math.min(marked.length, from + RECALL_SNIPPET_CHARS)
  const start = from - (/\S*$/.exec(marked.slice(Math.max(0, from - RECALL_SNIPPET_WORD_CHARS), from))?.[0].length ?? 0)
  const end = to + (/^\S*/.exec(marked.slice(to, to + RECALL_SNIPPET_WORD_CHARS))?.[0].length ?? 0)
  // Text without spaces can still be cut inside a surrogate pair.
  const text = marked.slice(start, end).toWellFormed().replaceAll("\uE000", "[").replaceAll("\uE001", "]")
  return `${start > 0 ? "..." : ""}${text}${end < marked.length ? "..." : ""}`
}

/** True when the fact that wrote `rowid` also wrote a compaction before it. The rows of one fact take consecutive
 *  rowids in entry order, so this walks back from `rowid` while the position stays `sourcePosition`. */
export function followsCompactionInFact(db: Database, rowid: number, sourcePosition: number): boolean {
  const earlier = db.query<{ entry_kind: string; source_position: number }, [SqlParameters]>(
    `select entry_kind, source_position from ${CONVERSATION_FTS_TABLE} where rowid < $rowid order by rowid desc`,
  )
  for (const row of earlier.iterate({ $rowid: rowid })) {
    if (row.source_position !== sourcePosition) return false
    if (row.entry_kind === "compaction") return true
  }
  return false
}

/** The rows of `conversationIds` that match inside the rowid ranges `[from, to)`, with the position of the fact that
 *  wrote each: the rows near a date bound whose fact time decides them. */
export function matchingRowsBetween(
  db: Database,
  query: { readonly match: string; readonly conversationIds: ReadonlySet<string>; readonly upperPosition: number; readonly ranges: readonly { readonly from: number; readonly to: number }[] },
): { rowid: number; sourcePosition: number }[] {
  const scope = buildConversationsPredicate(query.conversationIds)
  if (!scope) return []
  const rows = db.query<{ rowid: number; source_position: number }, [SqlParameters]>(`
    select rowid, source_position from ${CONVERSATION_FTS_TABLE}
    where ${CONVERSATION_FTS_TABLE} match $match and rowid >= $from and rowid < $to${scope.clause} and source_position <= $upperPosition
  `)
  return query.ranges.flatMap(({ from, to }) => from >= to ? [] : rows.all({ ...scope.params, $match: query.match, $from: from, $to: to, $upperPosition: query.upperPosition })
    .map((row) => ({ rowid: row.rowid, sourcePosition: row.source_position })))
}

/** The first index row at or after `rowid`, with the primary position of the fact that wrote it, or null past the
 *  last row. A date bound binary-searches rowids with it, because rowids follow primary positions. */
export function indexRowAtOrAfter(db: Database, rowid: number): { rowid: number; sourcePosition: number } | null {
  const row = db.query<{ rowid: number; source_position: number }, [SqlParameters]>(
    `select rowid, source_position from ${CONVERSATION_FTS_TABLE} where rowid >= $rowid order by rowid limit 1`,
  ).get({ $rowid: rowid })
  return row ? { rowid: row.rowid, sourcePosition: row.source_position } : null
}

/** One past the highest index rowid, or 1 for an empty index. */
export function indexRowidEnd(db: Database): number {
  return (db.query<{ last: number | null }, []>(`select max(rowid) as last from ${CONVERSATION_FTS_TABLE}`).get()?.last ?? 0) + 1
}

/** The fewest letters or digits of the word being typed for it to match as a prefix while the person types. FTS5
 *  merges the index terms that a prefix names, and a 3-letter prefix names so many that a search takes about a
 *  second ("pro"* 1.2 s, "the"* 0.8 s, against 0.1 s for the word "the" alone), so a shorter word matches as itself. */
const TYPING_PREFIX_MIN = 4

/** True when the word being typed in `query`, its last run of letters and digits, matches as a prefix in a search
 *  that runs while the person types (`buildFtsMatch` with `typing`). */
export function typedWordIsPrefix(query: string): boolean {
  const last = query.split(/[^\p{L}\p{N}]+/u).findLast((run) => run.length > 0)
  return last !== undefined && last.length >= TYPING_PREFIX_MIN
}

/** FTS5 MATCH contract: split the query on whitespace and OR-join each word as
 *  an FTS5 string literal, with every `"` doubled. FTS5 runs a string literal
 *  through the table tokenizer (`porter unicode61`) as a phrase, so a word that
 *  holds punctuation matches the content it names: "3.11" matches the terms
 *  3 + 11, "feature-flag" matches feature + flag, and an operator word such as
 *  OR is a plain term. Punctuation and operator words thus cannot make the
 *  result an FTS5 syntax error. A blank
 *  query yields an empty string, which FTS5 rejects, so a caller must not
 *  search with it. With `all`, the words are AND-joined, so a hit holds every
 *  word, and a word without a letter or digit is dropped, because its empty
 *  phrase would match nothing. With `typing`, for a search that runs while the
 *  person types, the words are AND-joined as with `all`, and the last word is
 *  an FTS5 prefix query (`"zanzi"*`) when `typedWordIsPrefix`, so it matches
 *  the word being typed; a complete word still matches itself. */
export function buildFtsMatch(query: string, options: { readonly typing?: boolean; readonly all?: boolean } = {}): string {
  const typing = options.typing === true
  const all = typing || options.all === true
  const words = query.split(/\s+/).filter((word) => all ? /[\p{L}\p{N}]/u.test(word) : word.length > 0)
  const prefix = typing && typedWordIsPrefix(query)
  return words
    .map((word, index) => `"${word.replace(/"/g, '""')}"${prefix && index === words.length - 1 ? "*" : ""}`)
    .join(all ? " AND " : " OR ")
}
