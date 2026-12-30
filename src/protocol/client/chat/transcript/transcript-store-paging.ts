import type { FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockEntryKeys, blockIdentity } from "../../../transcript/block-identity.js"
import type { HydratedOutputRange, OutputRangeAnchor } from "../../../transcript/transcript-protocol-types.js"
import type { OutputDelta } from "../../../transcript/output-protocol-types.js"
import { foldAgentGroupBlock, totalBlocksAfterDelta } from "./transcript-delta.js"
import { READING } from "../../../runtime/reading.js"
import type { ResidentBody, TranscriptReader, TranscriptView } from "./transcript-view.js"
import type { RuntimePosition } from "../../../runtime/runtime-ui-protocol-types.js"
import { watchEventLineCount } from "../../../../infra/substrate/events/output-blocks.js"

/** Insert identity can refresh without growing the window, so its applied
 * length, not its operation count, determines the total. */
export function totalAfterDelta(view: TranscriptView, { delta, before }: WindowDelta, appliedLength: number): number {
  if (!delta.blocks.some((change) => change.kind === "insert")) return before + totalBlocksAfterDelta(view.totalBlocks, delta)
  // A detached window ends before the total, so only its own growth moves it.
  const end = view.atTail ? (view.startBlockIndex ?? 0) + appliedLength : view.totalBlocks + appliedLength - view.blocks.length
  return before + Math.max(view.totalBlocks, end)
}

/** Retains fetched children when a bounded wire tail updates their owner. */
export function foldHydratedGroups(groups: TranscriptView["groups"], next: FrontendOutputBlock): TranscriptView["groups"] {
  const hydrated = next.kind === "agentGroup" ? groups[next.id] : undefined
  if (next.kind !== "agentGroup" || hydrated === undefined) return groups
  const folded = foldAgentGroupBlock({ ...next, children: [...hydrated.children] }, next)
  return folded.kind === "agentGroup" ? { ...groups, [next.id]: { children: folded.children, total: next.totalToolCount } } : groups
}

/** The identity of the block among `blocks` that a chat entry produced. */
function holding(blocks: readonly FrontendOutputBlock[], entryId: string): string | undefined {
  const block = blocks.find((candidate) => blockEntryKeys(blockIdentity(candidate)).includes(entryId))
  return block === undefined ? undefined : blockIdentity(block)
}

/** A string names a chat entry or, in block mode, an exact identity.
 *  A cancellable jump names an absolute slot or an exact identity. */
export type AroundTarget =
  | string
  | { readonly blockIndex: number; readonly signal: AbortSignal }
  | { readonly blockId: string; readonly signal: AbortSignal }

/** The resident identity that shows `target`, if the window holds it. */
export function residentTarget(view: TranscriptView, index: ReadonlyMap<string, number>, target: AroundTarget, mode: "block" | undefined): string | undefined {
  if (typeof target !== "string" && "blockIndex" in target) {
    const block = view.blocks[target.blockIndex - (view.startBlockIndex ?? 0)]
    return block && blockIdentity(block)
  }
  if (typeof target === "string" && mode !== "block") return holding(view.blocks, target)
  const id = typeof target === "string" ? target : target.blockId
  return index.has(id) ? id : undefined
}

/** The range anchor that reads `target`. An entry can start with an
 *  invocation divider; only an exact span guarantees that the matching row
 *  survives even a one-block budget. */
export function aroundAnchor(target: AroundTarget, mode: "block" | undefined): OutputRangeAnchor {
  if (typeof target !== "string" && "blockIndex" in target) return { kind: "atIndex", blockIndex: target.blockIndex }
  if (typeof target === "string" && mode !== "block") return { kind: "around", entryId: target }
  return { kind: "residentSpan", blockIds: [typeof target === "string" ? target : target.blockId], candidates: [] }
}

/** Builds the same bounded request for tail, anchor, and paging reads. */
export function transcriptRangeRequest(anchor: OutputRangeAnchor, maxBlocks: number, maxBytes: number, includeThinkingContent: (() => boolean) | undefined) {
  return { anchor, maxBlocks, maxBytes, ...(includeThinkingContent === undefined ? {} : { includeThinkingContent: includeThinkingContent() }) }
}

