import type { BackoffOptions } from "../../../../infra/timing/backoff.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { isAgentInFlight } from "../../../../infra/substrate/events/output-blocks.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import { buildBlockIndex, applyOutputDelta, foldAgentGroupBlock, rewritesSlotsOnly, outputDeltaRejectionEvidence, type MutableOutputView, type OutputDeltaRejection } from "./transcript-delta.js"
import type { FrontendOutputBlock } from "../../../runtime/app-service-types.js"
import { isOutputPayload, outputCursor, type OutputDelta } from "../../../transcript/output-protocol-types.js"
import type { OutputRangeAnchor, TranscriptUnavailable } from "../../../transcript/transcript-protocol-types.js"
import { cursorKey, type RuntimePosition } from "../../../runtime/runtime-ui-protocol-types.js"
import { createCursorIntake, isLaneBreak, type CursorIntake } from "../../runtime/cursor-intake.js"
import type { RuntimeConnection } from "../../runtime/connection.js"
import { bodyId, boundedWindow, coversResidentSpan, detachedWindowFromRead, EMPTY_TRANSCRIPT_VIEW, showsNothingOfOutput, aroundAnchor, residentTarget, notifyWatchLines, pageSplice, protectedCut, protectedWindow, readerAccepts, recoveredSpan, recoveryAnchor, retainPayloads, rewrittenWindow, unchangedOwner, foldHydratedGroups, tailUpserts, totalAfterDelta, transcriptRangeRequest, unheldUserMessages, windowDelta, windowFromRead, withPage, type AroundTarget, type ReadWindow, type TranscriptPage, type WatchLineListener } from "./transcript-store-paging.js"
import { createTranscriptHistory, type PageLoadResult } from "./paging/history.js"
import type { BlockReplacement, ResidentBody, TranscriptReader, TranscriptStatus, TranscriptView } from "./transcript-view.js"
import { readTranscriptGroupChildren } from "./paging/group-children.js"
import { createEmptyRenderEpisodes } from "./transcript-empty-render.js"
import { createMutationEvidenceReader, type MutationEvidenceReader } from "./mutation-evidence.js"
import { retainTranscriptEvidence } from "./transcript-evidence-lifetime.js"
import { readBlockBody, readTranscriptWindow, type BlockBodyRead, type TranscriptRejoin } from "./transcript-reads.js"
import { createTranscriptSettlementRecovery } from "./transcript-settlement-recovery.js"

/** One session's rendered transcript: a resident window over an absolute block
 *  sequence, advanced by live deltas and repaired from bounded reads. Every
 *  client holds its transcript through this store; a client owns only how it
 *  presents the view (its toolkit's reactive projection, row grouping, paging
 *  gestures), never what the window holds or how it recovers.
 *
 *  The delta application itself is Flywheel's. Its rules are not obvious and
 *  they are not incidental: a redelivered insert refreshes in place because
 *  identity rather than index is the idempotency key; an upsert that would
 *  overwrite a different resident identity is a coordinate disagreement rather
 *  than an edit; an agent group folds its children instead of replacing them,
 *  because the wire ships only a bounded tail of them. Restating that here
 *  would mean maintaining a second, quietly diverging opinion about what a
 *  delta means. So this owns the window and the recovery, and borrows the
 *  meaning of a delta from the runtime that mints them. */

/** What one store change did, so a listener can react in proportion: rewrite
 *  the slots a delta touched, or re-read the whole window after a read
 *  installed, merged, paged, or trimmed it. */
export type TranscriptChange =
  | {
    readonly kind: "deltas"
    readonly replaced: readonly BlockReplacement[]
    /** Resident indices moved through truncation, displacement, a head trim, or
     *  a new row before the window, so slot-wise updates are not safe and the window is re-read whole. */
    readonly structural: boolean
    readonly streamingChanged: boolean
  }
  | {
    readonly kind: "window"
    /** `install` and `around` repave the coordinate space; `merge` proved
     *  continuity with the resident window; `older`, `newer`, and `drop` keep
     *  the coordinate space and move one edge. */
    readonly reason: "install" | "merge" | "older" | "newer" | "around" | "drop"
    /** The blocks the read and its drained live patches delivered, for a client
     *  that confirms delivery. */
    readonly adopted: readonly FrontendOutputBlock[]
  }
  /** User messages that live output carried while the window could not adopt
   *  them: held until a read seeds the intake, or outside a detached window.
   *  The window did not change. A client confirms delivery from them, so a
   *  queued message does not wait for a read or for the reader's return. */
  | { readonly kind: "carried"; readonly blocks: readonly FrontendOutputBlock[] }
  | { readonly kind: "status" }
  | { readonly kind: "body"; readonly blockId: string }
  | { readonly kind: "group"; readonly groupBlockId: string }

