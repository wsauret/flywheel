import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { ToolStateReferenceSchema, type ToolStateReference } from "../../../infra/substrate/session-content-schema.js"
import { REASONING_EFFORTS } from "../../../infra/providers/llm/models/models.js"
import { ChatExecutionDirectoryMovedFactSchema } from "../metadata/session-metadata-facts.js"
import { ConversationEntrySchema, HistoricalConversationEntrySchema, HistoricalStoredConversationEntrySchema, StoredConversationEntryV3Schema, StoredConversationEntryV4Schema, StoredConversationEntryV5Schema, StoredConversationEntryV6Schema, StoredConversationEntryV7Schema, StoredConversationEntryV8Schema, StoredConversationEntryV9Schema, type StoredConversationEntry } from "./conversation-entry-schemas.js"

const DateTimeStringSchema = Schema.String.check(
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Expected ISO datetime string"),
)

const ConversationTreeCreatedFactSchema = defineFact({
  type: "chat.tree.created",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    createdAt: DateTimeStringSchema,
  }),
})

const ChatEntriesAppendedFactSchema = defineFact({
  type: "chat.entries.appended",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(HistoricalConversationEntrySchema)).check(Schema.isNonEmpty()),
  }),
})

const ChatFollowUpTurnCompletedFactSchema = defineFact({
  type: "chat.follow_up_turn.completed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
})

// Version 2 added tool-content references. Both historical versions preserve
// unmarked user-role messages without claiming that a human produced them.
const ChatEntriesAppendedV2FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(HistoricalStoredConversationEntrySchema)).check(Schema.isNonEmpty()),
  }),
})

// Version 3 added explicit human provenance. Its producer vocabulary names a
// parent's message `parent-agent`, which decodes as a session producer.
const ChatEntriesAppendedV3FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 3,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV3Schema)).check(Schema.isNonEmpty()),
  }),
})

// Version 4 stored a message from another session with a session producer
// that carried no envelope. Remove it after 2027-04-03, when no store holds it.
const ChatEntriesAppendedV4FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV4Schema)).check(Schema.isNonEmpty()),
  }),
})

// Version 5 stores a message from another session with its session producer
// and the envelope the recipient reads. The writer uses it only for a batch
// that carries such a message, so a rollback degrades only those batches (see
// `chatEntriesAppendedVersion`). It has no launch producer, so it decodes
// unchanged into the current shape.
const ChatEntriesAppendedV5FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 5,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV5Schema)).check(Schema.isNonEmpty()),
  }),
})

// Version 6 also stores the assignment that launched a subagent with a launch
// producer that names the parent. The writer uses it only for a batch that
// carries such a message, which is the publication of a subagent.
const ChatEntriesAppendedV6FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV6Schema)).check(Schema.isNonEmpty()),
  }),
})

/** Review evidence uses one bounded root. Ordinary tool text can remain inline or referenced. */
const ChatEntriesAppendedV7FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 7,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV7Schema)).check(Schema.isNonEmpty()),
  }),
})

/** Version 8 also stores content-substitution decisions. The writer uses it only for
 *  a batch that holds one, so an earlier build reads every other batch. */
const ChatEntriesAppendedV8FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 8,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV8Schema)).check(Schema.isNonEmpty()),
  }),
})

/** Version 9 stores each image of a user or toolResult message as a
 *  reference to its bytes in the session content tree, which the append
 *  commits with it. The writer uses it only for a batch that holds an image,
 *  so an earlier build reads every other batch. */
const ChatEntriesAppendedV9FactSchema = defineFact({
  type: "chat.entries.appended",
  version: 9,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV9Schema)).check(Schema.isNonEmpty()),
  }),
})

// The reasoning tokens that providers reported for the responses of assistant
// messages, written in the batch of the entries fact that stores the messages.
// It is its own fact, not a field of those messages, because the fold of a
// build before 2026-10-08 selects only the fact types it knows: that build
// reads the messages whole and only estimates their re-sent thinking lower.
const ChatReasoningReportedFactSchema = defineFact({
  type: "chat.reasoning.reported",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    counts: Schema.mutable(Schema.Array(Schema.Struct({
      entryId: Schema.NonEmptyString,
      reasoningTokens: Schema.Int.check(Schema.isGreaterThan(0)),
    }))).check(Schema.isNonEmpty()),
  }),
})