/** The window of a store that holds nothing yet. */
export const EMPTY_TRANSCRIPT_VIEW: TranscriptView = {
  appliedOutputPosition: null,
  atTail: true,
  hasNewer: false,
  blocks: [],
  streamingToolText: {},
  bodies: {},
  groups: {},
  groupRequests: {},
  startBlockIndex: null,
  totalBlocks: 0,
  visibleMessageCount: 0,
  streamingOutputChars: 0,
  hasBefore: false,
  consistencyToken: null,
}

/** An authoritative window with its causal position and optional tail proof. */
export interface ReadWindow {
  readonly range: Extract<HydratedOutputRange, { readonly kind: "ok" }>
  readonly totalBlocks: number
  readonly visibleMessageCount: number
  readonly snapshotPosition: RuntimePosition
  readonly settlementRecovery: string | undefined
}

/** Convert one authoritative read into current coordinates, retaining only
 * unchanged body owners. Cursor seeding remains the store's responsibility. */
export function windowFromRead(tail: ReadWindow, previous: TranscriptView, index: ReadonlyMap<string, number>): TranscriptView {
  const blocks = tail.range.blocks
  const unchangedGroups = new Set(blocks.filter((block) => block.kind === "agentGroup" && unchangedOwner(previous, index, block)).map(bodyId))
  return {
    appliedOutputPosition: tail.snapshotPosition,
    atTail: !tail.range.window.hasAfter,
    hasNewer: tail.range.window.hasAfter,
    blocks,
    streamingToolText: tail.range.streamingToolText,
    bodies: previous.bodies,
    groups: retainPayloads(previous.groups, (id) => unchangedGroups.has(id)),
    groupRequests: previous.groupRequests,
    startBlockIndex: tail.range.window.startBlockIndex,
    totalBlocks: tail.totalBlocks,
    visibleMessageCount: tail.visibleMessageCount,
    streamingOutputChars: tail.range.streamingOutputChars,
    hasBefore: tail.range.window.hasBefore,
    consistencyToken: tail.range.consistencyToken,
  }
}

/** A read around an entry that does not reach the live end, as a page of
 *  history: it proves no live coverage and keeps every fetched payload. */
export function detachedWindowFromRead(read: ReadWindow, previous: TranscriptView): TranscriptView {
  const { range } = read
  return {
    appliedOutputPosition: null,
    atTail: false,
    hasNewer: true,
    blocks: range.blocks,
    streamingToolText: range.streamingToolText,
    bodies: previous.bodies,
    groups: previous.groups,
    groupRequests: previous.groupRequests,
    startBlockIndex: range.window.startBlockIndex,
    totalBlocks: read.totalBlocks,
    visibleMessageCount: read.visibleMessageCount,
    streamingOutputChars: range.streamingOutputChars,
    hasBefore: range.window.hasBefore,
    consistencyToken: range.consistencyToken,
  }
}

/** Whether the view shows no blocks while its counts say the session has
 *  output: an empty pane that a person would read as a lost transcript. */
export function showsNothingOfOutput(view: TranscriptView): boolean {
  return view.blocks.length === 0 && (view.totalBlocks > 0 || view.visibleMessageCount > 0)
}

/** How many blocks name each edge of a recovered window. A restart retires the
 * rows that only the runtime held, such as an unfinished message, and an edge
 * named by one of those alone would take the surviving rows beside it along.
 * Naming every block instead would send a request near the bound on input that
 * a connection buffers. */
const SPAN_EDGE_BLOCKS = 8

/** Exact identities, not the old coordinate revision, choose recovery. A reader
 * away from the live end keeps every loaded row, so the anchor spans the whole
 * resident window. It names the visible blocks too, which stay protected when
 * an edge has retired. A visible block outside the window is one that the
 * client has yet to repaint, and would stretch the span to a place it left. */
export function recoveryAnchor(view: TranscriptView, index: ReadonlyMap<string, number>, reader: TranscriptReader | undefined, latest: boolean): OutputRangeAnchor {
  if (latest || view.blocks.length === 0 || reader?.following !== false) return { kind: "tail" }
  const blockIds = new Set([
    ...view.blocks.slice(0, SPAN_EDGE_BLOCKS).map(blockIdentity),
    ...reader.blockIds.filter((id) => index.has(id)),
    ...view.blocks.slice(-SPAN_EDGE_BLOCKS).map(blockIdentity),
  ])
  return { kind: "residentSpan", blockIds: [...blockIds], candidates: [] }
}