export interface TranscriptStore {
  /** Passive evidence resource, published separately from the output block window. */
  readonly mutationEvidence: MutationEvidenceReader
  readonly view: TranscriptView
  /** Counts the reads that replaced the resident window outright: the
   *  `install` and `around` window changes. A merge, a page, a trim, or a
   *  delta keeps it. A client that remembers how it presented the window
   *  starts that memory again when this changes, since a replacement can
   *  share block ids with the window it replaced. */
  readonly windowGeneration: number
  /** The latest opaque barrier covered by this client's own fresh tail adoption. */
  readonly settledOutputRecovery: string | undefined
  /** Requests bounded recovery for missing public output or an opaque barrier.
   * Repeated requirements coalesce; an older read cannot prove an opaque barrier. */
  recoverSettlement(requirement: string | RuntimePosition): void
  readonly status: TranscriptStatus
  /** The window has complete, read-seeded coverage on this lane, including
   * detached history. Failed or incomplete recovery holds dependent actions. */
  readonly windowCurrent: boolean
  /** Why the transcript is unavailable or could not be recovered, while
   *  `status` says which. */
  readonly unavailable: TranscriptUnavailable | undefined
  /** Fetch one block's full body without delaying window reads. A failed read
   *  reads again by itself (PI-INTERACTION-063), so the promise resolves when
   *  the body arrives, or when its block changes, leaves the window, or the
   *  store is disposed. Overlapping reads of the same owner share one promise,
   *  and asking again ends a backoff; a held body is read only while it has
   *  `newer`. */
  hydrateBody(blockId: string): Promise<void>
  /** Drops every fetched body, for a client that bounds what its hidden
   *  sessions keep. A row the person opened reads its body again when shown. */
  releaseBodies(): void
  /** Fetches the tool rows inside one agent group. A group arrives carrying a
   *  count and, past a size, none of the children it counted. */
  hydrateGroup(groupBlockId: string): Promise<void>
  /** Return to the live end after paging back far enough to detach. */
  jumpToLatest(): Promise<void>
  /** Refresh the live end for a following reader, or recover the whole
   * resident window in current coordinates for a reader in history. */
  refresh(): Promise<void>
  /** A person opens the transcript. A ready store that shows blocks, or whose
   *  counts say the session has no output, shows what it holds and reads
   *  nothing. A store still on its first read resolves with that read. Any
   *  other store reads again and keeps its window on screen until the
   *  replacement lands, because a client keeps it resident across opens and
   *  nothing else would read it: one whose last read failed or answered
   *  unavailable, and a ready one that shows no blocks for a session with
   *  output. */
  open(): Promise<void>
  /** Resolves an entry id, or the exact identity from Find in block mode.
   *  A block already in the resident window
   *  answers at once: no read, and the window and its generation stay.
   *  Otherwise the resident window is replaced with one containing that
   *  block. A window that reaches the live end is
   *  installed as the tail; one that does not is a page of history, with the
   *  live end noted as newer. An entry the runtime cannot place lands on the
   *  tail and answers nothing. An absolute jump names a slot instead of an
   *  identity. Aborting it discards a queued read or its late response. */
  openAround(id: AroundTarget, mode?: "block"): Promise<string | undefined>
  /** Page backwards. Overlapping calls return the same promise. It resolves
   *  true when an older window merged and false when nothing changed. */
  loadOlder(): Promise<boolean>
  /** Page forwards from a window that left the tail. Same contract as
   *  `loadOlder`; a window that reaches the live end reattaches to it. */
  loadNewer(): Promise<boolean>
  /** While on, reads the rest of the transcript's history in the background,
   *  one page at a time back to its start, and keeps it with every block the
   *  window trims, so paging through it waits for no read. Paging adopts held
   *  pages only through the same splice proof as a read. The measured scroll
   *  buffer and the live end of a following reader survive the window bound.
   *  Off stops the walk; what is held stays while it is current. */
  readAhead(on: boolean): void
  /** Drop resident blocks before an absolute index. Absolute indices stand,
   *  `hasBefore` flips so paging back re-fetches on demand: a client with a
   *  viewport keeps residency near what the reader sees. */
  dropBefore(blockIndex: number): void
  onChange(listener: (change: TranscriptChange) => void): () => void
  dispose(): void
}

interface ResumableTranscriptStore extends TranscriptStore {
  /** Share a page across callers. A gap or stale response defers the page.
   * Only an unusable read fails. */
  loadPage(direction: "older" | "newer"): Promise<PageLoadResult>
  /** Withdraw resumable pages when their surface no longer needs them. */
  cancelPageLoads(): void
}

export interface TranscriptStoreOptions {
  /** Live watch delivery, including outside a detached window. Reads never
   *  announce historical lines. The count is cumulative for this command. */
  readonly onWatchLines?: WatchLineListener
  /** Read the client's visible identities before choosing residency or recovery.
   * The client owns this input; the store owns the resulting contiguous window. */
  readonly reader?: () => TranscriptReader | undefined
  /** `watchOutput` is required: the runtime sends a session's live output
   *  only to a connection that watches it, so a store that read without
   *  watching would show a transcript that never moves. */
  readonly connection: Pick<RuntimeConnection, "query" | "subscribe" | "onLane" | "watchOutput">
  readonly sessionId: string
  /** Open the first window around a saved reading position. A position no
   *  longer in the transcript resolves to the live end. */
  readonly initialBlockIndex?: number
  /** How many blocks a page asks for. Kept modest: the first paint should be
   *  fast, independently of how many older pages remain. */
  readonly pageBlocks?: number
  readonly pageBytes?: number
  readonly maxResidentBlocks?: number
  /** Whether reads ask for thinking content bytes. Read per request, so a
   *  setting flipped mid-session shapes the next read. */
  readonly includeThinkingContent?: () => boolean
  /** Bounded retry for the reads that recover the window; exhaustion is the
   *  `recovery-failed` status. */
  readonly recoveryBackoff?: BackoffOptions
  readonly recoveryMaxAttempts?: number
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
  /** Hears one account of each rejoin when it ends, for a client that records
   *  where a slow transcript read spent its time. */
  readonly onRejoin?: (rejoin: TranscriptRejoin) => void
  /** The session was just created, so its transcript is empty: the view starts
   *  ready, and the first tail read still seeds the held live output. */
  readonly knownEmpty?: boolean
}