// The reasoning efforts that the requests of assistant messages asked for,
// written in the batch of the entries fact that stores the messages. A later
// OpenAI Responses request reads them to send a change of effort where the
// earlier request sent it (ARCH-CONTEXT-041). It is its own fact for the
// reason that `chat.reasoning.reported` is: an earlier build's fold selects
// only the fact types it knows, so it still reads every entries fact.
const ChatReasoningEffortRecordedFactSchema = defineFact({
  type: "chat.reasoning_effort.recorded",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    efforts: Schema.mutable(Schema.Array(Schema.Struct({
      entryId: Schema.NonEmptyString,
      reasoningEffort: Schema.Literals(REASONING_EFFORTS),
    }))).check(Schema.isNonEmpty()),
  }),
})

/** Immediately follows the entries it annotates, in the same transaction.
 * Earlier readers still see every tool result in its original format. */
const ChatToolStateChangedFactSchema = defineFact({
  type: "chat.tool_state.changed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    changes: Schema.Array(Schema.Struct({
      entryId: Schema.NonEmptyString,
      toolUseId: Schema.NonEmptyString,
      toolState: ToolStateReferenceSchema,
    })).check(Schema.isNonEmpty()),
  }),
})

/** What a correction of stored damage repairs. A cause names the damage, not
 *  the reader: every reader reads the corrected fold. */
export const CONVERSATION_CORRECTION_CAUSES = [
  // The results of one closed exchange do not match its calls: a call
  // without a result, a result for no call, or a second result for a call.
  "unmatched-tool-results",
  // A hidden automatic memory curation notice that builds of 2026-12-06
  // delivered, which directs the agent to ask the person about a proposal.
  "legacy-memory-curation-notices",
] as const

/** The one correction of stored conversation damage (ARCH-SUBSTRATE-048,
 *  ARCH-SUBSTRATE-009). Each entry is complete and keyed by id: a stored id
 *  now reads as the entry given, and a new id is inserted where its parent
 *  and the restated entry after it place it. The original entries stay
 *  stored. It is its own fact type, so the fold of an earlier build, which
 *  selects only the types it knows, reads the history as it always did. No
 *  stored shape changes, so it needs no conversion. Its entries take the
 *  stored shape of an entries fact, so a long recovered result is stored once
 *  as tool content, and the fold hydrates them the same way. */
const ChatEntriesCorrectedFactSchema = defineFact({
  type: "chat.entries.corrected",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    cause: Schema.Literals(CONVERSATION_CORRECTION_CAUSES),
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV8Schema)).check(Schema.isNonEmpty()),
  }),
})

/** A correction whose entries hold an image stores it as a reference, as
 *  `chat.entries.appended` version 9 does. The writer uses it only for such a
 *  correction. */
const ChatEntriesCorrectedV2FactSchema = defineFact({
  type: "chat.entries.corrected",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    cause: Schema.Literals(CONVERSATION_CORRECTION_CAUSES),
    entries: Schema.mutable(Schema.Array(StoredConversationEntryV9Schema)).check(Schema.isNonEmpty()),
  }),
})

export const ConversationTreeFactSchemas = [
  ConversationTreeCreatedFactSchema,
  ChatEntriesAppendedFactSchema,
  ChatEntriesAppendedV2FactSchema,
  ChatEntriesAppendedV3FactSchema,
  ChatEntriesAppendedV4FactSchema,
  ChatEntriesAppendedV5FactSchema,
  ChatEntriesAppendedV6FactSchema,
  ChatEntriesAppendedV7FactSchema,
  ChatEntriesAppendedV8FactSchema,
  ChatEntriesAppendedV9FactSchema,
  ChatFollowUpTurnCompletedFactSchema,
  ChatReasoningReportedFactSchema,
  ChatReasoningEffortRecordedFactSchema,
  ChatExecutionDirectoryMovedFactSchema,
  ChatToolStateChangedFactSchema,
  ChatEntriesCorrectedFactSchema,
  ChatEntriesCorrectedV2FactSchema,
] as const

const ConversationTreeFactSchema = Schema.Union(ConversationTreeFactSchemas)

export type ConversationTreeFact = typeof ConversationTreeFactSchema.Type