/** The blocks that `read` recovered for a reader away from the live end. */
export function recoveredSpan(read: ReadWindow): readonly string[] {
  return read.range.anchor.kind === "residentSpan" ? read.range.anchor.blockIds : []
}

/** A reader can move while a read is pending. Only its current destination may
 * replace the presentation that is still on screen. */
export function readerAccepts(read: ReadWindow, view: TranscriptView, index: ReadonlyMap<string, number>, reader: TranscriptReader | undefined, latest: boolean): boolean {
  const anchor = recoveryAnchor(view, index, reader, latest)
  return anchor.kind === "residentSpan" ? coversResidentSpan(read.range, anchor) : read.range.anchor.kind !== "residentSpan"
}

/** Explicit eviction is subject to the same reader protection as a page commit. */
export function protectedCut(cut: number, start: number | null, index: ReadonlyMap<string, number>, reader: TranscriptReader | undefined): number {
  if (reader?.following !== false || start === null) return cut
  let protectedIndex = cut
  for (const id of reader.blockIds) {
    const local = index.get(id)
    if (local !== undefined) protectedIndex = Math.min(protectedIndex, start + local)
  }
  return protectedIndex
}

/** A live delta as one window takes it. */
interface WindowDelta {
  /** The operations the window applies, in the coordinates it had before the delta. */
  readonly delta: OutputDelta
  /** New rows before the window. They move its start and its total, and none of its blocks. */
  readonly before: number
}

/** Splits a delta at the window's start, because a background script gains rows
 *  far above the live end. A window that a reader holds away from the live end
 *  also takes a new row between its own rows. A detached one leaves out the
 *  members past its end. Answers nothing when a held window cannot prove an
 *  operation: a cut inside it, or an unknown block at a slot it holds. */
export function windowDelta(delta: OutputDelta, view: TranscriptView, index: ReadonlyMap<string, number>, held: boolean): WindowDelta | undefined {
  let start = view.startBlockIndex ?? 0
  let end = start + view.blocks.length
  if (held && delta.truncateTo !== undefined && delta.truncateTo < end) return undefined
  const inserted = new Set<string>()
  const resident = (blockId: string) => index.has(blockId) || inserted.has(blockId)
  const blocks: OutputDelta["blocks"][number][] = []
  let before = 0
  for (const change of delta.blocks) {
    const known = resident(change.blockId)
    const isNew = change.kind === "insert" && !known
    if (isNew && change.index < start) {
      before += 1
      start += 1
      end += 1
      continue
    }
    if (isNew && change.index < end) {
      inserted.add(change.blockId)
      end += 1
    } else if (held && !known && change.index >= start && change.index < end) return undefined
    if (view.atTail || resident(change.blockId)) blocks.push(before === 0 ? change : { ...change, index: change.index - before })
  }
  const visibleMessageCount = delta.visibleMessageCount ?? view.visibleMessageCount
  if (view.atTail) return { before, delta: before === 0 ? delta : { ...delta, visibleMessageCount, blocks } }
  return {
    before,
    delta: {
      visibleMessageCount,
      blocks,
      streamingToolTextOps: delta.streamingToolTextOps?.filter((change) => resident(`tool:${change.toolUseId}`)),
    },
  }
}

export type WatchLineListener = (toolUseId: string, lineCount: number, added: number) => void

export interface UnreadWatch {
  readonly toolUseId: string
  readonly newLines: number
}

/** The prompt reads the oldest unread watch. A visible header acknowledges
 *  only the cumulative line count it showed, not a newer delivery. */
export interface WatchReading {
  first(): UnreadWatch | undefined
  seen(toolUseId: string, lineCount: number): void
}

/** Feed one resident's live deliveries into `receive` and publish the head
 *  of its unread queue to the client's signal. The first event can follow a
 *  long history. Count that delivery alone, then use cumulative positions
 *  to ignore repeats and stale paints. */
export function createUnreadWatches(publish: (first: UnreadWatch | undefined) => void) {
  const delivered = new Map<string, number>()
  const pending = new Map<string, UnreadWatch>()

  function update(toolUseId: string, newLines: number): void {
    if (newLines > 0) pending.set(toolUseId, { toolUseId, newLines })
    else pending.delete(toolUseId)
    publish(pending.values().next().value)
  }

  return {
    /** Iterate only unread commands, including those behind the prompt's first. */
    unread: () => pending.values(),
    receive(toolUseId: string, count: number, added: number) {
      const previous = delivered.get(toolUseId) ?? count - added
      if (count <= previous) return
      delivered.set(toolUseId, count)
      update(toolUseId, (pending.get(toolUseId)?.newLines ?? 0) + count - previous)
    },
    seen(toolUseId: string, count: number) {
      const unread = pending.get(toolUseId)
      if (!unread) return
      const remaining = (delivered.get(toolUseId) ?? count) - count
      if (remaining < unread.newLines) update(toolUseId, remaining)
    },
  }
}

