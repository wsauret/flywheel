import { createEventProjection, type EventProjection } from "../../../infra/substrate/projection/event-projection.js"
import type { ProjectionPages } from "../../../infra/substrate/projection/projection-pages.js"
import { heldProjection, pinHeldProjection, releaseHeldProjectionWhenUnpinned } from "../../../infra/substrate/projection/projection-registry.js"
import type { DegradedBlock } from "../../../infra/substrate/events/output-blocks.js"
import { asAsyncEventReadSurface, CorruptEventRowError, type AsyncEventReadSurface, type EventStoreReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { resolveToolContentReference, type ContentResolver } from "../../../infra/substrate/runtime-facts/tool-content.js"
import { hydrateStoredImage } from "../../../infra/substrate/stored-images.js"
import { runToCompletion } from "../../../infra/process/task-scheduling.js"
import type { StoredConversationEntry } from "./conversation-entry-schemas.js"
import type { ConversationEntry, MessageEntry } from "./conversation-entry-types.js"
import { TURN_END_ID_PREFIX } from "./turn-end-record.js"
import { admitEntries, chatTreeViolation, entryLink, type AdmissionFrontier, type EntryLink } from "./conversation-entry-admission.js"
import { canChangeToolState, salvageConversationTreeFact, type ConversationTreeFact, type DegradedEntrySource, type ConversationTreeSalvageResult, type InlineConversationTreeFact, type SalvagedConversationEntry } from "./conversation-facts.js"
import { sessionMessageSources, sessionMessageSourcesSync, recoverSessionMessageProducer, type SessionMessageSources } from "../metadata/session-message-sources.js"
import { BranchEvidence, type BranchSelection } from "./indexes/branch-evidence.js"
import { ConversationContextIdentities } from "./indexes/context-identities.js"
import { DegradedTranscriptSequence, type DegradedFrontier, type DegradedTranscriptRecord } from "./indexes/degraded-records.js"
import { ConversationToolState } from "./indexes/tool-state.js"
import { subagentCompletionRunIds } from "./queued-background-notifications.js"

interface ConversationEntrySource {
  readonly position: number
  readonly eventId: string
  readonly entryOrdinal: number
}

export type ConversationTreeTranscriptEntry = ConversationEntry | DegradedTranscriptRecord

/** The part of a durable conversation tree that the agent loop reads at start. */
export type CommittedTree = Pick<ConversationTreeProjectionState, "leafId" | "entriesById"> & {
  readonly toolState?: Pick<ConversationToolState, "snapshot">
}

export type ConversationTreeProjectionState = {
  created: boolean
  conversationId?: string
  createdAt?: string
  /** Projection-owned append-only index shared by state revisions. Entries and
   * captured leaf paths stay unchanged; enumerate the current revision only. */
  readonly entriesById: Readonly<StringMap<ConversationEntry>>
  /** Accepted entries only, with ordinals from the original stored batch.
   * Shares the append-only lifetime and commit boundary of entriesById. */
  readonly entrySourcesById: Readonly<StringMap<ConversationEntrySource>>
  readonly contextIdentities: ConversationContextIdentities
  readonly toolState: ConversationToolState
  /** Run coverage from accepted durable completion entries, across all branches. */
  readonly completedNotificationRunIds: Set<string>
  readonly branchEvidence: BranchEvidence
  leafId: string | null
  /** Store position of the `chat.tree.created` commit, or -1 before it folds.
   *  Floors the interruption sweep: facts written before this conversation
   *  existed belong to other conversations of the same session (a workflow's
   *  earlier steps), and a fresh tree must not report them as its own
   *  interrupted work. */
  createdPosition: number
  /** Store position of the newest commit that carried an assistant entry or
   *  an interruption-boundary record, or -1 when the conversation has
   *  neither.
   *
   *  The boundary between work the conversation accounts for and work an
   *  interrupted turn left behind. It is the assistant commit rather than the
   *  newest commit because a resuming turn commits the user's message first:
   *  a watermark that moved on a user turn would step over the very actions
   *  the next context needs reported. An interruption record moves it too,
   *  because that record accounts for everything before it: without this, a
   *  second interruption before any new assistant commit would recompute the
   *  first record's id, find it present, and go unreported. */
  assistantWatermark: number
  degraded: DegradedTranscriptSequence
  /** How many corrections the fold applied. A correction restates entries
   *  without moving the leaf, so a cache of the branch keys on it too. */
  corrections: number
}

export function branchVisibleTranscriptEntries(
  branch: readonly ConversationEntry[],
  degraded: DegradedTranscriptSequence,
): ConversationTreeTranscriptEntry[] {
  return runToCompletion(branchVisibleTranscriptWork(branch, degraded, degraded.length))
}

/** Walk the selected branch without loading older history after the caller stops.
 * @yields {ConversationEntry} Each entry newest first, up to the root or a missing parent. */
export function* currentBranchNewestFirst(tree: CommittedTree): Generator<ConversationEntry> {
  for (let id = tree.leafId; id;) {
    const entry = tree.entriesById[id]
    if (!entry) break
    yield entry
    id = entry.parentId
  }
}

/** Selects identities held by the current model context, including degraded gaps. */
export function currentContextIdentities(state: ConversationTreeProjectionState) {
  return state.contextIdentities.at(state.leafId)
}

/** A tool's values at this committed selection. A tree without private state starts empty. */
export async function currentToolState(tree: CommittedTree, owner: string) {
  return tree.toolState?.snapshot(tree.leafId, owner) ?? []
}

/** The prefix length is required because projection revisions share the
 * sequence: a later revision appends records that this capture must exclude.
 * Projection replay appends facts by position and each fact's records by entry
 * ordinal, so the sequence is already in transcript order. */
export function* branchVisibleTranscriptWork(
  branch: readonly ConversationEntry[],
  degraded: DegradedTranscriptSequence,
  degradedLength: number,
): Generator<void, ConversationTreeTranscriptEntry[]> {
  const branchIds = new Set<string>()
  for (const entry of branch) { yield; branchIds.add(entry.id) }
  const byAnchor = new Map<string | null, DegradedTranscriptRecord[]>()
  for (const record of degraded.materialize().slice(0, degradedLength)) {
    yield
    if (record.anchorLeafId !== null && !branchIds.has(record.anchorLeafId)) continue
    const records = byAnchor.get(record.anchorLeafId)
    if (records) records.push(record)
    else byAnchor.set(record.anchorLeafId, [record])
  }
  const transcript: ConversationTreeTranscriptEntry[] = [...(byAnchor.get(null) ?? [])]
  for (const entry of branch) {
    yield
    transcript.push(entry, ...(byAnchor.get(entry.id) ?? []))
  }
  return transcript
}

// Historical stores also hold "chat.entry.provisional" and
// "chat.provisionals.discarded", written when an unfinished turn was recorded
// fragment by fragment, and "chat.follow_up_turn.completed", written at the
// end of a user turn that followed a finished workflow. Their absence here is
// the whole compatibility story: the fold selects by type, so an unlisted type
// is never read and an old conversation opens as the committed turns it
// always was.
export const CHAT_TOPOLOGY_FACT_TYPES = ["chat.tree.created", "chat.entries.appended", "chat.reasoning.reported", "chat.reasoning_effort.recorded", "chat.execution_directory.moved", "chat.entries.corrected"] as const
// Only the full tree needs to hydrate private content. It cannot change an entry link.
const CHAT_TREE_FACT_TYPES = [...CHAT_TOPOLOGY_FACT_TYPES, "chat.tool_state.changed"] as const

function conversationTreeKey(conversationId: string): string {
  return `conversation-tree:${conversationId}`
}

export function createConversationTreeProjection(
  reader: AsyncEventReadSurface,
  conversationId: string,
): EventProjection<ConversationTreeProjectionState> {
  return heldProjection(reader, conversationTreeKey(conversationId), () =>
    createEventProjection(reader, conversationTreeDefinition(reader, conversationId)))
}

/** The saved fold's format. Change it with any change to the fold or to a
 *  collection it saves: a build of another version folds the history again. */
const CONVERSATION_TREE_PAGES_VERSION = 2

/** The scalars of a saved fold. Its indexes live in named page collections. */
interface ConversationTreeFrontier {
  readonly created: boolean
  readonly conversationId?: string
  readonly createdAt?: string
  readonly leafId: string | null
  readonly createdPosition: number
  readonly assistantWatermark: number
  readonly corrections: number
  readonly degraded: DegradedFrontier
  readonly toolState: ReturnType<ConversationToolState["frontier"]>
  readonly branch: BranchSelection
}

function treeFrontier(state: ConversationTreeProjectionState): ConversationTreeFrontier {
  // The saved context selection follows the selection, so select the leaf
  // that this save names.
  state.contextIdentities.at(state.leafId)
  return {
    created: state.created,
    ...(state.conversationId === undefined ? {} : { conversationId: state.conversationId }),
    ...(state.createdAt === undefined ? {} : { createdAt: state.createdAt }),
    leafId: state.leafId,
    createdPosition: state.createdPosition,
    assistantWatermark: state.assistantWatermark,
    corrections: state.corrections,
    degraded: state.degraded.frontier(),
    toolState: state.toolState.frontier(),
    branch: state.branchEvidence.selection,
  }
}

/** The tree fold of one conversation. It holds the sender sources and the
 *  pages of its current fold. */
function conversationTreeDefinition(reader: AsyncEventReadSurface, conversationId: string): Parameters<typeof createEventProjection<ConversationTreeProjectionState>>[1] {
  let sources: SessionMessageSources
  let pages: ProjectionPages | undefined
  return {
    aggregateId: `conversation:${conversationId}`,
    factTypes: CHAT_TREE_FACT_TYPES,
    readsToolContent: true,
    seed: async () => { sources = await sessionMessageSources(reader).replay(); return undefined },
    // A fold that starts again in memory has no pages.
    initialState: () => {
      pages = undefined
      return conversationTreeState(reader)
    },
    pages: {
      version: CONVERSATION_TREE_PAGES_VERSION,
      open: (opened) => {
        pages = opened
        return conversationTreeState(reader, opened, opened.manifest<ConversationTreeFrontier>())
      },
      snapshot: treeFrontier,
    },
    reduce: (state, event, content) => reduceConversationTreeEvent(state, event, content, sources, pages),
    reduceCorruptRow: (state, corrupt) => {
      appendDegraded(state, corruptEventEnvelope(corrupt), { ordinal: 0 }, state.leafId, "decode_failure")
      return { ...state }
    },
  }
}

/** Keeps the held tree of one conversation over `reader` out of eviction until
 *  the returned release, which is idempotent. For an owner that captures the
 *  tree and keeps it open, such as a tree storage or a transcript projection:
 *  an eviction would make the next asker fold a second instance of the same
 *  aggregate while the captured one stays live. */
export function pinConversationTreeProjection(reader: AsyncEventReadSurface, conversationId: string): () => void {
  return pinHeldProjection(reader, conversationTreeKey(conversationId))
}

/** Drops the held tree of one conversation over `store`, for an owner whose
 *  session no longer reads it. A tree that a tree storage or a transcript
 *  projection still holds open stays held until that owner disposes, so no
 *  asker folds a second instance of it. */
export function releaseConversationTreeProjection(reader: AsyncEventReadSurface, conversationId: string): void {
  releaseHeldProjectionWhenUnpinned(reader, conversationTreeKey(conversationId))
}

/** An empty fold, or the fold that `saved` and its pages restore. */
function conversationTreeState(reader: AsyncEventReadSurface, pages?: ProjectionPages, saved?: ConversationTreeFrontier): ConversationTreeProjectionState {
  const entriesById = pages?.record<ConversationEntry>("entries") ?? {}
  return {
    created: saved?.created ?? false,
    ...(saved?.conversationId === undefined ? {} : { conversationId: saved.conversationId }),
    ...(saved?.createdAt === undefined ? {} : { createdAt: saved.createdAt }),
    entriesById,
    entrySourcesById: pages?.record<ConversationEntrySource>("entry-sources") ?? {},
    contextIdentities: new ConversationContextIdentities(pages, saved && { leafId: saved.leafId }, entriesById),
    toolState: new ConversationToolState(reader, pages, saved?.toolState),
    completedNotificationRunIds: pages?.set("notification-runs") ?? new Set(),
    branchEvidence: new BranchEvidence(pages, saved?.branch),
    leafId: saved?.leafId ?? null,
    createdPosition: saved?.createdPosition ?? -1,
    assistantWatermark: saved?.assistantWatermark ?? -1,
    degraded: new DegradedTranscriptSequence(pages, saved?.degraded),
    corrections: saved?.corrections ?? 0,
  }
}
/** Synchronous startup recovery uses the same historical fold before async owners exist.
 * The sender sources read every session creation, so a caller that folds many
 * conversations keeps one `sessionMessageSourcesSync` read and passes its result in. */
export function readConversationSnapshotSync(reader: EventStoreReadSurface, conversationId: string, sources: SessionMessageSources = sessionMessageSourcesSync(reader)()): ConversationTreeProjectionState {
  let state = conversationTreeState(asAsyncEventReadSurface(reader))
  for (const fact of reader.readTolerant({ aggregateId: `conversation:${conversationId}`, types: CHAT_TREE_FACT_TYPES })) {
    if (fact instanceof CorruptEventRowError) {
      appendDegraded(state, corruptEventEnvelope(fact), { ordinal: 0 }, state.leafId, "decode_failure")
    } else state = reduceConversationTreeEvent(state, fact, reader.toolContent, sources)
  }
  return state
}

/** Reconstruct an isolated history at one primary boundary. Unlike the live
 * held projection, this state cannot advance while a search awaits indexing. */
export async function readConversationSnapshot(
  reader: AsyncEventReadSurface,
  conversationId: string,
  upperPosition: number,
): Promise<ConversationTreeProjectionState> {
  let state = conversationTreeState(reader)
  const sources = await sessionMessageSources(reader).replay()
  let afterPosition = 0
  while (true) {
    const page = await reader.readPage(
      { aggregateId: `conversation:${conversationId}`, types: CHAT_TREE_FACT_TYPES },
      upperPosition, afterPosition, true,
    )
    for (const fact of page.facts) {
      if (fact instanceof CorruptEventRowError) {
        appendDegraded(state, corruptEventEnvelope(fact), { ordinal: 0 }, state.leafId, "decode_failure")
      } else {
        state = reduceConversationTreeEvent(state, fact, page.toolContent, sources)
      }
    }
    if (page.continuationPosition === null) return state
    afterPosition = page.continuationPosition
  }
}

function corruptEventEnvelope(corrupt: CorruptEventRowError): StoredFact {
  return {
    aggregateId: corrupt.row.aggregateId,
    id: corrupt.row.eventId,
    seq: corrupt.row.seq,
    type: corrupt.row.type,
    version: corrupt.row.version,
    timestamp: corrupt.row.timestamp,
    actor: corrupt.row.actor,
    sessionId: corrupt.row.sessionId,
    payload: { rawPayload: corrupt.row.rawPayload, error: corrupt.message },
    position: corrupt.row.position,
  }
}

function reduceConversationTreeEvent(
  state: ConversationTreeProjectionState,
  event: StoredFact,
  toolContent: ContentResolver,
  sources: SessionMessageSources,
  pages?: ProjectionPages,
): ConversationTreeProjectionState {
  const decoded = salvageReplayEvent(event, toolContent)
  if (decoded.kind === "degraded") {
    for (const source of decoded.sources) appendDegraded(state, event, source, state.leafId, "decode_failure")
    return { ...state }
  }
  if (decoded.kind === "entries") {
    if (event.aggregateId !== `conversation:${decoded.conversationId}`) {
      throw chatTreeViolation(event, "orphan-event", `fact targets conflicting conversation ${decoded.conversationId}`)
    }
    return appendEntries(state, event, decoded.items, sources)
  }
  const fact = decoded.fact
  if (fact.type === "chat.tree.created") {
    if (state.created) {
      appendDegraded(state, event, { ordinal: 0 }, state.leafId)
      return { ...state }
    }
    return {
      ...state,
      created: true,
      conversationId: fact.payload.conversationId,
      createdAt: fact.payload.createdAt,
      createdPosition: event.position,
    }
  }
  requireCreation(state.created, event)

  switch (fact.type) {
    case "chat.entries.appended":
      return appendEntries(state, event, fact.payload.entries, sources)
    // The decoded chat union still holds this historical type, but
    // `CHAT_TREE_FACT_TYPES` never selects it.
    case "chat.follow_up_turn.completed":
      return state
    case "chat.reasoning.reported": {
      const counted: StringMap<ConversationEntry> = {}
      for (const { entryId, reasoningTokens } of fact.payload.counts) {
        const entry = state.entriesById[entryId]
        // A count whose message did not decode has nothing to annotate; the
        // gap of that message's batch already stands in the transcript.
        if (entry?.kind !== "message" || entry.message.kind !== "assistant") continue
        counted[entryId] = { ...entry, message: { ...entry.message, reasoningTokens } }
      }
      // In place, as `appendEntries` commits: the fold owns this index.
      Object.assign(state.entriesById, counted)
      return { ...state }
    }
    case "chat.reasoning_effort.recorded": {
      const recorded: StringMap<ConversationEntry> = {}
      for (const { entryId, reasoningEffort } of fact.payload.efforts) {
        const entry = state.entriesById[entryId]
        // As for a reasoning count: a message that did not decode has nothing to annotate.
        if (entry?.kind !== "message" || entry.message.kind !== "assistant") continue
        recorded[entryId] = { ...entry, message: { ...entry.message, reasoningEffort } }
      }
      Object.assign(state.entriesById, recorded)
      return { ...state }
    }
    case "chat.execution_directory.moved": {
      const moved: StringMap<ConversationEntry> = {}
      for (const { entryId, directory } of fact.payload.moves) {
        const entry = state.entriesById[entryId]
        // As for a reasoning count: a result that did not decode has nothing to annotate.
        if (entry?.kind !== "message" || entry.message.kind !== "toolResult") continue
        moved[entryId] = { ...entry, message: { ...entry.message, executionDirectory: directory } }
      }
      Object.assign(state.entriesById, moved)
      state.branchEvidence.moved(state.entriesById)
      return { ...state }
    }
    case "chat.tool_state.changed": {
      const updates = state.toolState.annotate(event, fact.payload.changes, toolContent, (ordinal) =>
        appendDegraded(state, event, { ordinal, raw: fact.payload.changes[ordinal] }, state.leafId, "decode_failure"), state.entriesById)
      for (const entry of updates) Object.assign(state.entriesById, { [entry.id]: entry })
      return { ...state }
    }
    case "chat.entries.corrected":
      return applyCorrection(state, event, fact.payload.entries, pages)
  }
}

/** Applies one recorded correction where the entry index is built, so every
 *  reader of the fold reads the corrected history (ARCH-SUBSTRATE-012,
 *  ARCH-SUBSTRATE-048). Each entry replaces the entry of its id or, for a new
 *  id, is inserted; the leaf never moves. Only the correction owner records
 *  one, after it checked the corrected exchange, so the fold trusts it.
 *
 *  A restated entry changes an entry that earlier captures hold, so the
 *  correction publishes a new revision of the index instead of writing into
 *  the shared one: a capture taken before it keeps the history it captured.
 *  `corrections` counts the revisions, so a cache of a branch keys on it.
 *  The content identities of every restated entry and of its descendants
 *  are recomputed once for the new revision. A correction is recorded once
 *  per damaged conversation, so this copy is not on a hot path. A saved fold
 *  takes the new revision in a new collection of the same name. */
function applyCorrection(
  state: ConversationTreeProjectionState,
  event: StoredFact,
  entries: readonly ConversationEntry[],
  pages: ProjectionPages | undefined,
): ConversationTreeProjectionState {
  const entriesById: StringMap<ConversationEntry> = Object.assign(pages?.replaceRecord<ConversationEntry>("entries") ?? {}, state.entriesById)
  for (const [ordinal, corrected] of entries.entries()) {
    // Parents come first, so an inserted entry's parent is already indexed.
    if (corrected.parentId !== null && !entriesById[corrected.parentId]) {
      throw chatTreeViolation(event, "orphan-event", `correction entry ${corrected.id} names missing parent ${corrected.parentId}`)
    }
    entriesById[corrected.id] = withFoldedAnnotations(corrected, entriesById[corrected.id])
    if (!state.entrySourcesById[corrected.id]) {
      Object.assign(state.entrySourcesById, { [corrected.id]: Object.freeze({ position: event.position, eventId: event.id, entryOrdinal: ordinal }) })
    }
  }
  const descendants = descendantsInOrder(entriesById, new Set(entries.map((entry) => entry.id)))
  for (const restated of descendants) state.contextIdentities.append(restated, entriesById)
  state.branchEvidence.corrected(state.leafId, entriesById)
  return { ...state, entriesById, toolState: state.toolState.corrected(descendants, state.leafId), corrections: state.corrections + 1 }
}

/** The annotations that their own facts folded into the entry a correction
 *  restates, which the correction does not carry: an assistant entry's
 *  reasoning count and effort, and a tool result's move and private state. */
function withFoldedAnnotations(corrected: ConversationEntry, folded: ConversationEntry | undefined): ConversationEntry {
  if (corrected.kind !== "message" || folded?.kind !== "message") return corrected
  if (corrected.message.kind === "toolResult" && folded.message.kind === "toolResult") {
    const { executionDirectory, toolState, toolUseId } = folded.message
    const message = corrected.message
    const keepState = toolState && message.toolUseId === toolUseId && canChangeToolState(corrected)
    return { ...corrected, message: { ...message, ...(executionDirectory === undefined ? {} : { executionDirectory }), ...(keepState ? { toolState } : {}) } }
  }
  if (corrected.message.kind !== "assistant" || folded.message.kind !== "assistant") return corrected
  const { reasoningTokens, reasoningEffort } = folded.message
  return { ...corrected, message: { ...corrected.message, ...(reasoningTokens === undefined ? {} : { reasoningTokens }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) } }
}

/** The entries `roots` and every entry below them, each after its parent. */
function descendantsInOrder(entriesById: Readonly<StringMap<ConversationEntry>>, roots: ReadonlySet<string>): ConversationEntry[] {
  const children = new Map<string, ConversationEntry[]>()
  for (const entry of Object.values(entriesById)) {
    if (entry.parentId === null) continue
    const siblings = children.get(entry.parentId)
    if (siblings) siblings.push(entry)
    else children.set(entry.parentId, [entry])
  }
  // A root below another root is reached from that root, in parent order.
  const ordered: ConversationEntry[] = []
  const queue = [...roots].flatMap((id) => {
    const entry = entriesById[id]
    return entry && !(entry.parentId !== null && hasAncestorIn(entriesById, entry.parentId, roots)) ? [entry] : []
  })
  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    ordered.push(entry)
    queue.push(...children.get(entry.id) ?? [])
  }
  return ordered
}

