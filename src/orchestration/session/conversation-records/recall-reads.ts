import type { Database } from "bun:sqlite"
import { CorruptEventRowError, type AsyncEventReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { indexRowAtOrAfter, indexRowidEnd, matchingRowsBetween, type RecallRowFilter } from "../../../infra/substrate/store/conversation-recall-search.js"
import { CHECKPOINT_TOOL_NAMES } from "../../../infra/definitions/agent-assets/session-notes.js"
import { branchVisibleTranscriptEntries, readConversationSnapshot } from "../conversation/conversation-projection.js"
import type { DegradedTranscriptRecord } from "../conversation/indexes/degraded-records.js"
import { walkBranchFromLeaf, type BranchWalkGap } from "../conversation/tree/conversation-tree-context.js"
import type { ConversationEntry } from "../conversation/conversation-entry-types.js"
import {
  parseRecallTime,
  recallUntilExclusive,
  RECALL_EXPAND_MAX,
  RECALL_READ_MAX_LIMIT,
  type RecallEntryReference,
  type RecallHit,
  type RecallInput,
  type RecallResult,
  type RecallRole,
} from "../../../protocol/transcript/conversation-recall.js"
import { renderRecallEntry, renderRecallEntryText } from "./conversation-recall-render.js"

const DEFAULT_RECENT = 25
/** The characters that one range read returns across its entries: as many as the largest expand. */
const RANGE_BUDGET = RECALL_EXPAND_MAX * RECALL_READ_MAX_LIMIT
/** Fact timestamps do not rise strictly with positions: concurrent writers commit out of timestamp order (by up to
 *  276 s in a 12.4M-row store, and by 6.8 s in this project's index). A date bound treats the rows within this margin
 *  of it as undecided and reads each one's fact time; the event search uses the same bound. */
const TIMESTAMP_POSITION_MARGIN_MS = 600_000

export type RecallEntry = ConversationEntry | DegradedTranscriptRecord

/** One conversation's readable entries in a scope's order; an entry's coordinate is its place in `ordered`. */
export interface ScopedEntries {
  readonly ordered: readonly RecallEntry[]
  readonly indexById: ReadonlyMap<string, number>
  readonly entryById: ReadonlyMap<string, RecallEntry>
  /** Every entry of the conversation, on any branch. */
  readonly entriesById: { readonly [id: string]: ConversationEntry }
}

/** What one recall call does. An explicit `action` decides it; without one, a query searches, `from` or `expand`
 *  reads, and anything else shows the newest entries, or in project scope lists the root chats. */
export type RecallOperation =
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "read" }
  | { readonly kind: "list" }
  | { readonly kind: "recent" }

/** The operation of `input`, or a refusal when an explicit action lacks its operands or has another action's. */
export function resolveRecallOperation(input: RecallInput): RecallOperation | { readonly refusal: string } {
  const query = input.query?.trim() ?? ""
  const reads = input.from !== undefined || (input.expand ?? []).length > 0
  switch (input.action) {
    case "search":
      if (!query) return { refusal: "Action search needs a query." }
      if (reads) return { refusal: "Action search takes no from or expand. Use action read to read entries." }
      return { kind: "search", query }
    case "read":
      if (query) return { refusal: "Action read takes no query. Use action search to search." }
      if (!reads) return { refusal: "Action read needs from or expand." }
      return { kind: "read" }
    case "list":
      if (reads || input.conversation !== undefined) return { refusal: "Action list takes no from, expand, or conversation." }
      return { kind: "list" }
    case undefined:
      if (query) return { kind: "search", query }
      if (reads) return { kind: "read" }
      return input.scope === "project" && input.conversation === undefined ? { kind: "list" } : { kind: "recent" }
  }
}

/** Fold one conversation at `upperPosition` and order its readable entries for `scope`. With `foreign`, for a reader
 *  that does not own the conversation, the entries that `ownerOnlyEntryIds` names are left out. */