/** Report live notices before a detached window filters them. A resync
 *  can replay the entire old tail, so only an insert or a new tail slot
 *  adds a notice. */
export function notifyWatchLines(delta: OutputDelta, priorTotal: number, receive: WatchLineListener): void {
  for (const op of delta.blocks) {
    if (op.kind !== "insert" && !(op.kind === "upsert" && op.index >= priorTotal)) continue
    if (op.block.kind !== "system") continue
    const watch = op.block.watch
    if (watch?.kind !== "event" || watch.toolUseId === undefined || watch.lineCount === undefined) continue
    receive(watch.toolUseId, watch.lineCount, watchEventLineCount(op.block.message))
  }
}

/** The user messages a live delta carries that the window does not hold,
 *  because the intake held the delta or a detached window dropped them. */
export function unheldUserMessages(delta: OutputDelta, index: ReadonlyMap<string, number>): FrontendOutputBlock[] {
  return delta.blocks.flatMap((change) => (change.kind === "insert" || change.kind === "upsert") && change.block.kind === "userMessage" && !index.has(change.blockId) ? [change.block] : [])
}

interface BoundedTranscriptWindow {
  readonly view: TranscriptView
  readonly droppedHead: number
}

/** What paging reads of one page: a page read and a page of held history
 *  answer the same shape. */
export interface TranscriptPage {
  readonly blocks: readonly FrontendOutputBlock[]
  readonly window: { readonly startBlockIndex: number | null; readonly endBlockIndex: number | null; readonly hasBefore: boolean; readonly hasAfter: boolean }
  readonly consistencyToken: string | null
  readonly tailPosition?: RuntimePosition | null
  readonly streamingToolText?: TranscriptView["streamingToolText"]
}

/** The fetched-body key, including questions whose owner is a tool call. */
export function bodyId(block: FrontendOutputBlock): string {
  return block.kind === "question" ? block.toolUseId : "id" in block ? block.id : ""
}

/** A tool body changes with its call, settlement, wire previews and omissions.
 * Watch deliveries update the header, not the command result. */
export function sameToolBody(a: FrontendToolEntry | undefined, b: FrontendToolEntry | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined
    && a.id === b.id && a.name === b.name && a.status === b.status
    && a.content === b.content && a.contentOmittedLines === b.contentOmittedLines
    && a.imageCount === b.imageCount
    && a.filetype === b.filetype
    && a.invocationBodyOmittedBytes === b.invocationBodyOmittedBytes
    && JSON.stringify(a.invocationBody) === JSON.stringify(b.invocationBody)
    && JSON.stringify(a.proposedDiff) === JSON.stringify(b.proposedDiff)
    && JSON.stringify(a.mutationEvidence) === JSON.stringify(b.mutationEvidence))
}

/** Whether a fetched payload still belongs to its resident owner. */
export function unchangedOwner(view: TranscriptView, index: ReadonlyMap<string, number>, next: FrontendOutputBlock): boolean {
  const offset = index.get(blockIdentity(next))
  const prior = offset === undefined ? undefined : view.blocks[offset]
  if (prior?.kind === "tool" && next.kind === "tool") return sameToolBody(prior, next)
  // The agent takes up a queued message without a change to its images.
  if (prior?.kind === "userMessage" && next.kind === "userMessage" && prior.pending !== next.pending) return unchangedOwner(view, index, { ...next, pending: prior.pending })
  return prior !== undefined && (prior === next || JSON.stringify(prior) === JSON.stringify(next))
}

/** The body that `block` shows in the next window: the fetched one while its owner is unchanged, otherwise what the
 *  call had on screen of each part that `block` leaves out. A proposal stays only beside the evidence of a completed edit
 *  that landed files, because their rows replace it once the client reads them. Nothing would replace the proposal of an
 *  edit that failed or landed no file. */
