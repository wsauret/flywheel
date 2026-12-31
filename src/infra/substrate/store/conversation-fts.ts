import { Database } from "bun:sqlite"
import { basename, dirname, resolve } from "node:path"
import { mkdirSync } from "node:fs"

import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "./event-store-types.js"
import { InvariantViolation } from "../../guards/invariant.js"
import { createOrderedLane, type OrderedLane } from "../../async/ordered-lane.js"
import { isRecord } from "../../guards/record.js"
import { referencePartReference, resolveToolContentReference, type ContentResolver } from "../runtime-facts/tool-content.js"
import { admitPrivateDatabaseFiles, ensurePrivateDirectoryUnder, ensurePrivateFile } from "../../platform/files/private-path.js"
import { applySqliteDurabilityPragmas } from "../../platform/files/sqlite-durability.js"
import { DebugLog } from "../../diagnostics/debug-log.js"
import { getToolDisplay, isHiddenFromTranscript } from "../output/tools/tool-display-registry.js"
import { shownUserMessage } from "../output/user-message-visibility.js"

/** Agent recall searches the message, its tool identifier, and the whole text
 *  of an entry whose row shows only a part of it. A person's search reads only
 *  `content` and uses the identifier to land on the tool. */
export const CONVERSATION_FTS_TABLE = "conversation_recall_fts"

/** Maps each FTS row to the session whose fact produced it, so a deletion
 *  tombstone can remove rows indexed before the session was deleted. */
const SESSION_ROWS_TABLE = "conversation_index_session_rows"

/** The calls that the transcript hides. A result names only its call, and it
 *  can commit in a later fact, so the call's own entry records it here. */
const HIDDEN_CALLS_TABLE = "conversation_index_hidden_calls"

function createConversationIndexTables(db: Database): void {
  db.exec(`
    create virtual table ${CONVERSATION_FTS_TABLE} using fts5(
      content,
      tool_use_id,
      whole_text,
      conversation_id unindexed,
      entry_id unindexed,
      entry_kind unindexed,
      role unindexed,
      source_position unindexed,
      speaker unindexed,
      anchor_id unindexed,
      tokenize = 'porter unicode61'
    )
  `)
  db.exec(`create table ${SESSION_ROWS_TABLE} (session_id text not null, row_id integer not null)`)
  db.exec(`create index ${SESSION_ROWS_TABLE}_session on ${SESSION_ROWS_TABLE} (session_id)`)
  db.exec(`create table ${HIDDEN_CALLS_TABLE} (session_id text not null, tool_use_id text not null, primary key (session_id, tool_use_id)) without rowid`)
  db.exec("create table conversation_index_position (position integer not null)")
  db.exec("insert into conversation_index_position values (0)")
}

interface ConversationFtsRow {
  conversationId: string
  entryId: string
  toolUseId?: string
  entryKind: string
  role: string
  content: string
  /** The entry's text as the model reads it, when `content` is only the part that the transcript shows. */
  wholeText?: string
  shown?: ShownEntry
}

/** Whose words a person's search shows a hit as. */
export type TranscriptSpeaker = "user" | "assistant" | "tool" | "summary"

/** How the transcript shows an entry: whose words it holds, and the chat entry
 *  or tool use that names its first row. A person's search finds only entries
 *  that have one; an agent's recall reads every indexed entry. */
interface ShownEntry {
  readonly speaker: TranscriptSpeaker
  readonly anchorId: string
}

interface ContentBlock {
  readonly [key: string]: unknown
}

interface TextContentBlock extends ContentBlock {
  readonly text: string
}