export async function readScopedEntries(
  reader: AsyncEventReadSurface,
  conversationId: string,
  scope: "lineage" | "all",
  upperPosition: number,
  options: { readonly foreign?: boolean } = {},
): Promise<ScopedEntries> {
  const state = await readConversationSnapshot(reader, conversationId, upperPosition)
  const walked = scope === "lineage"
    ? walkBranchFromLeaf(state.entriesById, state.leafId, (gap) => onGap(conversationId, gap))
    : topoFlatten(state.entriesById)
  const hidden = options.foreign === true ? ownerOnlyEntryIds(Object.values(state.entriesById)) : undefined
  const raw = hidden ? walked.filter((entry) => !hidden.has(entry.id)) : walked
  const readable = raw.filter(isRecallable)
  const readableIds = new Set(readable.map((entry) => entry.id))
  const visible = branchVisibleTranscriptEntries(raw, state.degraded)
  const degraded = visible.filter((entry): entry is DegradedTranscriptRecord => entry.kind === "degraded")
    .filter((record) => record.sourceEntryId !== undefined && !readableIds.has(record.sourceEntryId))
  const ordered = [...readable, ...degraded].sort(compareRecallEntries)
  return {
    ordered,
    indexById: new Map(ordered.map((entry, index) => [sourceIdentity(entry), index])),
    entryById: new Map(ordered.map((entry) => [sourceIdentity(entry), entry])),
    entriesById: state.entriesById,
  }
}

/** The entries that only the conversation's own agent reads, because they restate or return its checkpoint and brief
 *  (PI-AGENT-010, PI-AGENT-145): every compaction, the opening of each context reset (`contextOpeningIds`), and the
 *  result of each checkpoint tool call. */
function ownerOnlyEntryIds(entries: readonly ConversationEntry[]): ReadonlySet<string> {
  const checkpointCalls = new Set(entries.flatMap((entry) => entry.kind === "message" && entry.message.kind === "assistant" && typeof entry.message.content !== "string"
    ? entry.message.content.flatMap((block) => block.type === "tool_use" && CHECKPOINT_TOOL_NAMES.has(block.name) ? [block.id] : [])
    : []))
  const hidden = new Set(contextOpeningIds(entries))
  for (const entry of entries) {
    if (entry.kind === "compaction") hidden.add(entry.id)
    else if (entry.kind === "message" && entry.message.kind === "toolResult" && checkpointCalls.has(entry.message.toolUseId)) hidden.add(entry.id)
  }
  return hidden
}

type TreeLink = Pick<ConversationEntry, "id" | "parentId" | "kind" | "timestamp">

/** The opening messages of each context reset among `entries`: the chain of messages that
 *  `ConversationTree.appendCompaction` writes after its compaction, each the child of the one before, all with the
 *  compaction's timestamp. A later turn, also one that a fork copied in the same fact, has its own timestamp, so it is
 *  not an opening. */
export function contextOpeningIds(entries: readonly TreeLink[]): ReadonlySet<string> {
  const children = Map.groupBy(entries, (entry) => entry.parentId)
  const openings = new Set<string>()
  for (const compaction of entries) {
    if (compaction.kind !== "compaction") continue
    let parentId = compaction.id
    for (;;) {
      const child = children.get(parentId)?.find((entry) => entry.kind === "message" && entry.timestamp === compaction.timestamp)
      if (child === undefined) break
      openings.add(child.id)
      parentId = child.id
    }
  }
  return openings
}

function sourceIdentity(entry: RecallEntry): string {
  if (entry.kind !== "degraded") return entry.id
  if (entry.sourceEntryId === undefined) throw new Error("recall: degraded transcript record has no validated source identity")
  return entry.sourceEntryId
}

function compareRecallEntries(left: RecallEntry, right: RecallEntry): number {
  if (left.kind === "degraded" && right.kind === "degraded") return left.event.position - right.event.position || left.ordinal - right.ordinal
  if (left.kind === "degraded") return 1
  if (right.kind === "degraded") return -1
  return 0
}

function isRecallable(entry: ConversationEntry): boolean {
  if (entry.kind === "leaf" || entry.kind === "session_info") return false
  if (entry.kind === "message" && entry.displayOnly === true) return false
  return true
}

function onGap(conversationId: string, gap: BranchWalkGap): never {
  throw new Error(gap.kind === "leaf"
    ? `recall: conversation ${conversationId} has no leaf entry ${gap.leafEntryId}`
    : `recall: entry ${gap.childId} references missing parent ${gap.parentId}`)
}