function carriedBody(previous: TranscriptView, index: ReadonlyMap<string, number>, block: FrontendOutputBlock): ResidentBody | undefined {
  const id = bodyId(block)
  const body = previous.bodies[id]
  if (body !== undefined && unchangedOwner(previous, index, block)) return body
  if (block.kind !== "tool") return undefined
  const offset = index.get(blockIdentity(block))
  const prior = offset === undefined ? undefined : previous.blocks[offset]
  if (prior?.kind !== "tool") return undefined
  const live = previous.streamingToolText[id]
  // While a call's input still streams, its live text is that input, not output.
  const output = prior.status === "streaming" ? undefined : live
  const content = block.contentOmittedLines && block.content === undefined ? output?.content ?? body?.content ?? prior.content : undefined
  const filetype = content === undefined ? undefined : output?.filetype ?? body?.filetype ?? prior.filetype
  const invocationBody = block.invocationBodyOmittedBytes && block.invocationBody === undefined ? body?.invocationBody ?? prior.invocationBody : undefined
  const images = block.imageCount ? body?.images : undefined
  const landed = block.status === "completed" && block.mutationEvidence !== undefined && block.mutationEvidence.applied > 0
  const proposedDiff = landed && block.proposedDiff === undefined ? live?.proposedDiff ?? prior.proposedDiff ?? body?.proposedDiff : undefined
  if (content === undefined && invocationBody === undefined && images === undefined && proposedDiff === undefined) return undefined
  return {
    blockId: blockIdentity(block), newer: READING,
    ...(content === undefined ? {} : { content }),
    ...(filetype === undefined ? {} : { filetype }),
    ...(invocationBody === undefined ? {} : { invocationBody }),
    ...(images === undefined ? {} : { images }),
    ...(proposedDiff === undefined ? {} : { proposedDiff }),
  }
}

/** `bodies` after `blocks` changed, with the same reference when no body did. */
function carryBodies(bodies: TranscriptView["bodies"], previous: TranscriptView, index: ReadonlyMap<string, number>, blocks: Iterable<FrontendOutputBlock>): TranscriptView["bodies"] {
  let next = bodies
  for (const block of blocks) {
    const id = bodyId(block)
    const body = carriedBody(previous, index, block)
    if (body === next[id]) continue
    next = body === undefined ? retainPayloads(next, (key) => key !== id) : { ...next, [id]: body }
  }
  return next
}

/** When many calls fold into one row, an entire new page can be smaller than
 *  one screen. Keep the requested edge and room to change direction. The
 *  ordinary block budget applies again outside that measured span. */
export function protectedWindow(reader: TranscriptReader | undefined, next: TranscriptView, page?: "older" | "newer"): readonly string[] {
  const visible = reader?.following === false ? reader.blockIds : []
  if (!reader?.nearby) return visible
  const ids = [...visible, ...reader.nearby]
  // SAFETY: pageSplice refuses a page with no new blocks.
  if (page === "older") ids.push(blockIdentity(next.blocks[0]!))
  // A live append can extend a folded screen beyond the block budget too.
  const last = next.blocks.at(-1)
  if (last && (page === "newer" || (reader.following && next.atTail))) ids.push(blockIdentity(last))
  return ids
}

/** Bound one window and retain only payloads still owned by its resident blocks. */
export function boundedWindow(
  next: TranscriptView,
  previous: TranscriptView,
  previousIndex: ReadonlyMap<string, number>,
  maxResident: number,
  keep: "newest" | "oldest",
  protectedIds: readonly string[] = [],
): BoundedTranscriptWindow {
  const protectedSet = new Set(protectedIds)
  const protectedIndices = next.blocks.flatMap((block, index) => protectedSet.has(blockIdentity(block)) ? [index] : [])
  const first = protectedIndices[0]
  const last = protectedIndices.at(-1)
  const size = first === undefined || last === undefined ? maxResident : Math.max(maxResident, last - first + 1)
  const excess = Math.max(0, next.blocks.length - size)
  const desiredStart = keep === "newest" ? excess : 0
  const droppedHead = first === undefined || last === undefined ? desiredStart : Math.max(0, last - size + 1, Math.min(desiredStart, first))
  const blocks = excess === 0 ? next.blocks : next.blocks.slice(droppedHead, Math.max(droppedHead + size, (last ?? -1) + 1))
  const resident = new Map(blocks.map((block) => [bodyId(block), block]))
  const bodies = carryBodies(retainPayloads(next.bodies, (id) => resident.has(id)), previous, previousIndex, blocks)
  const groups = retainPayloads(next.groups, (id) => resident.get(id)?.kind === "agentGroup")
  const groupRequests = retainPayloads(next.groupRequests, (id) => resident.get(id)?.kind === "agentGroup")
  const trimmedEnd = droppedHead + blocks.length < next.blocks.length
  const atTail = next.atTail && !trimmedEnd
  return {
    view: {
      ...next, blocks, bodies, groups, groupRequests,
      appliedOutputPosition: atTail ? next.appliedOutputPosition : null,
      startBlockIndex: blocks.length === 0 ? null : (next.startBlockIndex ?? 0) + droppedHead,
      hasBefore: next.hasBefore || droppedHead > 0,
      atTail,
      hasNewer: next.hasNewer || trimmedEnd,
    },
    droppedHead,
  }
}