function hasAncestorIn(entriesById: Readonly<StringMap<ConversationEntry>>, id: string, set: ReadonlySet<string>): boolean {
  const seen = new Set<string>()
  for (let current: string | null = id; current !== null && !seen.has(current);) {
    if (set.has(current)) return true
    seen.add(current)
    current = entriesById[current]?.parentId ?? null
  }
  return false
}

/** A recovered fact other than the creation needs a readable creation before
 *  it. A salvaged entry batch does not: it stands as recovered history.
 *  @throws {InvariantViolation} When no readable creation came before. */
function requireCreation(created: boolean, event: StoredFact): void {
  if (!created) throw chatTreeViolation(event, "missing-producer-event", "chat.tree.created has not been observed")
}

function appendEntries(
  state: ConversationTreeProjectionState,
  event: StoredFact,
  items: readonly (ConversationEntry | SalvagedConversationEntry)[],
  sources: SessionMessageSources,
): ConversationTreeProjectionState {
  const { admissions, frontier } = admitEntries(event, items, (id) => {
    const entry = state.entriesById[id]
    return entry && entryLink(entry)
  }, { leafId: state.leafId, unreadable: state.degraded.unreadable })
  // The prototype supplies committed lookups without copying history. Own
  // properties hold only this fact's accepted entries until validation ends.
  const entriesById: StringMap<ConversationEntry> = Object.create(state.entriesById)
  const entrySourcesById: StringMap<ConversationEntrySource> = {}
  const degraded: DegradedTranscriptRecord[] = []
  const contextUpdates: (ConversationEntry | DegradedTranscriptRecord)[] = []
  let answered = false
  state.branchEvidence.batch()
  for (const admission of admissions) {
    if (admission.kind === "degraded") {
      const record = degradedRecord(event, admission.source, admission.anchorLeafId, admission.failureClass)
      degraded.push(record)
      contextUpdates.push(record)
      continue
    }
    let entry = admission.entry
    if (entry.kind === "message" && entry.message.kind === "user") {
      const producer = recoverSessionMessageProducer(entry.message.producer, sources)
      if (producer !== entry.message.producer) entry = { ...entry, message: { ...entry.message, producer } }
    }
    entriesById[entry.id] = entry
    entrySourcesById[entry.id] = Object.freeze({ position: event.position, eventId: event.id, entryOrdinal: admission.ordinal })
    contextUpdates.push(entry)
    if (entry.kind === "message" && entry.message.kind === "assistant") answered = true
    // Recognized by id: turn-end records (a crash, a pause, Escape) carry the
    // prefix, and a durable flag on the entry would be a schema change every
    // reader pays for. Records written before the prefix existed simply do
    // not move the watermark, which is the pre-fix behavior.
    if (entry.id.startsWith(TURN_END_ID_PREFIX)) answered = true
  }
  Object.assign(state.entriesById, entriesById)
  Object.assign(state.entrySourcesById, entrySourcesById)
  state.toolState.append(event.seq, contextUpdates.filter(update => update.kind !== "degraded"))
  for (const update of contextUpdates) {
    if (update.kind === "degraded") state.contextIdentities.appendGap(update.anchorLeafId, JSON.stringify(update.raw))
    else {
      state.contextIdentities.append(update, state.entriesById)
      state.branchEvidence.append(update, state.entriesById)
      // This append-only set shares the accepted-entry index's commit boundary.
      for (const id of subagentCompletionRunIds(update.id)) state.completedNotificationRunIds.add(id)
    }
  }
  for (const record of degraded) state.degraded.append(record)
  return { ...state, leafId: frontier.leafId, ...(answered ? { assistantWatermark: event.position } : {}) }
}