/** The fold sees only hydrated entries, regardless of the stored history version. */
export type InlineConversationTreeFact = Exclude<ConversationTreeFact, { type: "chat.entries.appended" | "chat.entries.corrected" }> | {
  readonly type: "chat.entries.appended"
  readonly version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  readonly actor: "flywheel"
  readonly payload: {
    readonly conversationId: string
    readonly entries: readonly typeof ConversationEntrySchema.Type[]
  }
} | {
  readonly type: "chat.entries.corrected"
  readonly version: 1 | 2
  readonly actor: "flywheel"
  readonly payload: {
    readonly conversationId: string
    readonly cause: (typeof CONVERSATION_CORRECTION_CAUSES)[number]
    readonly entries: readonly typeof ConversationEntrySchema.Type[]
  }
}

type ConversationEntry = typeof ConversationEntrySchema.Type

/** Only an accepted, successful result can carry an annotation, on write,
 *  replay or correction. A display-only result is historical evidence. */
export function canChangeToolState(entry: ConversationEntry): boolean {
  if (entry.kind !== "message" || entry.displayOnly || entry.message.kind !== "toolResult") return false
  const { isError, interrupted, blocked } = entry.message
  return !isError && !interrupted && !blocked
}

/** The entry as a stored fact holds it: without the annotations that their own
 *  facts hold, which the fold puts back (`chatEntriesFacts`). */
export function storedConversationEntry(entry: ConversationEntry): StoredConversationEntry {
  if (entry.kind !== "message") return entry
  if (entry.message.kind === "assistant") {
    const { reasoningTokens: _tokens, reasoningEffort: _effort, ...message } = entry.message
    return { ...entry, message }
  }
  if (entry.message.kind === "toolResult") {
    const { executionDirectory: _directory, toolState: _state, ...message } = entry.message
    return { ...entry, message }
  }
  return entry
}

/** The stored entry bytes past which `chatEntriesFacts` starts another
 *  entries fact. Far below the state Worker's 8 MiB response budget, so a
 *  page of facts and their content stays small (ARCH-SUBSTRATE-049). */
const CHAT_ENTRIES_FACT_BYTES = 256 * 1024

/** The facts a current writer records `entries` with, all in one write.
 *  The entries go into consecutive batches of at most
 *  `CHAT_ENTRIES_FACT_BYTES` of stored entries, or of one larger entry, so a
 *  long history, such as a fork's copy of a whole branch, never becomes one
 *  fact that no read can take (ARCH-SUBSTRATE-049). Each batch's facts are, in
 *  this order: its entries, then private tool changes, reasoning counts,
 *  reasoning efforts, and directory moves, which no entries fact stores. */
export function chatEntriesFacts(conversationId: string, entries: readonly ConversationEntry[]): readonly [ConversationTreeFact, ...ConversationTreeFact[]] {
  const [first, ...rest] = entryBatches(entries).flatMap((batch) => batchFacts(conversationId, batch))
  // SAFETY: entryBatches returns at least one batch, and each batch starts with its entries fact.
  return [first!, ...rest]
}

interface StoredBatchEntry {
  readonly entry: ConversationEntry
  readonly stored: StoredConversationEntry
}

/** `entries` in order, cut where a batch would pass `CHAT_ENTRIES_FACT_BYTES`.
 *  A cut never separates a compaction from the context-reset opening that
 *  follows it, because a recall list finds an opening only inside the fact
 *  that holds its compaction (`contextOpeningIds`). */
function entryBatches(entries: readonly ConversationEntry[]): readonly (readonly StoredBatchEntry[])[] {
  const batches: StoredBatchEntry[][] = [[]]
  let bytes = 0
  let opening: { readonly parentId: string; readonly timestamp: string } | undefined
  for (const entry of entries) {
    const stored = storedConversationEntry(entry)
    const size = Buffer.byteLength(JSON.stringify(stored))
    const opens = opening !== undefined && entry.kind === "message" && entry.parentId === opening.parentId && entry.timestamp === opening.timestamp
    // SAFETY: batches starts with one batch and only grows.
    const batch = batches.at(-1)!
    if (batch.length > 0 && !opens && bytes + size > CHAT_ENTRIES_FACT_BYTES) {
      batches.push([{ entry, stored }])
      bytes = size
    } else {
      batch.push({ entry, stored })
      bytes += size
    }
    opening = entry.kind === "compaction" || opens ? { parentId: entry.id, timestamp: entry.timestamp } : undefined
  }
  return batches
}