/** Recovery is adoptable only when one contiguous page holds every protected
 * identity that membership does not retire. A soft page omission is not
 * deletion. A block that the read did not name is covered when the page holds
 * it, so a reader can scroll inside the window while the read runs. */
export function coversResidentSpan(range: ReadWindow["range"], anchor: Extract<OutputRangeAnchor, { kind: "residentSpan" }>): boolean {
  if (range.anchor.kind !== "residentSpan" || range.membership === undefined) return false
  const start = range.window.startBlockIndex
  const end = range.window.endBlockIndex
  if (range.blocks.length > 0 && (start === null || end === null || end - start + 1 !== range.blocks.length)) return false
  const held = new Set(range.blocks.map(blockIdentity))
  const retired = new Set(range.membership.flatMap((member) => member.index === null ? [member.blockId] : []))
  const surviving = anchor.blockIds.filter((id) => !retired.has(id))
  const required = surviving.length > 0 ? surviving : anchor.candidates.filter((id) => !retired.has(id)).slice(0, 1)
  return required.every((id) => held.has(id))
}

/** The window after a delta that only rewrote resident slots, without the
 *  whole-window pass of `boundedWindow`. The window keeps its length, so the
 *  bound trims nothing, and every slot the delta did not touch still holds the
 *  block its payloads were admitted for. So only the body of a rewritten slot,
 *  or of a call in `endedLive`, whose live text the delta removed, can change. Groups need no pass: an agent group folds
 *  its fetched children as its slot changes, and group payloads exist only for
 *  resident groups. Answers undefined when a rewrite changed a slot's identity
 *  or kind; the caller then bounds the window whole, as for any other delta. */
export function rewrittenWindow(
  next: TranscriptView,
  previous: TranscriptView,
  previousIndex: ReadonlyMap<string, number>,
  rewrites: readonly { readonly localIndex: number; readonly prior: FrontendOutputBlock | undefined }[],
  endedLive: readonly string[],
): TranscriptView | undefined {
  const changed: FrontendOutputBlock[] = []
  for (const { localIndex, prior } of rewrites) {
    const block = next.blocks[localIndex]
    if (block === undefined || prior?.kind !== block.kind || blockIdentity(prior) !== blockIdentity(block)) return undefined
    changed.push(block)
  }
  for (const id of endedLive) {
    const localIndex = previousIndex.get(`tool:${id}`)
    const block = localIndex === undefined ? undefined : next.blocks[localIndex]
    if (block !== undefined) changed.push(block)
  }
  const bodies = carryBodies(next.bodies, previous, previousIndex, changed)
  return bodies === next.bodies ? next : { ...next, bodies }
}

export function retainPayloads<T>(payloads: { readonly [id: string]: T }, keep: (id: string) => boolean): { readonly [id: string]: T } {
  let retained: { [id: string]: T } | undefined
  for (const id of Object.keys(payloads)) {
    if (keep(id)) continue
    retained ??= { ...payloads }
    // oxlint-disable-next-line typescript/no-dynamic-delete -- payloads are an ID-keyed dictionary; copy-on-first-eviction preserves unchanged view identity.
    delete retained[id]
  }
  return retained ?? payloads
}

/** The window after one spliced page joins `view` at the edge it was read
 *  toward. A newer page that reaches the live end attaches the window to it. */