/** The links of a conversation's accepted entries and where their admission
 *  stands: what deciding the admission of later entries reads, without any
 *  message text. `admitTreeFact` advances it. */
export interface ConversationTopology {
  readonly links: Map<string, EntryLink>
  frontier: AdmissionFrontier
  /** Whether a readable creation was admitted. */
  created: boolean
}

export function newConversationTopology(): ConversationTopology {
  return { links: new Map(), frontier: { leafId: null, unreadable: false }, created: false }
}

/** Advances `topology` by one row of `CHAT_TOPOLOGY_FACT_TYPES` as the tree fold
 *  reads it, and returns the links of the entries that the conversation
 *  accepted from it. `toolContent` must resolve the row's references: a
 *  batch whose referenced text does not verify is one gap, as in the tree.
 *  @throws {InvariantViolation} Where the tree fold throws for the same row. */
export function admitTreeFact(topology: ConversationTopology, row: StoredFact | CorruptEventRowError, toolContent: ContentResolver): readonly EntryLink[] {
  if (row instanceof CorruptEventRowError) {
    topology.frontier = { ...topology.frontier, unreadable: true }
    return []
  }
  const decoded = salvageReplayEvent(row, toolContent)
  if (decoded.kind === "recovered") {
    if (decoded.fact.type === "chat.tree.created") {
      topology.created = true
      return []
    }
    requireCreation(topology.created, row)
  }
  if (decoded.kind === "recovered" && decoded.fact.type === "chat.entries.corrected") {
    // A correction restates links in place and adds no tool call, as in the tree.
    for (const entry of decoded.fact.payload.entries) topology.links.set(entry.id, entryLink(entry))
    return []
  }
  const items = decoded.kind === "degraded" ? decoded.sources.map((source) => ({ kind: "degraded" as const, source }))
    : decoded.kind === "entries" ? decoded.items
    : decoded.fact.type === "chat.entries.appended" ? decoded.fact.payload.entries
    : []
  const { admissions, frontier } = admitEntries(row, items, (id) => topology.links.get(id), topology.frontier)
  topology.frontier = frontier
  return admissions.flatMap((admission) => {
    if (admission.kind === "degraded") return []
    topology.links.set(admission.entry.id, admission.link)
    return [admission.link]
  })
}


