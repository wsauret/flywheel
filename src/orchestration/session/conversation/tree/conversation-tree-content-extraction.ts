import { extractContent, type ToolContentRow } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { planStoredImages } from "../../../../infra/substrate/stored-images.js"
import type { SessionContentNodeRow } from "../../../../infra/substrate/session-content.js"
import type { StoredConversationEntry } from "../conversation-entry-schemas.js"
import { parseConversationTreeFact, type ConversationTreeFact, type InlineConversationTreeFact } from "../conversation-facts.js"

export interface ExtractedTreeFact {
  readonly fact: ConversationTreeFact
  readonly contentRows: readonly ToolContentRow[]
}

/** A fact as the append stores it, with what it carries beside it. */
export interface StoredTreeFact extends ExtractedTreeFact {
  readonly sessionContentNodes: readonly SessionContentNodeRow[]
}

/** The write-side storage of an entry-carrying chat fact, the inverse of
 *  the fold's hydration: each image of a user or toolResult message becomes
 *  a reference to its bytes in the session content tree, then long
 *  toolResult text becomes a content reference. Every writer of conversation
 *  entries stores them through this one seam. */
export function extractTreeFactStorage(fact: InlineConversationTreeFact): StoredTreeFact {
  if (fact.type !== "chat.entries.appended" && fact.type !== "chat.entries.corrected") return { fact, contentRows: [], sessionContentNodes: [] }
  const nodes: SessionContentNodeRow[] = []
  const entries = fact.payload.entries.map((entry) => storeEntryImages(entry, nodes))
  const version = nodes.length && fact.type === "chat.entries.appended" ? 9 : fact.version
  const stored = parseConversationTreeFact({ ...fact, version, payload: { ...fact.payload, entries } })
  return { ...extractTreeFactContent(stored), sessionContentNodes: [...new Map(nodes.map(node => [node.sha256, node])).values()] }
}

/** Plan the stored images of an entry, including a tool result with text references. */
export function storeEntryImages(entry: StoredConversationEntry, nodes: SessionContentNodeRow[]) {
  if (entry.kind !== "message" || (entry.message.kind !== "user" && entry.message.kind !== "toolResult")) return entry
  const message = entry.message
  if (typeof message.content === "string" || !message.content.some((part) => part.type === "image")) return entry
  const content = planStoredImages<(typeof message.content)[number]>(message.content, nodes)
  // The parse of the next version checks the result.
  return { ...entry, message: { ...message, content } }
}

/** Write-side extraction for the entry-carrying chat facts, the inverse of
 *  the fold's hydration: toolResult text parts over the inline threshold
 *  become reference parts. Current facts keep their version; historical
 *  version-1 entries facts advance to version 2 only when extraction
 *  produces references. */
export function extractTreeFactContent(fact: ConversationTreeFact): ExtractedTreeFact {
  if (fact.type === "chat.entries.corrected") {
    const rows: ToolContentRow[] = []
    const entries = fact.payload.entries.map((entry) => extractEntryContent(entry, rows))
    if (rows.length === 0) return { fact, contentRows: [] }
    return { fact: parseConversationTreeFact({ ...fact, payload: { ...fact.payload, entries } }), contentRows: dedupedRows(rows) }
  }
  if (fact.version === 2) return { fact, contentRows: [] }
  if (fact.type === "chat.entries.appended") {
    const rows: ToolContentRow[] = []
    const entries = fact.payload.entries.map((entry) => extractEntryContent(entry, rows))
    if (rows.length === 0) return { fact, contentRows: [] }
    return {
      fact: parseConversationTreeFact({ type: fact.type, version: fact.version === 1 ? 2 : fact.version, actor: fact.actor, payload: { conversationId: fact.payload.conversationId, entries } }),
      contentRows: dedupedRows(rows),
    }
  }
  return { fact, contentRows: [] }
}

function extractEntryContent(entry: StoredConversationEntry, rows: ToolContentRow[]) {
  if (entry.kind !== "message" || entry.message.kind !== "toolResult") return entry
  let referenced = false
  const content = entry.message.content.map((part) => {
    if (part.type !== "text") return part
    const extracted = extractContent(part.text)
    if (extracted.kind === "inline") return part
    referenced = true
    rows.push(extracted.row)
    return { type: "text_reference" as const, ...extracted.reference }
  })
  if (!referenced) return entry
  return { ...entry, message: { ...entry.message, content } }
}

/** A batch can repeat one text (a retried tool, identical outputs). The
 *  (session_id, sha256) key makes duplicate inserts no-ops anyway; deduping
 *  keeps the append from carrying the bytes twice. */
function dedupedRows(rows: readonly ToolContentRow[]): readonly ToolContentRow[] {
  if (rows.length < 2) return rows
  return [...new Map(rows.map((row) => [row.sha256, row])).values()]
}