const DEFAULT_PAGE_BLOCKS = 120
const DEFAULT_PAGE_BYTES = 512 * 1024
/** Bounds the resident window, not just each individual read. */
const DEFAULT_MAX_RESIDENT_BLOCKS = 600
const DEFAULT_RECOVERY_BACKOFF: BackoffOptions = { baseMs: 250, maxMs: 4_000, factor: 2 }
const DEFAULT_RECOVERY_MAX_ATTEMPTS = 4

export function createTranscriptStore(options: TranscriptStoreOptions): ResumableTranscriptStore {
  const mutationEvidence = createMutationEvidenceReader(options)
  const pageBlocks = options.pageBlocks ?? DEFAULT_PAGE_BLOCKS
  const pageBytes = options.pageBytes ?? DEFAULT_PAGE_BYTES
  const maxResident = options.maxResidentBlocks ?? DEFAULT_MAX_RESIDENT_BLOCKS
  const recoveryBackoff = options.recoveryBackoff ?? DEFAULT_RECOVERY_BACKOFF
  const recoveryMaxAttempts = options.recoveryMaxAttempts ?? DEFAULT_RECOVERY_MAX_ATTEMPTS
  const cursor = outputCursor(options.sessionId)
  const listeners = new Set<(change: TranscriptChange) => void>()
  /** Set while a read's seed drains: what the read delivers so far, and the
   *  loaded rows that it recovered, which the drained output must not trim. */
  let seeding: { readonly adopted: FrontendOutputBlock[]; readonly span: readonly string[] } | undefined

  let view: TranscriptView = EMPTY_TRANSCRIPT_VIEW
  let windowGeneration = 0
  let status: TranscriptStatus = options.knownEmpty ? "ready" : "idle"
  let unavailable: TranscriptUnavailable | undefined
  let blockIndex = new Map<string, number>()
  let disposed = false
  // Serializes the reads that replace resident state. Two tail reads racing
  // would each seed the cursor from a different position, and the loser would
  // leave the intake anchored to a window that is no longer resident.
  let work: Promise<void> = Promise.resolve()
  let queued = 0
  // The latest lane this store read on, and the next lane's opening, which a
  // read lost with its lane waits for.
  let lane = 0
  let laneOpened = Promise.withResolvers<void>()
  let rejoinPending = false
  let rejoinAgain = false
  let rejoinIntent: "merge" | "latest" | "repave" = "merge"
  // The account of the pending rejoin, which every live patch updates.
  let rejoining: TranscriptRejoin | undefined
  // The live anchor a rejoin read put aside when it began: restored if the
  // read ends without a seed, unless live output stopped applying meanwhile.
  let parked: { readonly held: RuntimePosition; readonly applied: RuntimePosition | null } | undefined
  const cursorId = cursorKey(cursor)
  const pendingBodies = new Map<string, { owner: FrontendOutputBlock; read: BlockBodyRead; promise: Promise<void> }>()

  const emit = (change: TranscriptChange): void => {
    if (change.kind === "deltas" && seeding !== undefined) {
      for (const { next } of change.replaced) seeding.adopted.push(next)
      return
    }
    // A body read in its backoff ends with its owner, not when its timer fires.
    for (const { owner, read } of pendingBodies.values()) if (!unchangedOwner(view, blockIndex, owner)) read.expedite()
    for (const listener of listeners) listener(change)
    // A live change can drop held history, so the walk refills it unasked.
    if (change.kind === "window" || change.kind === "status" || change.kind === "deltas") history.pump()
  }

  /** Runs one read-and-write operation after every earlier one. An operation
   *  that finds the store idle starts at once, so its read is on the wire
   *  before the caller's next line; a failure ends the operation, never the
   *  chain. */
  function enqueue(operation: () => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        await operation()
      } catch {
        // Each operation reports its own failure through the diagnostic sink.
      } finally {
        queued -= 1
      }
    }
    queued += 1
    work = queued === 1 ? run() : work.then(run)
    return work
  }

  const rangeRequest = (anchor: OutputRangeAnchor) => transcriptRangeRequest(anchor, pageBlocks, pageBytes, options.includeThinkingContent)
  const queryWindow = (anchor: OutputRangeAnchor) => options.connection.query({ type: "outputWindow", sessionId: options.sessionId, request: { range: rangeRequest(anchor) } })
  const lanes = {
    lane: () => lane,
    waitForLane: async (readLane: number) => { if (lane === readLane) await laneOpened.promise },
  }
  const retried = <T>(read: () => Promise<T>) => readTranscriptWindow({
    read, disposed: () => disposed, ...lanes,
    backoff: recoveryBackoff, maxAttempts: recoveryMaxAttempts, onDiagnostic: options.onDiagnostic,
  })
  const queryRange = async (anchor: OutputRangeAnchor, readingAhead: boolean, signal: AbortSignal) => {
    const request = rangeRequest(anchor)
    // A forward page can rejoin the live end while the reader is still
    // several screens away, or while a measured buffer keeps the window
    // beyond its block budget. A second read around the reader would drop it.
    if (anchor.kind === "afterBlock" && (readingAhead || options.reader?.()?.nearby !== undefined)) {
      const { range, snapshotPosition } = await options.connection.query({ type: "outputWindow", sessionId: options.sessionId, request: { range: request } }, { signal })
      return { ...range, tailPosition: snapshotPosition }
    }
    return options.connection.query({ type: "outputRange", sessionId: options.sessionId, request }, { signal })
  }
  const history = createTranscriptHistory({
    pageBlocks,
    window: () => view,
    availability: () => disposed || status !== "ready" || intake.heldPosition === null ? "unavailable" : intake.pendingCount > 0 ? "gap" : "ready",
    enqueue, adopt: adoptPage, query: queryRange,
    failed: (direction, cause) => options.onDiagnostic?.(`${direction} transcript page failed`, cause),
    connection: options.connection,
  })

  const settlement = createTranscriptSettlementRecovery({
    disposed: () => disposed,
    atTail: () => view.atTail,
    appliedOutputPosition: () => view.appliedOutputPosition,
    enqueue,
    anchor: () => recoveryAnchor(view, blockIndex, options.reader?.(), false),
    accepts: (tail) => readerAccepts(tail, view, blockIndex, options.reader?.(), false),
    reset: unanchorLive,
    read: readWindow,
    install,
    merge,
    changed: () => emit({ kind: "status" }),
  })

  const intake: CursorIntake = createCursorIntake({
    cursor,
    onApply: (patch) => { if (isOutputPayload(patch.payload)) applyDelta(patch.payload.delta, patch.position, patch.prevPosition) },
    onRecover: (request) => {
      // An unseeded hold past its deadline asks for the read a pending rejoin
      // already makes, and that read's seed drains what the intake kept.
      // Reading again instead would keep the pane loading for as long as each
      // read outlasts the deadline while the session streams. A seeded hold
      // means an earlier queued read seeded the intake and its gap may predate
      // the rejoin read, so that one still repairs.
      if (request.reason === "gap_unclosed" && rejoinPending && intake.heldPosition === null) return
      options.onDiagnostic?.("transcript recovering", { reason: request.reason, policy: request.policy, invalidation: request.invalidation })
      // Only a rebase moves the block coordinates. Every other recovery repairs
      // missed frames over the same coordinates.
      void rejoin(request.invalidation === "rebase" ? "repave" : "repair", true)
    },
  })

  const emptyRenders = createEmptyRenderEpisodes(options.sessionId, options.onDiagnostic, () => ({ status, heldPosition: intake.heldPosition, pendingCount: intake.pendingCount }))

  function setStatus(next: TranscriptStatus, detail?: TranscriptUnavailable): void {
    if (status === next && unavailable === detail) return
    status = next
    unavailable = detail
    if (next === "unavailable" || next === "recovery-failed") history.cancelPageLoads()
    emit({ kind: "status" })
  }

  /** Every block write commits one bounded window and its owned payloads.
   *  Older paging retains the requested prefix; all tail writes retain the
   *  suffix. Answers how many head blocks the bound dropped, which moves every
   *  resident index. A delta that only rewrote slots passes its `rewrites`, and
   *  commits without the whole-window pass while each rewrite keeps its slot's
   *  identity: at the residency bound that pass is most of what a streaming
   *  delta costs, and a client applies deltas for every session it keeps. */
  function commitWindow(next: TranscriptView, settings: {
    keep?: "newest" | "oldest"; page?: "older" | "newer"; protect?: boolean; read?: ReadWindow
    index?: Map<string, number>; rewrites?: readonly BlockReplacement[]; endedLive?: readonly string[]
  } = {}): number {
    const { keep = "newest", page, protect = true, index: preparedIndex, rewrites, endedLive = [] } = settings
    const previous = view
    const rewritten = rewrites && rewrittenWindow(next, view, blockIndex, rewrites, endedLive)
    if (rewritten) { view = rewritten; retainTranscriptEvidence(mutationEvidence, previous, view, rewrites); return 0 }
    const reader = protect ? options.reader?.() : undefined
    const span = settings.read ? recoveredSpan(settings.read) : seeding?.span ?? []
    const bounded = boundedWindow(next, view, blockIndex, maxResident, keep, [...protectedWindow(reader, next, page), ...span])
    if (settings.read) history.snapshot(settings.read, next)
    else history.trim(next, bounded.droppedHead, bounded.view.blocks.length)
    // While detached the window shows no live output, so each crossing is the
    // first thing to read when a pane stops following its session.
    if (bounded.view.atTail !== view.atTail) options.onDiagnostic?.(`transcript window ${bounded.view.atTail ? "rejoined" : "detached from"} the live end`, { start: bounded.view.startBlockIndex, count: bounded.view.blocks.length, total: bounded.view.totalBlocks, hasNewer: bounded.view.hasNewer, keep })
    view = bounded.view
    blockIndex = view.blocks === next.blocks && preparedIndex ? preparedIndex : buildBlockIndex(view.blocks)
    retainTranscriptEvidence(mutationEvidence, previous, view)
    return bounded.droppedHead
  }

  function applyDelta(input: OutputDelta, position: RuntimePosition, previousPosition: RuntimePosition): void {
    if (options.onWatchLines) notifyWatchLines(input, view.totalBlocks, options.onWatchLines)
    history.apply(input, position)
    const visibleMessageCount = input.visibleMessageCount ?? view.visibleMessageCount
    const streamingOutputChars = input.streamingOutputChars ?? view.streamingOutputChars
    const placed = windowDelta(input, view, blockIndex, !view.atTail || options.reader?.()?.following === false)
    if (!placed) { void rejoin("repave", true); return }
    const { delta, before } = placed
    if (!view.atTail) {
      view = { ...view, hasNewer: true, visibleMessageCount, streamingOutputChars }
      if (before === 0 && delta.blocks.length === 0 && !delta.streamingToolTextOps?.length) { emit({ kind: "status" }); return }
    }
    const draft: MutableOutputView = { blocks: [...view.blocks], streamingToolText: view.streamingToolText }
    // A structural delta mutates the index in place as it is walked, so it
    // works on a copy that is adopted only once the whole delta applied.
    // Otherwise a rejected delta leaves the index describing a block list that
    // was never installed, and the next delta is resolved against that
    // fiction. A delta that only rewrites slots never writes the index.
    const slotsOnly = rewritesSlotsOnly(delta)
    const draftIndex = slotsOnly ? blockIndex : new Map(blockIndex)
    // Replaced only when a group folds. Most deltas fold none, and a view that
    // minted a fresh map on each of them told every reader the groups changed
    // on every token.
    let groups = view.groups
    const replaced: BlockReplacement[] = []
    let displaced = false
    let rejection: OutputDeltaRejection | undefined
    const applied = applyOutputDelta(draft, delta, draftIndex, view.startBlockIndex ?? 0, (localIndex, prior, next, appendedText) => {
      groups = foldHydratedGroups(groups, next)
      replaced.push({ localIndex, prior, next, appendedText })
      // The hook runs after the write. A new slot at length - 1 appended;
      // anywhere earlier displaced a resident or an earlier write in this delta.
      if (prior === undefined && localIndex !== draft.blocks.length - 1) displaced = true
    }, (failure) => { rejection = failure })
    if (!applied) {
      // The delta disagrees with the resident window. Guessing here is what
      // produces a pane that renders confidently and wrongly.
      options.onDiagnostic?.("transcript delta diverged from the resident window", outputDeltaRejectionEvidence(view, delta, position, previousPosition, rejection))
      void rejoin("repave", true)
      return
    }
    const streamingChanged = draft.streamingToolText !== view.streamingToolText
    const endedLive = delta.streamingToolTextOps?.flatMap((op) => op.kind === "remove" ? [op.toolUseId] : []) ?? []
    const previousBodies = view.bodies
    const droppedHead = commitWindow({
      ...view,
      appliedOutputPosition: position,
      blocks: draft.blocks,
      streamingToolText: draft.streamingToolText,
      groups,
      startBlockIndex: view.startBlockIndex === null ? (draft.blocks.length > 0 ? 0 : null) : view.startBlockIndex + before,
      totalBlocks: totalAfterDelta(view, placed, draft.blocks.length),
      visibleMessageCount,
      streamingOutputChars,
    }, { index: draftIndex, rewrites: slotsOnly ? replaced : undefined, endedLive })
    const structural = before > 0 || delta.truncateTo !== undefined || droppedHead > 0 || displaced || draft.blocks.length !== view.blocks.length
    emit({ kind: "deltas", replaced, structural, streamingChanged })
    // The text that ended can stay as the body of a block that this delta did not touch.
    for (const id of endedLive) if (view.bodies[id] !== previousBodies[id]) emit({ kind: "body", blockId: id })
    // A patch that a seed drains belongs to that read's render.
    if (seeding === undefined) emptyRenders.note(view, "patch")
  }

  /** Reads an authoritative window, retrying failures on a bounded backoff.
   *  Answers nothing when the read is exhausted, after saying so: with nothing
   *  resident the failure is all there is to show, and with a window resident
   *  the window stays and the next attach reads again. */
  async function readWindow(anchor: OutputRangeAnchor = { kind: "tail" }, purpose: "window" | "proof" = "window"): Promise<ReadWindow | undefined> {
    const settlementRecovery = anchor.kind === "tail" ? settlement.requestedBarrier : undefined
    const result = await retried(() => queryWindow(anchor))
    if (result === undefined) return undefined
    if ("failure" in result) {
      if (purpose === "window") setStatus("recovery-failed", result.failure)
      return undefined
    }
    const snapshot = result.snapshot
    const range = snapshot.range
    if (range.kind === "unavailable") {
      if (purpose === "window") setStatus("unavailable", range.unavailable)
      return undefined
    }
    if (anchor.kind === "residentSpan" && !coversResidentSpan(range, anchor)) {
      setStatus("recovery-failed", { title: "Transcript could not be recovered", message: "Could not read the loaded part of the transcript.", diagnostic: "Incomplete resident span coverage" })
      return undefined
    }
    return { range, totalBlocks: snapshot.totalBlocks, visibleMessageCount: snapshot.visibleMessageCount, snapshotPosition: snapshot.snapshotPosition, settlementRecovery }
  }

  /** A seed drains synchronously in the adopted coordinates. Publish those
   *  blocks and streaming state with the read, never as slots in the old window. */
  function publishSeededWindow(read: ReadWindow, reason: "install" | "around" | "merge"): void {
    const adopted = [...read.range.blocks]
    seeding = { adopted, span: recoveredSpan(read) }
    try {
      intake.seed(read.snapshotPosition)
    } finally {
      seeding = undefined
    }
    if (reason !== "merge") {
      windowGeneration += 1
      history.cancelPageLoads("started")
    }
    emit({ kind: "window", reason, adopted })
    setStatus("ready")
    emptyRenders.note(view, "read")
  }

  /** Adopt authoritative coordinates before draining pending deltas. Anchored
   * recovery preserves the presentation generation; explicit navigation does not. */
  function install(tail: ReadWindow, reason: "install" | "around" | "merge" = "install"): void {
    commitWindow(windowFromRead(tail, view, blockIndex), { protect: reason === "merge", read: tail })
    // Seeding after the view is installed, never before: the position and
    // the bytes it describes have to become resident together, or a patch
    // arriving between them applies to a window that is not there yet.
    if (tail.range.anchor.kind === "tail") settlement.recordTailProof(tail.settlementRecovery)
    publishSeededWindow(tail, reason)
  }

  /** Lays the live tail over the resident window, keeping what the tail does
   *  not cover: the pages the reader walked back through, the bodies fetched
   *  for blocks the tail left unchanged, and the group children fetched so
   *  far. The tail is applied as the upserts it amounts to, so the delta rules
   *  decide what an arriving block means to a resident one. Answers false when
   *  the two windows do not meet, which is when nothing here is evidence about
   *  the live end any more. */
  function merge(tail: ReadWindow): boolean {
    const start = view.startBlockIndex
    const freshStart = tail.range.window.startBlockIndex
    if (start === null || freshStart === null) return false
    const end = start + view.blocks.length
    if (freshStart < start || freshStart > end) return false
    const draft: MutableOutputView = { blocks: [...view.blocks], streamingToolText: tail.range.streamingToolText }
    const draftIndex = new Map(blockIndex)
    let groups = view.groups
    const applied = applyOutputDelta(draft, tailUpserts(tail, freshStart, end), draftIndex, start, (_index, _prior, next) => {
      groups = foldHydratedGroups(groups, next)
    })
    if (!applied) return false
    commitWindow({
      appliedOutputPosition: tail.snapshotPosition,
      blocks: draft.blocks,
      streamingToolText: draft.streamingToolText,
      bodies: view.bodies,
      groups,
      groupRequests: view.groupRequests,
      startBlockIndex: start,
      totalBlocks: tail.totalBlocks,
      visibleMessageCount: tail.visibleMessageCount,
      streamingOutputChars: tail.range.streamingOutputChars,
      hasBefore: freshStart > start ? view.hasBefore : tail.range.window.hasBefore,
      atTail: true,
      hasNewer: false,
      consistencyToken: tail.range.consistencyToken,
    }, { read: tail })
    settlement.recordTailProof(tail.settlementRecovery)
    publishSeededWindow(tail, "merge")
    return true
  }

  function retainRejoinIntent(intent: "attach" | "repair" | "merge" | "latest" | "repave"): void {
    if (intent === "repave" || (intent === "latest" && rejoinIntent !== "repave")) rejoinIntent = intent
  }

  /** Live output stops applying to the resident window: the intake holds it
   *  until a read seeds a new position. */
  function unanchorLive(): void {
    parked = undefined
    intake.reset()
    if (view.appliedOutputPosition !== null) view = { ...view, appliedOutputPosition: null }
  }

  /** Recovery keeps the resident window by exact identity whenever the reader
   * is not following. Rebase changes coordinates, not subject lifetime. A newer
   * recovery directive or reader destination invalidates a pending read.
   * Explicit latest intent survives queued paging and may replace history.
   *
   * `holdLive` says that live output no longer applies to the resident
   * window, such as after a rejected delta, which already moved the intake
   * past what the window holds. The intake then holds from this call on.
   * Otherwise live output keeps applying while the read waits behind earlier
   * work, such as a slow page, and the intake holds only while the read runs:
   * a read that ends without a seed puts the anchor back that it set aside. */
  function rejoin(cause: "attach" | "repair" | "latest" | "repave", holdLive = false): Promise<void> {
    // Moved coordinates and missed live output leave no held page current,
    // but a repair can preserve the window that asked for it.
    if (cause === "repave") history.reset()
    else if (cause === "repair") history.reset("repair")
    retainRejoinIntent(cause)
    if (holdLive) unanchorLive()
    if (rejoinPending) {
      if (cause !== "attach") rejoinAgain = true
      return work
    }
    rejoinPending = true
    const requestedAt = performance.now()
    const record: TranscriptRejoin = { cause, outcome: "failed", queueWaitMs: 0, reads: 0, readMs: 0, heldPatches: intake.pendingCount }
    rejoining = record
    return enqueue(async () => {
      record.queueWaitMs = Math.round(performance.now() - requestedAt)
      try {
        do {
          rejoinAgain = false
          if (disposed) return
          // A later read keeps what an earlier one published, also why it failed, until it answers.
          if (status === "idle") setStatus("loading")
          const intent = rejoinIntent
          rejoinIntent = "merge"
          const anchor: OutputRangeAnchor = windowGeneration === 0 && options.initialBlockIndex !== undefined && intent !== "latest"
            ? { kind: "atIndex", blockIndex: options.initialBlockIndex }
            : recoveryAnchor(view, blockIndex, options.reader?.(), intent === "latest")
          // From here the read's seed answers for what arrives, and drains the
          // hold in position order. A read that ends without a seed puts back
          // the anchor set aside here, or, with none, gives the hold its
          // deadline back, so it still ends in recovery.
          if (intake.heldPosition !== null) parked = { held: intake.heldPosition, applied: view.appliedOutputPosition }
          intake.beginRead()
          if (view.appliedOutputPosition !== null) view = { ...view, appliedOutputPosition: null }
          const readStartedAt = performance.now()
          const tail = await readWindow(anchor)
          record.reads += 1
          record.readMs += Math.round(performance.now() - readStartedAt)
          if (rejoinAgain) continue
          if (tail !== undefined && !readerAccepts(tail, view, blockIndex, options.reader?.(), intent === "latest")) {
            rejoinAgain = true
            continue
          }
          if (tail === undefined) {
            retainRejoinIntent(intent)
            resumeParked()
            record.outcome = "failed"
            continue
          }
          parked = undefined
          record.outcome = "installed"
          if (anchor.kind === "residentSpan") install(tail, "merge")
          else if (intent === "repave" || (intent === "latest" && !view.atTail)) install(tail)
          else if (!view.atTail) {
            view = { ...view, hasNewer: view.hasNewer || tail.totalBlocks > view.totalBlocks, visibleMessageCount: tail.visibleMessageCount, streamingOutputChars: tail.range.streamingOutputChars }
            history.snapshot(tail, windowFromRead(tail, view, blockIndex))
            intake.seed(tail.snapshotPosition)
            emit({ kind: "status" })
            record.outcome = "seeded"
          } else if (merge(tail)) record.outcome = "merged"
          else install(tail)
        } while (rejoinAgain)
      } finally {
        rejoinPending = false
        rejoining = undefined
        parked = undefined
        // One account per rejoin, however many requests and reads it took.
        if (!disposed) options.onRejoin?.(record)
      }
    })
  }

  /** A rejoin read ended without a seed. The window it read for is still the
   *  one the parked anchor described, so live output applies to it again,
   *  held patches first. */
  function resumeParked(): void {
    const resumed = parked
    parked = undefined
    if (resumed === undefined) { intake.abandonRead(); return }
    view = { ...view, appliedOutputPosition: resumed.applied }
    intake.seed(resumed.held)
  }

  /** Only a stale splice (undefined) calls for another read. Refusing to
   *  move a following reader past the live end needs no further work. */
  function adoptPage(direction: "older" | "newer", page: TranscriptPage, held: boolean, readingAhead: boolean): boolean | undefined {
    if (disposed) return false
    const reader = options.reader?.()
    const keepLive = direction === "older" && view.atTail && readingAhead && reader?.following && !reader.nearby
    if (keepLive && view.blocks.length >= maxResident) return false
    const splice = pageSplice(direction, page, view, blockIndex)
    if (splice.kind === "refused") {
      const edge = direction === "older" ? view.blocks[0] : view.blocks.at(-1)
      options.onDiagnostic?.(splice.reason, { anchor: edge && blockIdentity(edge), held })
      // A runtime splice can move this seam while the page is pending.
      if (!held && direction === "newer") void rejoin("repave")
      return undefined
    }
    commitWindow(withPage(direction, view, splice, page, intake.heldPosition), { keep: direction === "newer" || keepLive ? "newest" : "oldest", page: direction })
    emit({ kind: "window", reason: direction, adopted: splice.blocks })
    // A trimmed tail can return with its original, uninterrupted coverage.
    // A fresh range has no such position and needs an authoritative read.
    if (direction === "newer" && view.atTail && view.appliedOutputPosition === null) void rejoin("attach", true)
    return true
  }

  const unsubscribe = options.connection.subscribe((event) => {
    if (disposed || event.type !== "patch") return
    const { patch } = event
    // The intake also answers "gap" for patches belonging to other cursors.
    if (intake.accept(patch) === "gap" && cursorKey(patch.cursor) === cursorId) history.reset("gap")
    if (rejoining !== undefined) rejoining.heldPatches = Math.max(rejoining.heldPatches, intake.pendingCount)
    const carried = isOutputPayload(patch.payload) && cursorKey(patch.cursor) === cursorId ? unheldUserMessages(patch.payload.delta, blockIndex) : []
    if (carried.length > 0) emit({ kind: "carried", blocks: carried })
    // The intake forgot its position with the lane, so the window proves no
    // live coverage until the next lane's tail read seeds it again.
    if (isLaneBreak(patch)) {
      history.reset()
      unanchorLive()
      emit({ kind: "status" })
    }
  })
  let releaseWatch = (): void => {}
  // Nothing reads before a lane opens. Later lanes recover the resident window
  // or live end according to the client's published intent. Each lane's
  // watch is taken before its read, so the output the read does not hold
  // follows it on the lane.
  const stopLanes = options.connection.onLane((next) => {
    const first = lane === 0
    lane = next
    history.reset()
    releaseWatch()
    releaseWatch = options.connection.watchOutput(options.sessionId)
    laneOpened.resolve()
    laneOpened = Promise.withResolvers<void>()
    void rejoin(first ? "repave" : "attach")
  })

  return {
    mutationEvidence,
    get settledOutputRecovery() { return settlement.coveredBarrier },
    recoverSettlement: settlement.recover,
    get view() { return view },
    get windowGeneration() { return windowGeneration },
    get status() { return status },
    get windowCurrent() { return status === "ready" && intake.heldPosition !== null },
    get unavailable() { return unavailable },
    loadOlder: () => history.load("older"),
    loadNewer: () => history.load("newer"),
    loadPage: history.loadPage,
    cancelPageLoads: history.cancelPageLoads,
    readAhead: history.readAhead,
    dropBefore(blockIndexToKeep) {
      const start = view.startBlockIndex
      const cut = protectedCut(blockIndexToKeep, start, blockIndex, options.reader?.())
      if (start === null || cut <= start || cut - start >= view.blocks.length) return
      const blocks = view.blocks.slice(cut - start)
      const kept = { ...view, blocks, startBlockIndex: cut, hasBefore: true }
      history.trim(view, cut - start, kept.blocks.length)
      commitWindow(kept, { keep: "oldest" })
      emit({ kind: "window", reason: "drop", adopted: [] })
    },
    hydrateBody(blockId) {
      const held = view.bodies[blockId]
      if (disposed || (held !== undefined && held.newer === undefined)) return Promise.resolve()
      const pending = pendingBodies.get(blockId)
      if (pending !== undefined && unchangedOwner(view, blockIndex, pending.owner)) {
        pending.read.expedite()
        return pending.promise
      }
      pending?.read.dispose()
      const block = view.blocks.find((candidate) => bodyId(candidate) === blockId)
      if (!block) return Promise.resolve()
      const publish = (body: ResidentBody) => {
        view = { ...view, bodies: { ...view.bodies, [blockId]: body } }
        emit({ kind: "body", blockId })
      }
      const read = readBlockBody({
        connection: options.connection, ...lanes,
        // The runtime resolves this through `blockIdentity` and throws when it
        // does not match, so the raw id has to be turned back into the
        // kind-prefixed form the block carries. The same mistake made paging a
        // silent no-op; here it made every hydration throw.
        query: () => options.connection.query({ type: "outputBlockBody", sessionId: options.sessionId, request: { blockId: blockIdentity(block) } }),
        // Live deltas can evict or replace the owner while the read is pending.
        owned: () => unchangedOwner(view, blockIndex, block),
        adopt: (body) => body.missing ? rejoin("attach") : publish(body),
        failed: (cause) => {
          options.onDiagnostic?.("block body read failed", cause)
          if (held?.newer && view.bodies[blockId] === held) publish({ ...held, newer: { kind: "failed", cause } })
        },
      })
      const promise = read.settled.finally(() => { if (pendingBodies.get(blockId)?.read === read) pendingBodies.delete(blockId) })
      pendingBodies.set(blockId, { owner: block, read, promise })
      return promise
    },
    releaseBodies() {
      mutationEvidence.release()
      const released = Object.keys(view.bodies)
      view = { ...view, bodies: {} }
      for (const blockId of released) emit({ kind: "body", blockId })
    },
    hydrateGroup(groupBlockId) {
      return enqueue(async () => {
        if (disposed || view.groups[groupBlockId] !== undefined) return
        // An agent group and the tool row it came from share one identity, so
        // only the resident kind says whether the group is still shown.
        const residentGroup = () => view.blocks.find((candidate): candidate is Extract<FrontendOutputBlock, { kind: "agentGroup" }> => candidate.kind === "agentGroup" && candidate.id === groupBlockId)
        const block = residentGroup()
        if (!block) return
        view = { ...view, groupRequests: { ...view.groupRequests, [groupBlockId]: { kind: "loading" } } }
        emit({ kind: "group", groupBlockId })
        try {
          const collected = await readTranscriptGroupChildren(
            options.connection, options.sessionId, blockIdentity(block), pageBytes,
            () => !disposed && residentGroup() !== undefined,
          )
          if (!collected) return

          const current = residentGroup()
          if (!current) return
          const folded = foldAgentGroupBlock({ ...current, children: collected.children }, current)
          if (folded.kind !== "agentGroup") return
          // A settled response holds only presentable children: failed agent
          // updates are intentionally absent, so they must not keep a settled
          // group counting rows it will never show. A running group may still
          // be ahead of the read.
          const settledTotal = isAgentInFlight(current.status) ? Math.max(collected.total, current.totalToolCount) : Math.max(collected.total, folded.children.length)
          const next = {
            ...view,
            groups: { ...view.groups, [groupBlockId]: { children: folded.children, total: settledTotal } },
            groupRequests: retainPayloads(view.groupRequests, (id) => id !== groupBlockId),
          }
          const previous = view
          view = next
          retainTranscriptEvidence(mutationEvidence, previous, view)
          emit({ kind: "group", groupBlockId })
        } catch (cause) {
          options.onDiagnostic?.("group children read failed", cause)
          // A group that is no longer shown has no row to show the failure on.
          if (disposed || !residentGroup()) return
          const message = errorMessage(cause)
          view = { ...view, groupRequests: { ...view.groupRequests, [groupBlockId]: { kind: "failed", message } } }
          emit({ kind: "group", groupBlockId })
        }
      })
    },
    jumpToLatest: () => {
      // The first read of a store that opens at the live end is the answer.
      if (rejoinPending && windowGeneration === 0 && options.initialBlockIndex === undefined) return work
      history.cancelPageLoads()
      return rejoin("latest")
    },
    refresh: () => rejoin("attach"),
    open() {
      return status === "ready" && !showsNothingOfOutput(view) ? Promise.resolve() : rejoin("attach")
    },
    async openAround(id, mode) {
      const signal = typeof id === "string" ? undefined : id.signal
      const resolve = () => residentTarget(view, blockIndex, id, mode)
      let found: string | undefined
      await enqueue(async () => {
        if (disposed || signal?.aborted) return
        // A resident block already stands in the window the view measured, so
        // a read would only replace that window and lose its row heights.
        found = resolve()
        if (found !== undefined) return
        history.cancelPageLoads()
        try {
          const settlementRecovery = settlement.requestedBarrier
          const snapshot = await queryWindow(aroundAnchor(id, mode))
          if (disposed || signal?.aborted || snapshot.range.kind === "unavailable") return
          const range = snapshot.range
          const window = { range, totalBlocks: snapshot.totalBlocks, visibleMessageCount: snapshot.visibleMessageCount, snapshotPosition: snapshot.snapshotPosition, settlementRecovery }
          if (range.anchor.kind === "tail" || !range.window.hasAfter) {
            install(window, range.anchor.kind === "tail" ? "install" : "around")
          } else {
            commitWindow(detachedWindowFromRead(window, view), { read: window })
            // Seeded at the read's own position even though the window is not
            // the tail: the intake then counts the live end as newer rather
            // than as a gap that would resnapshot away from where the person
            // asked to be.
            publishSeededWindow(window, "around")
          }
          if (range.anchor.kind !== "tail") found = resolve()
        } catch (cause) {
          options.onDiagnostic?.("transcript window around an entry failed", cause)
        }
      })
      return found
    },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() {
      emptyRenders.end()
      disposed = true
      mutationEvidence.dispose()
      settlement.dispose()
      for (const { read } of pendingBodies.values()) read.dispose()
      history.reset()
      stopLanes()
      releaseWatch()
      laneOpened.resolve()
      unsubscribe()
      unanchorLive()
      listeners.clear()
    },
  }
}