function appendDegraded(
  state: ConversationTreeProjectionState,
  event: StoredFact,
  source: DegradedEntrySource,
  anchorLeafId: string | null,
  failureClass: DegradedBlock["failureClass"] = "structural_violation",
): void {
  const record = degradedRecord(event, source, anchorLeafId, failureClass)
  state.degraded.append(record)
  if (event.type !== "chat.tool_state.changed") state.contextIdentities.appendGap(anchorLeafId, JSON.stringify(record.raw))
}

function degradedRecord(
  event: StoredFact,
  source: DegradedEntrySource,
  anchorLeafId: string | null,
  failureClass: DegradedBlock["failureClass"] = "structural_violation",
): DegradedTranscriptRecord {
  return {
    kind: "degraded",
    event: { aggregateId: event.aggregateId, type: event.type, version: event.version, position: event.position },
    ...(source.sourceEntryId ? { sourceEntryId: source.sourceEntryId } : {}),
    ...(source.sourceParentId ? { sourceParentId: source.sourceParentId } : {}),
    ordinal: source.ordinal,
    // A gap carries exactly the bytes it stands for, so a batch of k
    // unreadable entries holds each entry once, not the whole fact k times.
    raw: "raw" in source ? source.raw : event,
    anchorLeafId,
    block: {
      kind: "degraded",
      id: `${event.aggregateId}:${event.position}:${source.ordinal}`,
      factFamily: "chat_tree",
      failureClass,
      eventType: event.type,
      eventVersion: event.version,
      eventPosition: event.position,
      notice: "Part of this transcript could not be displayed.",
      timestamp: event.timestamp,
    },
  }
}