// Deterministic parent-before-child topological flatten of the projection:
// roots by insertion order, pre-order DFS children by insertion order. Re-runs
// over the same projection produce identical #index assignments.
//
// Iterative (explicit stack) rather than recursive: a long linear conversation
// chain is a degenerate tree of depth N, and recursion would overflow the call
// stack on a deep chain. The stack is seeded with the roots in reverse insertion
// order and each node's children are pushed in reverse insertion order, so nodes
// pop in forward insertion order - producing the same pre-order, parent-before-
// child sequence the recursive form did.
function topoFlatten(entriesById: { readonly [id: string]: ConversationEntry }): ConversationEntry[] {
  const childrenByParent = new Map<string | null, ConversationEntry[]>()
  for (const entry of Object.values(entriesById)) {
    const bucket = childrenByParent.get(entry.parentId)
    if (bucket) bucket.push(entry)
    else childrenByParent.set(entry.parentId, [entry])
  }
  const ordered: ConversationEntry[] = []
  const stack = [...(childrenByParent.get(null) ?? [])].toReversed()
  while (stack.length > 0) {
    // SAFETY: guarded by stack.length > 0, so pop() returns a ConversationEntry.
    const entry = stack.pop()!
    ordered.push(entry)
    const children = childrenByParent.get(entry.id)
    if (children) for (let i = children.length - 1; i >= 0; i--) {
      // SAFETY: i is bounded by [0, children.length), so the index is in range.
      stack.push(children[i]!)
    }
  }
  return ordered
}

export function renderRecallRecord(entry: RecallEntry, index: number): RecallHit {
  if (entry.kind !== "degraded") return renderRecallEntry(entry, index)
  return { index, entryId: sourceIdentity(entry), role: "degraded", summary: entry.block.notice }
}

function expandedRecallRecord(entry: RecallEntry, index: number, offset: number, limit: number): RecallHit {
  const text = entry.kind === "degraded" ? entry.block.notice : renderRecallEntryText(entry)
  const end = Math.min(text.length, offset + limit)
  const reference = renderRecallRecord(entry, index)
  return {
    index,
    entryId: reference.entryId,
    role: reference.role,
    ...(reference.files ? { files: reference.files } : {}),
    text: text.slice(offset, end),
    offset,
    totalLength: text.length,
    ...(end < text.length ? { nextOffset: end } : {}),
  }
}

function resolveReference(scoped: ScopedEntries, reference: RecallEntryReference): number | undefined {
  if (typeof reference === "string") return scoped.indexById.get(reference)
  return Number.isInteger(reference) && reference < scoped.ordered.length ? reference : undefined
}

export function expandResult(scoped: ScopedEntries, expand: readonly RecallEntryReference[], offset: number, limit: number): RecallResult {
  const invalidExpand: RecallEntryReference[] = []
  const hits: RecallHit[] = []
  for (const requested of expand) {
    const index = resolveReference(scoped, requested)
    // SAFETY: resolveReference answers only coordinates inside `ordered`.
    if (index === undefined) invalidExpand.push(requested)
    else hits.push(expandedRecallRecord(scoped.ordered[index]!, index, offset, Math.min(limit, RECALL_READ_MAX_LIMIT)))
  }
  return invalidExpand.length > 0 ? { hits, invalidExpand } : { hits }
}

/** `count` entries from `from` in scope order, each cut so that all of them stay within one call's budget, and the
 *  coordinate that continues the read when more follow. */
export function rangeResult(scoped: ScopedEntries, from: RecallEntryReference, count: number, limit: number | undefined): RecallResult {
  const start = resolveReference(scoped, from)
  if (start === undefined) return { hits: [], invalidExpand: [from] }
  const slice = scoped.ordered.slice(start, start + count)
  const perEntry = Math.min(limit ?? RECALL_READ_MAX_LIMIT, Math.floor(RANGE_BUDGET / slice.length))
  const end = start + slice.length
  return {
    hits: slice.map((entry, index) => expandedRecallRecord(entry, start + index, 0, perEntry)),
    ...(end < scoped.ordered.length ? { nextIndex: end } : {}),
  }
}

export function recentResult(scoped: ScopedEntries): RecallResult {
  const first = Math.max(0, scoped.ordered.length - DEFAULT_RECENT)
  return { hits: scoped.ordered.slice(first).map((entry, index) => renderRecallRecord(entry, first + index)) }
}

const INDEX_ROLES = {
  user: ["user"],
  assistant: ["assistant"],
  tool: ["tool_result"],
  summary: ["compaction", "branch_summary"],
} as const satisfies { readonly [role in RecallRole]: readonly string[] }