// Maintains the derived index from committed primary pages.
// A malformed chat-entry shape here is a producer bug on Flywheel-owned data,
// so it throws the canonical InvariantViolation rather than dropping the row
// silently.
//
// Only COMMITTED `chat.entries.appended` entries are indexed. Provisional
// entries (`chat.entry.provisional`) are deliberately excluded: the projection
// discards them once the committed append supersedes them, so indexing a
// provisional row would orphan it in the FTS table and corrupt recall
// ranking/counts. This matches recall's own exclusion of provisional entries.
function indexChatEntriesForFts(db: Database, event: StoredFact, content: ContentResolver): void {
  // Versions 1, 2, and 4 project as gaps, with no transcript anchors for search hits.
  if (event.type !== "chat.entries.appended" || event.version <= 2 || event.version === 4) return
  const conversationId = event.payload.conversationId
  if (typeof conversationId !== "string") throw ftsViolation(event, `${event.type} payload missing conversationId`)
  const entries = event.payload.entries
  if (!Array.isArray(entries)) throw ftsViolation(event, `${event.type} payload entries is not an array`)
  const resolvePart = referencePartResolver(content, event)
  const hideCall = db.query(`insert or ignore into ${HIDDEN_CALLS_TABLE} (session_id, tool_use_id) values (?, ?)`)
  const hiddenCall = db.query(`select 1 from ${HIDDEN_CALLS_TABLE} where session_id = ? and tool_use_id = ?`)
  for (const entry of entries) {
    for (const toolUseId of hiddenCallsOf(entry)) hideCall.run(event.sessionId, toolUseId)
    const row = ftsRowForEntry(event, conversationId, entry, resolvePart, (toolUseId) => hiddenCall.get(event.sessionId, toolUseId) !== null)
    if (row) indexConversationEntry(db, row, event.sessionId, event.position)
  }
}

type ReferencePartResolver = (part: ContentBlock) => string

function referencePartResolver(content: ContentResolver, event: StoredFact): ReferencePartResolver {
  return (part) => {
    const reference = referencePartReference(part)
    if (reference === undefined) throw ftsViolation(event, "chat entry tool-content reference part is malformed")
    return resolveToolContentReference(
      content,
      event.sessionId,
      reference,
      { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId },
    )
  }
}

/** Index an entry in the derived page transaction. Conversation
 *  writers reject duplicate entry ids and guard the expected sequence before
 *  insertion; this derived index does not own deduplication. */