type InlineConversationTreeSalvageResult =
  | { readonly kind: "recovered"; readonly fact: InlineConversationTreeFact }
  | Extract<ConversationTreeSalvageResult, { kind: "entries" | "degraded" }>

/** The single entry parse point of the fold: decode the fact, then hydrate
 *  reference-capable history to exact text without changing version or provenance so every
 *  downstream consumer - transcript, block projection, branch history,
 *  model-context rebuild, recall render - receives only the inline shape. */
function salvageReplayEvent(event: StoredFact, toolContent: ContentResolver): InlineConversationTreeSalvageResult {
  const decoded = salvageConversationTreeFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
  const payload = event.payload
  const conversationId = typeof payload === "object" && payload !== null && "conversationId" in payload ? payload.conversationId : undefined
  if (typeof conversationId === "string" && event.aggregateId !== `conversation:${conversationId}`) {
    throw chatTreeViolation(event, "orphan-event", `fact targets conflicting conversation ${conversationId}`)
  }
  if (decoded.kind !== "recovered") return decoded
  try {
    return { kind: "recovered", fact: hydrateConversationTreeFact(decoded.fact, event, toolContent) }
  } catch {
    return { kind: "degraded", sources: [{ ordinal: 0 }] }
  }
}

/** Resolve reference-capable entries to sha256-verified inline text while
 *  preserving the fact's version and message provenance. */