/** The index rows that a search of `scope` keeps: `roles` (or `defaultRoles`; neither keeps every role), and the rows
 *  whose fact was written from `since` up to `until`. The bounds map to a rowid window widened by the margin, and each
 *  matching row inside the margin is decided by its own fact time, so the page and the count see exactly the rows of
 *  the dates. */
export async function searchRowFilter(
  db: Database,
  reader: AsyncEventReadSurface,
  input: Pick<RecallInput, "roles" | "since" | "until">,
  scope: { readonly match: string; readonly conversationIds: ReadonlySet<string>; readonly upperPosition: number },
  defaultRoles?: readonly RecallRole[],
): Promise<RecallRowFilter> {
  const roles = input.roles ?? defaultRoles
  return {
    ...(roles ? { roles: roles.flatMap((role) => INDEX_ROLES[role]) } : {}),
    ...await dateRowFilter(db, reader, input, scope),
  }
}

/** The rowid window and the excluded rows of `since` and `until` (`searchRowFilter`). */
export async function dateRowFilter(
  db: Database,
  reader: AsyncEventReadSurface,
  input: Pick<RecallInput, "since" | "until">,
  scope: { readonly match: string; readonly conversationIds: ReadonlySet<string>; readonly upperPosition: number },
): Promise<Pick<RecallRowFilter, "rowidFloor" | "rowidCeiling" | "excludedRowids">> {
  const since = input.since === undefined ? undefined : parseRecallTime(input.since)
  const until = input.until === undefined ? undefined : recallUntilExclusive(input.until)
  if (since === undefined && until === undefined) return {}
  const bounds = (time: number) => Promise.all([firstRowidAt(db, reader, time - TIMESTAMP_POSITION_MARGIN_MS), firstRowidAt(db, reader, time + TIMESTAMP_POSITION_MARGIN_MS)])
  const [sinceOuter, sinceInner] = since === undefined ? [] : await bounds(since)
  const [untilInner, untilOuter] = until === undefined ? [] : await bounds(until)
  const ranges = [
    ...(sinceOuter === undefined || sinceInner === undefined ? [] : [{ from: sinceOuter, to: sinceInner }]),
    ...(untilInner === undefined || untilOuter === undefined ? [] : [{ from: untilInner, to: untilOuter }]),
  ]
  const undecided = matchingRowsBetween(db, { ...scope, ranges })
  const times = await factTimes(reader, [...new Set(undecided.map((row) => row.sourcePosition))])
  const excludedRowids = undecided.flatMap((row) => {
    // SAFETY: factTimes answers every position that the index holds.
    const time = times.get(row.sourcePosition)!
    return (since !== undefined && time < since) || (until !== undefined && time >= until) ? [row.rowid] : []
  })
  return {
    ...(sinceOuter === undefined ? {} : { rowidFloor: sinceOuter }),
    ...(untilOuter === undefined ? {} : { rowidCeiling: untilOuter }),
    ...(excludedRowids.length > 0 ? { excludedRowids } : {}),
  }
}

/** The first index rowid whose fact was written at or after `time`, by binary search over index rowids, which follow
 *  primary positions. Fact times out of position order by less than the margin leave every row past the answer at
 *  most a margin before `time`, and every row before it at most a margin after `time`. */
async function firstRowidAt(db: Database, reader: AsyncEventReadSurface, time: number): Promise<number> {
  let low = 1
  let high = indexRowidEnd(db)
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const row = indexRowAtOrAfter(db, middle)
    if (row === null) {
      high = middle
      continue
    }
    // SAFETY: factTimes answers every position that the index holds.
    if ((await factTimes(reader, [row.sourcePosition])).get(row.sourcePosition)! >= time) high = middle
    else low = row.rowid + 1
  }
  return low
}

/** The write time of each fact at `positions`, in one read. */
async function factTimes(reader: AsyncEventReadSurface, positions: readonly number[]): Promise<ReadonlyMap<number, number>> {
  const times = new Map<number, number>()
  let after = 0
  while (positions.length > times.size) {
    const page = await reader.readPage({ positions }, undefined, after, true, "deferred")
    for (const fact of page.facts) times.set(fact instanceof CorruptEventRowError ? fact.row.position : fact.position, fact instanceof CorruptEventRowError ? fact.row.timestamp : fact.timestamp)
    if (page.continuationPosition === null) break
    after = page.continuationPosition
  }
  const missing = positions.find((position) => !times.has(position))
  if (missing !== undefined) throw new Error(`recall: indexed position ${missing} has no fact`)
  return times
}