function batchFacts(conversationId: string, batch: readonly StoredBatchEntry[]): ConversationTreeFact[] {
  const changes: { entryId: string; toolUseId: string; toolState: ToolStateReference }[] = []
  const counts: { entryId: string; reasoningTokens: number }[] = []
  const efforts: { entryId: string; reasoningEffort: (typeof REASONING_EFFORTS)[number] }[] = []
  const moves: { entryId: string; directory: string }[] = []
  for (const { entry } of batch) {
    if (entry.kind !== "message") continue
    const { message } = entry
    if (message.kind === "toolResult" && message.toolState) {
      if (!canChangeToolState(entry)) throw new Error("Only a successful tool result may change tool state")
      changes.push({ entryId: entry.id, toolUseId: message.toolUseId, toolState: message.toolState })
    }
    if (message.kind === "assistant" && message.reasoningTokens !== undefined) counts.push({ entryId: entry.id, reasoningTokens: message.reasoningTokens })
    if (message.kind === "assistant" && message.reasoningEffort !== undefined) efforts.push({ entryId: entry.id, reasoningEffort: message.reasoningEffort })
    if (message.kind === "toolResult" && message.executionDirectory !== undefined) moves.push({ entryId: entry.id, directory: message.executionDirectory })
  }
  const stored = batch.map((item) => item.stored)
  const appended = parseConversationTreeFact({ type: "chat.entries.appended", version: chatEntriesAppendedVersion(stored), actor: "flywheel", payload: { conversationId, entries: stored } })
  return [
    appended,
    ...(changes.length === 0 ? [] : [{ type: "chat.tool_state.changed", version: 1, actor: "flywheel", payload: { conversationId, changes } } as const]),
    ...(counts.length === 0 ? [] : [{ type: "chat.reasoning.reported", version: 1, actor: "flywheel", payload: { conversationId, counts } } as const]),
    ...(efforts.length === 0 ? [] : [{ type: "chat.reasoning_effort.recorded", version: 1, actor: "flywheel", payload: { conversationId, efforts } } as const]),
    ...(moves.length === 0 ? [] : [{ type: "chat.execution_directory.moved", version: 1, actor: "flywheel", payload: { conversationId, moves } } as const]),
  ]
}

/** The version a current writer gives a batch of entries: the lowest version
 *  that stores every producer in it, so an earlier build still reads every
 *  other batch. A content-substitution decision requires 8; otherwise reference-backed
 *  review evidence requires 7, a launch producer requires 6, a session producer
 *  requires 5, and other entries use 3. The storage extraction raises a batch
 *  that holds an image to 9 (`extractTreeFactStorage`). */
function chatEntriesAppendedVersion(entries: readonly { readonly kind: string; readonly message?: { readonly kind: string; readonly contentRepair?: unknown; readonly mutationEvidence?: unknown; readonly producer?: { readonly kind: string } } }[]): 3 | 5 | 6 | 7 | 8 {
  if (entries.some(entry => entry.kind === "message" && entry.message?.kind === "system" && entry.message.contentRepair !== undefined)) return 8
  if (entries.some(entry => entry.kind === "message" && entry.message?.kind === "system" && entry.message.mutationEvidence !== undefined)) return 7
  const producers = new Set(entries.flatMap((entry) => entry.kind === "message" && entry.message?.kind === "user" && entry.message.producer ? [entry.message.producer.kind] : []))
  if (producers.has("launch")) return 6
  return producers.has("session") ? 5 : 3
}

/** The first `chat.entries.appended` version that stores the envelope of a
 *  message from another session. Every earlier version decodes a session
 *  producer with no envelope, so an earlier batch never holds an enveloped
 *  session message. */
export const FIRST_SESSION_ENVELOPE_VERSION = 5

export function parseConversationTreeFact(value: unknown): ConversationTreeFact {
  return Schema.decodeUnknownSync(ConversationTreeFactSchema, { onExcessProperty: "error" })(value)

}

type ConversationTreeFactEnvelope = { readonly type: string; readonly version: number; readonly actor: string; readonly payload: unknown }