export function withPage(direction: "older" | "newer", view: TranscriptView, splice: { readonly blocks: readonly FrontendOutputBlock[]; readonly pageStart: number; readonly pageEnd: number }, page: TranscriptPage, heldPosition: RuntimePosition | null): TranscriptView {
  const { consistencyToken } = page
  if (direction === "older") return { ...view, consistencyToken, blocks: [...splice.blocks, ...view.blocks], startBlockIndex: splice.pageStart, hasBefore: page.window.hasBefore }
  const reachesTail = !page.window.hasAfter
  // Other domains advance the workspace watermark too. A newer tail covers
  // the held position but cannot advance coverage of the earlier pages.
  const appliedOutputPosition = reachesTail && heldPosition !== null && page.tailPosition != null && page.tailPosition >= heldPosition ? heldPosition : null
  const streamingToolText = appliedOutputPosition === null ? view.streamingToolText : page.streamingToolText ?? view.streamingToolText
  return { ...view, consistencyToken, blocks: [...view.blocks, ...splice.blocks], totalBlocks: Math.max(view.totalBlocks, splice.pageEnd + 1), atTail: reachesTail, hasNewer: !reachesTail, appliedOutputPosition, streamingToolText }
}

/** A fresh tail read as the upserts it amounts to over a resident window
 *  that ends before `end`. A live end that ends before the resident one is a
 *  repave. Saying so lets the upserts replace the identities the repave changed. */
export function tailUpserts(tail: ReadWindow, freshStart: number, end: number): OutputDelta {
  const freshEnd = freshStart + tail.range.blocks.length
  return {
    visibleMessageCount: tail.visibleMessageCount,
    ...(freshEnd < end ? { truncateTo: freshEnd } : {}),
    blocks: tail.range.blocks.map((block, offset) => ({ kind: "upsert" as const, index: freshStart + offset, blockId: blockIdentity(block), block })),
  }
}

/** Whether one page meets the resident window, and which of its blocks are
 *  new. Live writes can evict the requested anchor during the read, so only
 *  the response's overlap with the current window is a duplicate, and every
 *  overlapping identity must agree with the resident one: a page whose
 *  indexes disagree with the window would put a hole in every index-aligned
 *  consumer downstream. Answers the reason it does not meet, for the
 *  diagnostic sink, instead of the splice. */
export function pageSplice(
  direction: "older" | "newer",
  page: TranscriptPage,
  resident: { readonly startBlockIndex: number | null; readonly blocks: readonly FrontendOutputBlock[] },
  residentIndex: ReadonlyMap<string, number>,
): { readonly kind: "splice"; readonly blocks: readonly FrontendOutputBlock[]; readonly pageStart: number; readonly pageEnd: number } | { readonly kind: "refused"; readonly reason: string } {
  const start = resident.startBlockIndex
  const { startBlockIndex: pageStart, endBlockIndex: pageEnd } = page.window
  if (page.blocks.length === 0) return { kind: "refused", reason: `${direction} transcript page came back empty` }
  if (start === null || pageStart === null || pageEnd === null || pageEnd - pageStart + 1 !== page.blocks.length) {
    return { kind: "refused", reason: `${direction} transcript page does not meet the resident window` }
  }
  const end = start + resident.blocks.length - 1
  if (direction === "older") {
    if (pageStart > start || pageEnd < start - 1) return { kind: "refused", reason: "older transcript page does not meet the resident window" }
    const prefixLength = start - pageStart
    const disagrees = page.blocks.some((block, offset) => {
      const index = residentIndex.get(blockIdentity(block))
      return offset < prefixLength ? index !== undefined : index !== offset - prefixLength
    })
    if (disagrees) return { kind: "refused", reason: "older transcript page identities disagree with the resident window" }
    const prefix = page.blocks.slice(0, prefixLength)
    if (prefix.length === 0) return { kind: "refused", reason: "older transcript page held no earlier blocks" }
    return { kind: "splice", blocks: prefix, pageStart, pageEnd }
  }
  if (pageEnd < end || pageStart > end + 1) return { kind: "refused", reason: "newer transcript page does not meet the resident window" }
  const overlap = end + 1 - pageStart
  const disagrees = page.blocks.some((block, offset) => {
    const index = residentIndex.get(blockIdentity(block))
    return offset < overlap ? index !== pageStart + offset - start : index !== undefined
  })
  if (disagrees) return { kind: "refused", reason: "newer transcript page identities disagree with the resident window" }
  const suffix = page.blocks.slice(overlap)
  if (suffix.length === 0) return { kind: "refused", reason: "newer transcript page held no later blocks" }
  return { kind: "splice", blocks: suffix, pageStart, pageEnd }
}