function hydrateConversationTreeFact(
  fact: ConversationTreeFact,
  event: StoredFact,
  toolContent: ContentResolver,
): InlineConversationTreeFact {
  if (fact.type === "chat.entries.corrected") {
    return { ...fact, payload: { ...fact.payload, entries: fact.payload.entries.map((entry) => hydrateConversationEntry(entry, event, toolContent)) } }
  }
  if (fact.type !== "chat.entries.appended" || fact.version === 1) return fact
  return {
    type: fact.type,
    version: fact.version,
    actor: fact.actor,
    payload: {
      conversationId: fact.payload.conversationId,
      entries: fact.payload.entries.map((entry) => hydrateConversationEntry(entry, event, toolContent)),
    },
  }
}

function hydrateConversationEntry(entry: StoredConversationEntry, event: StoredFact, toolContent: ContentResolver): ConversationEntry {
  if (entry.kind !== "message") return entry
  const message = entry.message
  const at = { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId }
  if (message.kind === "user") {
    if (typeof message.content === "string") return { ...entry, message: { ...message, content: message.content } }
    const content = message.content.map((part) => part.type === "image_reference" ? hydrateStoredImage(toolContent, event.sessionId, part, at) : part)
    return { ...entry, message: { ...message, content } }
  }
  if (message.kind !== "toolResult") return { ...entry, message }
  const hydrated: MessageEntry["message"] = {
    ...message,
    content: message.content.map((part) => {
      if (part.type === "image_reference") return hydrateStoredImage(toolContent, event.sessionId, part, at)
      if (part.type !== "text_reference") return part
      return { type: "text" as const, text: resolveToolContentReference(toolContent, event.sessionId, part, at) }
    }),
  }
  return { ...entry, message: hydrated }
}

interface StringMap<T> { [key: string]: T }