/** What a transcript gap names of the stored fact that it stands for. */
export interface DegradedEntrySource {
  readonly ordinal: number
  readonly sourceEntryId?: string
  readonly sourceParentId?: string
  /** The stored bytes of the one entry that the gap stands for; absent when
   *  the gap stands for the whole fact. */
  readonly raw?: unknown
}

export type SalvagedConversationEntry =
  | { readonly kind: "entry"; readonly entry: typeof ConversationEntrySchema.Type; readonly ordinal: number; readonly provenance: "salvaged" }
  | { readonly kind: "degraded"; readonly source: DegradedEntrySource }

export type ConversationTreeSalvageResult =
  | { readonly kind: "recovered"; readonly fact: ConversationTreeFact }
  | { readonly kind: "entries"; readonly conversationId: string; readonly items: readonly SalvagedConversationEntry[] }
  | { readonly kind: "degraded"; readonly sources: readonly DegradedEntrySource[] }

/** Decode one historical fact strictly, then apply only the reviewed entry-family salvage. */
export function salvageConversationTreeFact(value: ConversationTreeFactEnvelope): ConversationTreeSalvageResult {
  try {
    return { kind: "recovered", fact: parseConversationTreeFact(value) }
  } catch {
    const knownExcess = salvageKnownExcessFact(value)
    if (knownExcess) return { kind: "recovered", fact: knownExcess }
    const salvaged = salvageEntriesFact(value)
    return salvaged ?? { kind: "degraded", sources: salvageEntryIdentities(value) }
  }
}

function salvageKnownExcessFact(value: ConversationTreeFactEnvelope): ConversationTreeFact | null {
  if (value.type !== "chat.tree.created" || value.version !== 1 || value.actor !== "flywheel") return null
  if (typeof value.payload !== "object" || value.payload === null) return null
  if (!("conversationId" in value.payload) || !("createdAt" in value.payload)) return null
  try {
    return parseConversationTreeFact({
      type: value.type,
      version: value.version,
      actor: value.actor,
      payload: { conversationId: value.payload.conversationId, createdAt: value.payload.createdAt },
    })
  } catch {
    return null
  }
}

function salvageEntriesFact(value: ConversationTreeFactEnvelope): Extract<ConversationTreeSalvageResult, { kind: "entries" }> | null {
  if (value.type !== "chat.entries.appended" || value.version !== 1 || value.actor !== "flywheel") return null
  if (typeof value.payload !== "object" || value.payload === null || !("conversationId" in value.payload) || !("entries" in value.payload)) return null
  if (typeof value.payload.conversationId !== "string" || value.payload.conversationId.length === 0 || !Array.isArray(value.payload.entries) || value.payload.entries.length === 0) return null
  const decodeEntry = Schema.decodeUnknownSync(HistoricalConversationEntrySchema)
  const items = value.payload.entries.map((entry, ordinal): SalvagedConversationEntry => {
    try {
      return { kind: "entry", entry: decodeEntry(entry), ordinal, provenance: "salvaged" }
    } catch {
      return { kind: "degraded", source: salvageEntryIdentity(entry, ordinal) }
    }
  })
  return { kind: "entries", conversationId: value.payload.conversationId, items }
}

function salvageEntryIdentity(entry: unknown, ordinal: number): DegradedEntrySource {
  if (typeof entry !== "object" || entry === null) return { ordinal, raw: entry }
  const sourceEntryId = "id" in entry && typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined
  const sourceParentId = "parentId" in entry && typeof entry.parentId === "string" && entry.parentId.length > 0 ? entry.parentId : undefined
  return { ordinal, ...(sourceEntryId ? { sourceEntryId } : {}), ...(sourceParentId ? { sourceParentId } : {}), raw: entry }
}
function salvageEntryIdentities(value: ConversationTreeFactEnvelope): readonly DegradedEntrySource[] {
  if (value.type !== "chat.entries.appended" || typeof value.payload !== "object" || value.payload === null || !("entries" in value.payload) || !Array.isArray(value.payload.entries)) {
    return [{ ordinal: 0 }]
  }
  const sources = value.payload.entries.map((entry, ordinal) => salvageEntryIdentity(entry, ordinal))
  return sources.length > 0 ? sources : [{ ordinal: 0 }]
}