function indexConversationEntry(db: Database, row: ConversationFtsRow, sessionId: string, position: number): void {
  const { lastInsertRowid } = db.query(`insert into ${CONVERSATION_FTS_TABLE} (content, whole_text, conversation_id, entry_id, entry_kind, role, source_position, tool_use_id, speaker, anchor_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.content, row.wholeText ?? null, row.conversationId, row.entryId, row.entryKind, row.role, position, row.toolUseId ?? null, row.shown?.speaker ?? null, row.shown?.anchorId ?? null)
  db.query(`insert into ${SESSION_ROWS_TABLE} (session_id, row_id) values (?, ?)`).run(sessionId, lastInsertRowid)
}

/** Remove every row indexed for the deleted sessions. Idempotent, so a crash
 *  before the watermark passes the tombstone only repeats it. */
function removeDeletedSessions(db: Database, sessionIds: ReadonlySet<string>): void {
  if (sessionIds.size === 0) return
  const removeRows = db.query(`delete from ${CONVERSATION_FTS_TABLE} where rowid in (select row_id from ${SESSION_ROWS_TABLE} where session_id = ?)`)
  const removeMap = db.query(`delete from ${SESSION_ROWS_TABLE} where session_id = ?`)
  const removeHiddenCalls = db.query(`delete from ${HIDDEN_CALLS_TABLE} where session_id = ?`)
  db.transaction(() => {
    for (const sessionId of sessionIds) {
      removeRows.run(sessionId)
      removeMap.run(sessionId)
      removeHiddenCalls.run(sessionId)
    }
  }).immediate()
}

export interface ConversationSearchIndex {
  /** Catch up to the captured primary position, or reject without serving stale hits. */
  through(position: number): Promise<Database>
  /** Release this consumer after its searches finish. */
  dispose(): Promise<void>
}

const INDEX_GENERATION = 6
const INDEX_WRITE_BUSY_TIMEOUT_MS = 5_000
const indexOwners = new Map<string, { index: ReturnType<typeof createConversationSearchIndex>; holds: number; readonly replays: OrderedLane }>()

/** Share one lazy derived writer per execution owner. The final consumer closes
 * both handles after queued replay completes. This never opens primary SQLite.
 * `deletionFactTypes` names the fact types beyond `session.deleted` that
 * delete a session's conversation. The installed catalog fixes them per
 * process, so the first acquire of a file decides them for every holder. */
export function acquireConversationSearchIndex(dbFile: string, source: AsyncEventReadSurface, deletionFactTypes: readonly string[]): ConversationSearchIndex {
  const key = resolve(dbFile)
  let owner = indexOwners.get(key)
  if (!owner) {
    owner = { index: createConversationSearchIndex(key, source, deletionFactTypes), holds: 0, replays: createOrderedLane() }
    indexOwners.set(key, owner)
  }
  owner.holds++
  const held = owner
  let disposal: Promise<void> | undefined
  return {
    through(position) {
      return held.replays.run(() => held.index.through(position))
    },
    dispose() {
      disposal ??= (async () => {
        held.holds--
        await held.replays.settled()
        if (held.holds === 0 && indexOwners.get(key) === held) {
          indexOwners.delete(key)
          held.index.dispose()
        }
      })()
      return disposal
    },
  }
}

function createConversationSearchIndex(dbFile: string, source: AsyncEventReadSurface, deletionFactTypes: readonly string[]) {
  const deletionTypes = ["session.deleted", ...deletionFactTypes]
  let writer: Database | undefined
  let reader: Database | undefined

  function open(): Database {
    if (writer) return writer
    const parent = dirname(dbFile)
    mkdirSync(dirname(parent), { recursive: true })
    ensurePrivateDirectoryUnder(dirname(parent), basename(parent))
    admitPrivateDatabaseFiles(dbFile)
    ensurePrivateFile(dbFile)
    const db = new Database(dbFile)
    try {
      applySqliteDurabilityPragmas(db, INDEX_WRITE_BUSY_TIMEOUT_MS)
      const reset = db.transaction(() => {
        const generation = db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version
        if (generation === INDEX_GENERATION) return false
        db.exec(`drop table if exists ${CONVERSATION_FTS_TABLE}; drop table if exists ${SESSION_ROWS_TABLE}; drop table if exists ${HIDDEN_CALLS_TABLE}; drop table if exists conversation_index_position`)
        createConversationIndexTables(db)
        db.exec(`pragma user_version = ${INDEX_GENERATION}`)
        return true
      }).immediate()
      // Dropped tables leave free pages in the file. VACUUM returns them, and
      // under WAL the main file shrinks only once the checkpoint copies back.
      if (reset) db.exec("vacuum; pragma wal_checkpoint(truncate)")
      reader = new Database(dbFile, { readonly: true })
      writer = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  async function replay(upper: number): Promise<void> {
    const db = open()
    const initialWatermark = db.query<{ position: number }, []>("select position from conversation_index_position").get()
    if (!initialWatermark) throw new Error("Conversation search index watermark is missing")
    const deletedSessionIds = new Set<string>()
    // Appends cannot follow deletion, so every deleted session that the index
    // still holds or has yet to index has its tombstone in this range.
    let deletionPosition = initialWatermark.position
    while (deletionPosition < upper) {
      const page = await source.readPage({ types: deletionTypes }, upper, deletionPosition)
      for (const fact of page.facts) {
        if (fact instanceof CorruptEventRowError) {
          // oxlint-disable-next-line eslint/no-throw-literal -- boundary: narrowed Error subclass
          throw fact
        }
        deletedSessionIds.add(fact.sessionId)
      }
      deletionPosition = page.continuationPosition ?? upper
    }
    removeDeletedSessions(db, deletedSessionIds)
    let position = initialWatermark.position
    while (position < upper) {
      // Tolerant, so a damaged row of a deleted session never stops the search of the project.
      const page = await source.readPage({ types: ["chat.entries.appended"] }, upper, position, true)
      const next = page.continuationPosition ?? upper
      const expectedPosition = position
      const facts = page.facts
      const toolContent = page.toolContent
      DebugLog.record({
        type: "conversation.fts.write",
        payload: {
          indexedThroughPosition: expectedPosition,
          pageThroughPosition: next,
          requestedThroughPosition: upper,
        },
      })
      position = db.transaction(() => {
        const watermark = db.query<{ position: number }, []>("select position from conversation_index_position").get()
        if (!watermark) throw new Error("Conversation search index watermark is missing")
        const current = watermark.position
        if (current !== expectedPosition) return current
        for (const fact of facts) {
          if (deletedSessionIds.has(fact.sessionId)) continue
          if (fact instanceof CorruptEventRowError) {
            // oxlint-disable-next-line eslint/no-throw-literal -- boundary: narrowed Error subclass
            throw fact
          }
          indexChatEntriesForFts(db, fact, toolContent)
        }
        db.query("update conversation_index_position set position = ?").run(next)
        return next
      }).immediate()
    }
  }

  return {
    async through(position: number) {
      await replay(position)
      // SAFETY: replay opens both handles before it can resolve.
      return reader!
    },
    dispose() {
      reader?.close()
      writer?.close()
    },
  }
}

function ftsViolation(event: StoredFact, detail: string): InvariantViolation {
  return new InvariantViolation({
    kind: "schema-mismatch",
    eventType: event.type,
    eventPosition: event.position,
    aggregateId: event.aggregateId,
    detail,
  })
}

function ftsRowForEntry(event: StoredFact, conversationId: string, entry: unknown, resolvePart: ReferencePartResolver, isHiddenCall: (toolUseId: string) => boolean): ConversationFtsRow | null {
  if (!isRecord(entry)) throw ftsViolation(event, "chat entry is not an object")
  const id = entry.id
  const kind = entry.kind
  if (typeof id !== "string" || typeof kind !== "string") throw ftsViolation(event, "chat entry missing id/kind")
  if (kind === "leaf" || kind === "label" || kind === "session_info") return null
  if (kind === "message") {
    if (entry.displayOnly === true) return null
    const rendered = renderMessageEntryForFts(id, entry.message, resolvePart, isHiddenCall)
    if (rendered === null) return null
    return { conversationId, entryId: id, entryKind: "message", ...rendered }
  }
  // A context reset has no text of its own; its row marks the boundary for `followsCompactionInFact`.
  if (kind === "compaction") return { conversationId, entryId: id, entryKind: kind, role: kind, content: "" }
  if (kind === "branch_summary") return { conversationId, entryId: id, entryKind: kind, role: kind, content: typeof entry.summary === "string" ? entry.summary : "", shown: { speaker: "summary", anchorId: id } }
  // MAINTENANCE INVARIANT: every SessionEntry kind must be handled above. A NEW
  // kind added to the chat-tree schema MUST be classified here (indexed with a
  // searchable projection, or explicitly skipped with `return null`) - this
  // throw is the tripwire that forces that decision rather than silently
  // dropping the kind from recall.
  throw ftsViolation(event, `unexpected chat entry kind ${kind}`)
}

// Flattens a persisted message for the index over
// Flywheel's PersistedContentBlock shape. System messages
// are not indexed, so they return null.
function renderMessageEntryForFts(id: string, message: unknown, resolvePart: ReferencePartResolver, isHiddenCall: (toolUseId: string) => boolean): Pick<ConversationFtsRow, "role" | "content" | "wholeText" | "toolUseId" | "shown"> | null {
  if (!isRecord(message)) return null
  if (message.kind === "user") return { role: "user", ...userMessageText(id, message) }
  if (message.kind === "assistant") {
    const text = ftsTextOf(message.content)
    const tools = ftsToolCalls(message.content)
    const files = ftsFilesFromContent(message.content)
    const parts = [tools, text, ...files].filter((p) => p.length > 0)
    const anchorId = assistantAnchor(id, message.content)
    return { role: "assistant", content: parts.join("\n"), ...(anchorId === undefined ? {} : { shown: { speaker: "assistant", anchorId } }) }
  }
  if (message.kind === "toolResult") {
    const toolUseId = typeof message.toolUseId === "string" ? message.toolUseId : undefined
    return { role: "tool_result", content: ftsToolResultText(message.content, resolvePart), ...(toolUseId ? { toolUseId } : {}), ...(toolUseId && !isHiddenCall(toolUseId) ? { shown: { speaker: "tool", anchorId: toolUseId } } : {}) }
  }
  return null
}

/** The text of a user-role entry for a person's search and for an agent's
 *  recall. An invocation with no arguments has only its divider, which holds
 *  no words of the person, so no search of a person finds it. */
function userMessageText(id: string, message: ContentBlock): Pick<ConversationFtsRow, "content" | "wholeText" | "shown"> {
  const text = ftsTextOf(message.content)
  const shown = shownUserMessage(id, message, text)
  switch (shown?.kind) {
    case "invocation": {
      const args = isRecord(shown.invocation) ? shown.invocation.args : undefined
      return hasWords(args) ? { content: args, wholeText: text, shown: { speaker: "user", anchorId: id } } : { content: text }
    }
    case "watch": {
      const { watch: { summary, description }, text: output } = shown.row
      return { content: `${summary ?? description}\n${output}`, wholeText: text, shown: { speaker: "tool", anchorId: id } }
    }
    case "message":
      return { content: text, shown: { speaker: "user", anchorId: id } }
    case undefined:
      return { content: text }
  }
}

/** What names the row that holds an assistant message's indexed words: the
 *  entry when it said something, or else its first call that has a row.
 *  Undefined when the transcript shows neither. A thought is not indexed, so
 *  its row holds no match. */
function assistantAnchor(id: string, content: unknown): string | undefined {
  if (typeof content === "string") return hasWords(content) ? id : undefined
  const blocks = ftsContentBlocks(content)
  if (blocks.some(saysWords)) return id
  const call = blocks.find((block) => block.type === "tool_use" && !hidesCall(block))
  return typeof call?.id === "string" ? call.id : undefined
}

/** Whether a block has a text row of its message. A question's leading text is one. */
function saysWords(block: ContentBlock): boolean {
  if (block.type === "text") return hasWords(block.text)
  return block.type === "tool_use" && typeof block.name === "string" && isRecord(block.input) && hasWords(getToolDisplay(block.name).leadingText?.(block.input))
}

function hidesCall(block: ContentBlock): boolean {
  return typeof block.name === "string" && isHiddenFromTranscript(getToolDisplay(block.name), block.input)
}

/** The ids of an assistant entry's calls that the transcript hides. */
function hiddenCallsOf(entry: unknown): string[] {
  if (!isRecord(entry) || !isRecord(entry.message) || entry.message.kind !== "assistant") return []
  return ftsContentBlocks(entry.message.content).flatMap((block) => block.type === "tool_use" && typeof block.id === "string" && hidesCall(block) ? [block.id] : [])
}

function hasWords(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0
}

function ftsContentBlocks(content: unknown): ContentBlock[] {
  return Array.isArray(content) ? content.filter(isRecord) : []
}

function ftsTextOf(content: unknown): string {
  if (typeof content === "string") return content
  return ftsContentBlocks(content)
    .filter((b): b is TextContentBlock => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
}

function ftsToolCalls(content: unknown): string {
  return ftsContentBlocks(content)
    .filter((b) => b.type === "tool_use")
    .map((b) => `${typeof b.name === "string" ? b.name : ""}(${ftsStringifyInput(b.input)})`)
    .join(", ")
}

function ftsFilesFromContent(content: unknown): string[] {
  return ftsContentBlocks(content)
    .filter((b) => b.type === "tool_use")
    .map((b) => ftsExtractPath(b.input))
    .filter((p): p is string => p !== null)
}

function ftsExtractPath(input: unknown): string | null {
  if (!isRecord(input)) return null
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const value = input[key]
    if (typeof value === "string") return value
  }
  return null
}

function ftsStringifyInput(input: unknown): string {
  if (!isRecord(input)) return ""
  const path = ftsExtractPath(input)
  if (path) return `path=${path}`
  if (typeof input.command === "string") return `command=${input.command}`
  if (typeof input.query === "string") return `query=${input.query}`
  return Object.keys(input).join(", ")
}

function ftsToolResultText(content: unknown, resolvePart: ReferencePartResolver): string {
  return ftsContentBlocks(content)
    .flatMap((b) => {
      if (b.type === "text" && typeof b.text === "string") return [b.text]
      if (b.type === "text_reference") return [resolvePart(b)]
      return []
    })
    .join("\n")
}
