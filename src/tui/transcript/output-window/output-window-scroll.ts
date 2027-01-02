import { TextBufferRenderable, type MouseEvent, type Renderable, type ScrollBoxRenderable } from "@opentui/core"
import { type Accessor, createComputed, createMemo, createRoot, createSignal, on, type Signal, untrack } from "solid-js"
import { patchScrollBoxLayoutHooks } from "../../components/modal/scroll/scrollbox-layout-hooks.js"
import { createHeightIndex, type ExtentCorrection, type HeightIndex, type HeightIndexConfig } from "./create-height-index.js"
import { RESIDENT_BLOCK_BUDGET, type TranscriptSnapshot } from "../transcript-store/output-transcript-cache-types.js"
import { DEFAULT_ESTIMATE } from "../transcript-store/output-height-estimates.js"
import type { LaunchScroll } from "../../../infra/update/distribution/launch-state.js"
import { FOLLOWING, type TranscriptFollow } from "./transcript-follow.js"
import { createWheelRows, frameWheelRows, type WheelDirection, type WheelProfile } from "./output-window-wheel.js"

// Scroll virtualization keeps one authoritative offset, follows the bottom when
// position permits, detects unhydrated edges, and compensates for prepended rows.
// OpenTUI spacer rows represent unmounted content; the imperative HeightIndex is
// the single source of truth for offset-to-block mapping and measured extents.

export type EdgeDirection = "older" | "newer"

/** Near-edge overscan in rows. Paging starts inside this band so the command
 *  layer can load an unhydrated edge before the user reaches the gap. */
const NEAR_EDGE_ROWS = 8
/** Keep an upward paging margin and shed distant pages in batches. */
const EVICT_PROTECTED_BLOCKS = 600
const EVICT_MIN_BLOCKS = 200

/** The hydrated window's place inside the absolute, fully-estimated transcript.
 *  Spacer sizes are pure functions of this plus the HeightIndex extents. */
export interface WindowGeometry {
  /** Absolute index of the first hydrated block (null = nothing hydrated). */
  readonly startBlockIndex: number | null
  /** Absolute index of the last hydrated block. */
  readonly endBlockIndex: number | null
  /** Total blocks in the generation (spacer denominator). */
  readonly totalBlocks: number
}

export function windowGeometry(snapshot: TranscriptSnapshot): WindowGeometry {
  const { startBlockIndex, endBlockIndex } = snapshot.window
  return { startBlockIndex, endBlockIndex, totalBlocks: snapshot.totalBlocks }
}

/** Top/bottom spacer heights for the hydrated window. The top spacer is the
 *  estimated extent of blocks [0, start); the bottom is [end+1, total). The
 *  hydrated rows in between mount real content, so scrollHeight = top + measured
 *  window + bottom = the HeightIndex's totalRows(). An empty window collapses to
 *  a single bottom spacer covering the whole transcript. */
function spacerRows(geometry: WindowGeometry, index: HeightIndex) {
  const total = geometry.totalBlocks
  if (geometry.startBlockIndex === null || geometry.endBlockIndex === null) {
    return { top: 0, bottom: index.blockIndexToRowOffset(total) }
  }
  const top = index.blockIndexToRowOffset(geometry.startBlockIndex)
  const afterWindow = index.blockIndexToRowOffset(geometry.endBlockIndex + 1)
  return { top, bottom: Math.max(0, index.blockIndexToRowOffset(total) - afterWindow) }
}

function snapshotEstimates(snapshot: TranscriptSnapshot): NonNullable<HeightIndexConfig["initialEstimates"]> {
  return snapshot.heightEstimates.map(({ blockIndex, rows }) => [blockIndex, rows] as const)
}

/** The transcript's long-lived height index survives live growth and OutputWindow
 *  remounts. A new generation replaces it; growth or truncation resizes it in
 *  place so surviving measurements persist. Visibility changes demote measured
 *  values to estimates, then synchronously restore mounted measurements through
 *  onDemote before new estimates can overwrite their unchanged native sizes. */
export function createSnapshotHeightIndex(deps: {
  readonly snapshot: Accessor<TranscriptSnapshot | undefined>
  readonly showThinking: Accessor<boolean>
  readonly slot: TranscriptLayoutSlot
  readonly onDemote?: (index: HeightIndex) => void
}): Accessor<TranscriptHeightIndexRecord> {
  const { slot } = deps
  return createMemo<TranscriptHeightIndexRecord>(() => {
    const snap = deps.snapshot()
    const generation = snap?.generation ?? -1
    const nextToggles = String(deps.showThinking())
    const totalBlocks = snap?.totalBlocks ?? 0
    const cached = slot.heightIndex
    if (cached && cached.generation === generation) {
      cached.index.resize(totalBlocks)
      if (cached.toggles !== nextToggles) {
        cached.toggles = nextToggles
        cached.index.demoteAllToEstimates()
        untrack(() => deps.onDemote?.(cached.index))
      }
      // Solid reconciles a page into the existing estimates array. Seed by
      // epoch before the viewport selects its synchronous cover, or it mounts
      // multiline blocks at the default height and replaces them after layout.
      if (snap && cached.seedEpoch !== snap.seedEpoch) {
        cached.seedEpoch = snap.seedEpoch
        cached.index.seedEstimatedBatch(untrack(() => snapshotEstimates(snap)))
      }
      return cached
    }
    const created = createHeightIndex({
      itemCount: totalBlocks,
      estimatedRows: DEFAULT_ESTIMATE,
      initialEstimates: snap && untrack(() => snapshotEstimates(snap)),
    })
    slot.heightIndex = {
      index: created,
      generation,
      seedEpoch: snap?.seedEpoch,
      toggles: nextToggles,
      eagerCompleted: false,
      eagerStartedAt: undefined,
    }
    return slot.heightIndex
  })
}

export interface TranscriptHeightIndexRecord {
  readonly index: HeightIndex
  readonly generation: number
  seedEpoch?: number
  toggles: string
  eagerCompleted: boolean
  eagerStartedAt: number | undefined
}

/** Layout memory for one session, surviving OutputWindow remounts (the keyed
 *  foreground <Show> tears the whole render tree down on a tab switch). The
 *  remounted OutputWindow adopts its session's slot and re-renders at exact
 *  measured row heights and the exact prior scroll position instead of
 *  re-estimating, re-measuring, and re-tailing - the visible tab-switch
 *  reflow. Both members are imperative state outside the Solid graph. The two
 *  signals they hold, a HeightIndex's extentVersion and the scroll state's
 *  follow mode, have no owner, so root disposal never invalidates them and
 *  the next mount reads them again. */
export interface TranscriptLayoutSlot {
  /** The session the slot holds; the layout cache sets it. Diagnostic
   *  records of the transcript name it. */
  readonly sessionId?: string
  /** The last question displayed at this reading place, including a live arrival. */
  shownQuestionAt?: number
  /** User navigation cancels an outstanding first visit, even before the snapshot arrives. */
  questionLanding?: AbortController
  /** The generation-keyed measured extents; createSnapshotHeightIndex adopts
   *  and maintains it. */
  heightIndex?: TranscriptHeightIndexRecord
  /** The scroll controller's authoritative position, mutated in place by
   *  createOutputScrollController - the slot IS the state, no save/restore. */
  scroll?: TranscriptScrollState
  /** Measured height of the queued-message overlay (OutputWindow's trailing
   *  spacer); seeds the spacer on remount so the restored scroll extent is
   *  right at first paint. */
  pendingRows?: number
  /** The block that an inset stood below last. Its group stays split there after the inset goes, so that a dismissal
   *  takes away the inset's rows and nothing else. */
  breakAfter?: string
  /** Measured full-width row columns; seeds block wrap widths on remount so
   *  first layouts wrap the final shape (see context/transcript/row-width.ts). */
  rowWidth?: number
  /** The place a predecessor terminal held in this session (ARCH-DISTRIBUTION-031): a
   *  block's absolute index and the rows scrolled into it. The scroll
   *  controller holds it through every repave of the opening transcript and
   *  drops it at the person's first scroll. */
  restoreAnchor?: { readonly blockIndex: number; readonly rowOffsetWithinBlock: number }
}

/** Signal backed by a cross-mount slot field: the setter writes the reactive
 *  signal and the slot in one step, so the in-mount view and the remount seed
 *  can never diverge. Seeds from the slot's persisted value. */
export function createSlotSignal<K extends string>(
  slot: { [P in K]?: number },
  key: K,
): [Accessor<number>, (value: number) => void] {
  const [rows, setRows] = createSignal(slot[key] ?? 0)
  return [rows, (value) => {
    slot[key] = value
    setRows(value)
  }]
}

/** The scroll controller's cross-remount position state. Field semantics live
 *  with their one writer, the controller's frame loop
 *  (create-output-scroll-controller.ts). */
export interface TranscriptScrollState {
  offset: number
  anchor: ScrollAnchor | undefined
  anchorIdentity?: string
  textPosition?: MountedTextPosition
  /** Rows from the viewport top down to `textPosition`. */
  textDepth: number
  generation: number | undefined
  lastMaxScrollTop: number
  lastLeadingRows: number
  lastViewportWidth: number
  lastViewportRows: number
  /** Whether the reader follows the tail, and their message baseline. The
   *  controller's transition is its only writer. */
  readonly follow: Signal<TranscriptFollow>
}

/** The scroll state of a session no mount has shown yet: at the top, following. */
export function freshScrollState(): TranscriptScrollState {
  const [follow, setFollow] = createSignal<TranscriptFollow>(FOLLOWING)
  return {
    offset: 0,
    anchor: undefined,
    textDepth: 0,
    generation: undefined,
    lastMaxScrollTop: 0,
    lastLeadingRows: 0,
    lastViewportWidth: 0,
    lastViewportRows: 0,
    follow: [follow, setFollow],
  }
}

/** Mirrors the transcript cache's session floor (MAX_SESSIONS): layout memory
 *  for a session whose blocks were evicted re-measures on re-hydration anyway. */
const MAX_LAYOUT_SLOTS = 30

/** LRU per-session layout slots. The shell creates one cache for the app and
 *  hands the foreground's slot across the keyed OutputWindow remount boundary.
 *  The capacity follows the active session count, like the transcript cache,
 *  so switching among every working session keeps each one's scroll position
 *  and measured heights. */
export function createTranscriptLayoutCache(activeSessionCount: () => number = () => 0): (sessionId: string) => TranscriptLayoutSlot {
  const slots = new Map<string, TranscriptLayoutSlot>()
  return (sessionId) => {
    const existing = slots.get(sessionId)
    if (existing) {
      // Re-insertion keeps Map order = recency order.
      slots.delete(sessionId)
      slots.set(sessionId, existing)
      return existing
    }
    const slot: TranscriptLayoutSlot = { sessionId }
    slots.set(sessionId, slot)
    const capacity = Math.max(MAX_LAYOUT_SLOTS, activeSessionCount())
    for (const oldest of slots.keys()) {
      if (slots.size <= capacity) break
      slots.delete(oldest)
    }
    return slot
  }
}

/** Summed row delta of the corrections strictly above the anchor block - the
 *  amount the content under the viewport top just shifted by. */
export function upstreamCorrectionRows(corrections: readonly ExtentCorrection[], boundaryBlockIndex: number): number {
  let delta = 0
  for (const correction of corrections) if (correction.blockIndex < boundaryBlockIndex) delta += correction.deltaRows
  return delta
}

interface ScrollBoxHookHandlers {
  /** The frame decision: runs before the rows report this frame's layout, so
   *  rows it mounts join this frame's later layout rounds. */
  readonly onFrameStart: (dt: number) => void
  /** Runs after the rows report their sizes and before paint: measurements
   *  and corrections apply before paint, so no uncompensated position paints. */
  readonly onFrame: (dt: number) => void
  /** Wheel input, routed to the controller INSTEAD of OpenTUI's base handler. */
  readonly onWheel: (event: MouseEvent) => void
  /** Scrollbar press or drag (after the base handler applied it). */
  readonly onScrollbarDrag: (event: MouseEvent) => void
  /** Native selection dragging, observed after OpenTUI updates its auto-scroll target. */
  readonly onSelectionDrag: (event: MouseEvent) => void
  readonly onSelectionEnd: () => void
  /** Runs after every viewport or content size change. Later native layout
   *  rounds can resize reactive spacers after onFrame and re-clamp the offset.
   *  The controller reconciles the extent and reading anchor on that geometry,
   *  then reasserts the offset before paint without consuming frame input again. */
  readonly onResize: () => void
}

function readMouseEvent<Target extends object>(target: Target): ((event: MouseEvent) => void) | undefined {
  if (!("onMouseEvent" in target) || typeof target.onMouseEvent !== "function") return undefined
  const method = target.onMouseEvent
  return (event) => method.call(target, event)
}

/** Wrap OpenTUI's protected update/mouse hooks so the scroll controller solely
 *  owns scrollTop: wheel events bypass the base handler and every tick funnels
 *  through one pre-paint decision. Returns the function that restores the hooks. */
export function patchScrollBoxHooks(e: ScrollBoxRenderable, handlers: ScrollBoxHookHandlers): () => void {
  const baseMouseEvent = readMouseEvent(e)
  const restoreLayoutHooks = patchScrollBoxLayoutHooks(e, handlers)
  Reflect.set(e, "onMouseEvent", (event: MouseEvent) => {
    // Ownership inversion: wheel input never reaches OpenTUI's base scroll
    // handler - the controller computes and writes the offset itself. Every
    // other mouse event (selection, clicks) passes through untouched.
    if (event.type === "scroll") {
      handlers.onWheel(event)
      return
    }
    baseMouseEvent?.(event)
    // The base handler stops the propagation of each press, drag, and release
    // that it applies to a scrollbar.
    if (event.propagationStopped) handlers.onScrollbarDrag(event)
    else if (event.type === "drag" && event.isDragging) handlers.onSelectionDrag(event)
    else if (event.type === "up" || event.type === "drag-end") handlers.onSelectionEnd()
  })
  return () => {
    restoreLayoutHooks()
    Reflect.deleteProperty(e, "onMouseEvent")
  }
}

export function recordZeroHeightBlocks(index: HeightIndex, zeroHeightBlockIndices: readonly number[]): void {
  if (zeroHeightBlockIndices.length === 0) return
  index.recordMeasuredBatch(zeroHeightBlockIndices.map((blockIndex) => [blockIndex, 0] as const))
}

/** Restore an estimate for blocks that a visibility change reveals. Their
 * measured zero height described the hidden representation, not the visible
 * block that will mount later. */
export function seedRevealedBlockEstimates(index: HeightIndex, prior: ReadonlySet<number>, current: ReadonlySet<number>): void {
  const revealed = [...prior].filter((blockIndex) => !current.has(blockIndex))
  if (revealed.length > 0) index.seedEstimatedBatch(revealed.map((blockIndex) => [blockIndex, DEFAULT_ESTIMATE] as const))
}

/** Live mounted transcript rows, keyed by renderable: the source positions
 *  that keep the reading anchor on the same text across reflow. Rows report
 *  their own size changes; width changes and demotion request a fresh report. */
type MountedRow = Pick<Renderable, "getLayout" | "getChildren">

export interface MountedRowRegistry {
  /** Track a mounted row and its reactive block index; returns its disposer.
   * `report` queues the row's laid-out height in the index as the row decides:
   * a measurement, an estimate while its content holds the height, or nothing
   * between layouts. A row without `report` records no height. */
  register(el: MountedRow, absoluteIndex: () => number, report?: (index: HeightIndex, height: number) => void): () => void
  /** Report every mounted height, as native layout holds it, after a width
   * change, a measurement demotion, or a land. Rows outside the viewport lay
   * out without a size callback, so only this reaches them. Costs one native
   * layout read per row; scroll frames do not call it. */
  reportHeights(index: HeightIndex): void
  /** Capture the source position at a scroll-content row within this block. */
  captureText(blockIndex: number, rowOffset: number): MountedTextPosition | undefined
  /** Capture the source position of the first text row in `el`, or undefined
   *  while `el` is not inside a mounted row. */
  captureFirstText(el: Renderable): MountedTextPosition | undefined
  /** Resolve to the scroll content's current laid-out row, before paint. */
  resolveText(blockIndex: number, position: MountedTextPosition): number | undefined
  /** The block's laid-out scroll-content rows, or undefined while it is not
   *  mounted or not laid out yet. */
  layoutRows(blockIndex: number): { readonly top: number; readonly height: number } | undefined
  /** The laid-out row of `el` within the block's row, or undefined while `el`
   *  is not inside that mounted row. */
  rowWithin(blockIndex: number, el: Renderable): number | undefined
  /** The laid-out scroll-content row of `el`, or undefined while `el` is not
   *  inside a mounted row. */
  contentRow(el: Renderable): number | undefined
  /** The first and last mounted block and how many rows mount, for a
   *  change of the width and a diagnostic record. Walks every mounted row; no
   *  scroll frame calls it. */
  mountedRange(): { readonly first: number; readonly last: number; readonly count: number } | undefined
}

interface MountedTextPosition {
  /** The text that the position was taken on. While it stays mounted in its
   *  row it holds the position, also when rows come and go around it, as when
   *  calls fold into a line (PI-INTERACTION-254). A registry that places rows
   *  without mounted text states the path alone. */
  readonly text?: WeakRef<TextBufferRenderable>
  /** Where that text sits in its row, which finds it again after the row remounts. */
  readonly path: readonly number[]
  readonly sourceLine: number
  /** Columns from the start of the source line, so a change of an earlier line does not move it. */
  readonly displayColumn: number
}

export function createMountedRowRegistry(): MountedRowRegistry {
  const rows = new Map<MountedRow, { blockIndex: number; report: ((index: HeightIndex, height: number) => void) | undefined }>()
  const rowsByBlock = new Map<number, MountedRow>()
  const resolved = new WeakMap<TextBufferRenderable, { position: MountedTextPosition; width: number; height: number; visual: number | undefined }>()
  const watched = new WeakMap<TextBufferRenderable, () => void>()
  function unwatch(el: MountedRow): void {
    if (el instanceof TextBufferRenderable) {
      const invalidate = watched.get(el)
      if (invalidate) el.off("line-info-change", invalidate)
      watched.delete(el)
      resolved.delete(el)
    } else {
      for (const child of el.getChildren()) unwatch(child)
    }
  }
  function capture(el: MountedRow, row: number, path: readonly number[]): MountedTextPosition | undefined {
    if (el instanceof TextBufferRenderable) {
      const info = el.lineInfo
      const visual = Math.floor(row) + el.scrollY
      const sourceLine = info.lineSources[visual]
      const column = info.lineStartCols[visual]
      if (sourceLine === undefined || column === undefined) return undefined
      const start = info.lineStartCols[info.lineSources.indexOf(sourceLine)] ?? column
      return { text: new WeakRef(el), path, sourceLine, displayColumn: column - start }
    }
    const children = el.getChildren()
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (!child) continue
      const layout = child.getLayout()
      if (row < layout.top || row >= layout.top + layout.height) continue
      const found = capture(child, row - layout.top, [...path, i])
      if (found) return found
    }
    return undefined
  }
  return {
    register(el, absoluteIndex, report) {
      const dispose = createRoot(cleanup => {
        createComputed(on(absoluteIndex, blockIndex => {
          const prior = rows.get(el)?.blockIndex
          // Reindexing can briefly overlap another row's old index.
          if (prior !== undefined && rowsByBlock.get(prior) === el) rowsByBlock.delete(prior)
          rows.set(el, { blockIndex, report })
          rowsByBlock.set(blockIndex, el)
        }))
        return cleanup
      })
      return () => {
        dispose()
        const blockIndex = rows.get(el)?.blockIndex
        if (blockIndex !== undefined && rowsByBlock.get(blockIndex) === el) rowsByBlock.delete(blockIndex)
        rows.delete(el)
        unwatch(el)
      }
    },
    reportHeights(index) {
      for (const [el, { report }] of rows) report?.(index, el.getLayout().height)
    },
    captureText(blockIndex, rowOffset) {
      const row = rowsByBlock.get(blockIndex)
      if (!row) return undefined
      return capture(row, rowOffset - row.getLayout().top, [])
    },
    captureFirstText(el) {
      const path: number[] = []
      for (let node = el; !rows.has(node); node = node.parent) {
        if (!node.parent) return undefined
        path.unshift(node.parent.getChildren().indexOf(node))
      }
      return capture(el, 0, path)
    },
    resolveText(blockIndex, position) {
      const row = rowsByBlock.get(blockIndex)
      if (!row) return undefined
      let el: MountedRow | undefined = position.text?.deref()
      let top = row.getLayout().top
      let offset = 0
      let node: Renderable | null = el instanceof TextBufferRenderable && !el.isDestroyed ? el : null
      while (node && node !== row) {
        offset += node.getLayout().top
        node = node.parent
      }
      if (node) top += offset
      else {
        el = row
        for (const childIndex of position.path) {
          el = el.getChildren()[childIndex]
          if (!el) return undefined
          top += el.getLayout().top
        }
      }
      if (!(el instanceof TextBufferRenderable)) return undefined
      if (!watched.has(el)) {
        const leaf = el
        const invalidate = () => { resolved.delete(leaf) }
        leaf.on("line-info-change", invalidate)
        watched.set(leaf, invalidate)
      }
      const layout = el.getLayout()
      // Reactive virtualization can remount the anchor during a layout round.
      // Its native dimensions are NaN until the next round lays it out.
      if (!Number.isFinite(layout.height)) return undefined
      let cached = resolved.get(el)
      // Native text stays isDirty after painting in 0.6. Its line-info event
      // invalidates source mappings on content changes without polling the text.
      if (!cached || cached.position !== position || cached.width !== layout.width || cached.height !== layout.height) {
        const info = el.lineInfo
        let visual: number | undefined
        let start: number | undefined
        for (let i = 0; i < info.lineSources.length; i++) {
          const column = info.lineStartCols[i]
          if (info.lineSources[i] !== position.sourceLine || column === undefined) continue
          start ??= column
          if (column - start <= position.displayColumn) visual = i
        }
        cached = { position, width: layout.width, height: layout.height, visual }
        resolved.set(el, cached)
      }
      return cached.visual === undefined ? undefined : top + cached.visual - el.scrollY
    },
    rowWithin(blockIndex, el) {
      const row = rowsByBlock.get(blockIndex)
      let offset = 0
      for (let node: Renderable | null = el; node; node = node.parent) {
        if (node === row) return offset
        offset += node.getLayout().top
      }
      return undefined
    },
    contentRow(el) {
      let offset = 0
      for (let node: Renderable | null = el; node; node = node.parent) {
        offset += node.getLayout().top
        if (rows.has(node)) return Number.isFinite(offset) ? offset : undefined
      }
      return undefined
    },
    layoutRows(blockIndex) {
      const layout = rowsByBlock.get(blockIndex)?.getLayout()
      return layout === undefined || !Number.isFinite(layout.height) ? undefined : { top: layout.top, height: layout.height }
    },
    mountedRange() {
      let first = Number.POSITIVE_INFINITY
      let last = Number.NEGATIVE_INFINITY
      for (const blockIndex of rowsByBlock.keys()) {
        first = Math.min(first, blockIndex)
        last = Math.max(last, blockIndex)
      }
      return rowsByBlock.size === 0 ? undefined : { first, last, count: rowsByBlock.size }
    },
  }
}

export interface BlockLanding {
  readonly kind: "land"
  readonly blockIndex: number
  readonly focus: (() => number | undefined) | undefined
  readonly question: AbortSignal | undefined
}
type BlockTarget = BlockLanding | { readonly kind: "restore"; readonly blockIndex: number; readonly rowOffsetWithinBlock: number }

/** Take one target per frame. Only a question can land again when the dock
 *  takes its rows after the first layout. */
export class BlockTargets {
  private pending: BlockTarget | undefined
  private explanation: BlockLanding | undefined

  queue(target: BlockTarget | undefined): void { this.pending = target }

  releaseExplanation(): void { this.explanation = undefined }

  take(viewportGrowth: number): BlockTarget | undefined {
    if (viewportGrowth > 0 || this.explanation?.question?.aborted) this.explanation = undefined
    const next = this.pending
    this.pending = undefined
    if (!next || (next.kind === "land" && next.question?.aborted)) return viewportGrowth < 0 ? this.explanation : undefined
    this.explanation = next.kind === "land" && next.question ? next : undefined
    return next
  }
}

/** The offset that puts the middle of a block of `height` rows at `top` in the
 *  middle of the viewport. A block taller than the viewport shows from its top. */
export function centredTop(top: number, height: number, viewportRows: number): number {
  return height >= viewportRows ? top : top - Math.floor((viewportRows - height) / 2)
}

/** The stable viewport-top reference. When the top is over mounted content we
 *  anchor to that block row. When it is inside a spacer, we anchor to the nearest
 *  hydrated boundary plus distance; a spacer estimate is never promoted into a
 *  fake source block. A viewport top inside the leading extent (the session intro
 *  renders inside the scrollbox ABOVE the transcript rows) is a block-0 anchor
 *  with a NEGATIVE within-block offset, so positions over the intro round-trip
 *  exactly. The trailing notice row and the queued-message spacer need no
 *  representation: they sit below all content, so captures and re-pins cancel
 *  and bottom-follow uses the element's real scrollHeight. */
export type ScrollAnchor =
  | { readonly kind: "block"; readonly blockIndex: number; readonly rowOffsetWithinBlock: number }
  | { readonly kind: "before-window"; readonly blockIndex: number; readonly distanceRows: number }
  | { readonly kind: "after-window"; readonly blockIndex: number; readonly distanceRows: number }

export function anchorAtOffset(scrollTop: number, index: HeightIndex, geometry?: WindowGeometry, leadingRows = 0): ScrollAnchor {
  const contentTop = scrollTop - leadingRows
  if (contentTop < 0) return { kind: "block", blockIndex: 0, rowOffsetWithinBlock: contentTop }
  if (geometry && geometry.startBlockIndex !== null && geometry.endBlockIndex !== null) {
    const spacers = spacerRows(geometry, index)
    const windowEnd = index.blockIndexToRowOffset(geometry.endBlockIndex + 1)
    if (contentTop < spacers.top) return { kind: "before-window", blockIndex: geometry.startBlockIndex, distanceRows: spacers.top - contentTop }
    if (contentTop >= windowEnd) return { kind: "after-window", blockIndex: geometry.endBlockIndex + 1, distanceRows: contentTop - windowEnd }
  }
  const blockIndex = index.rowOffsetToBlockIndex(contentTop)
  return { kind: "block", blockIndex, rowOffsetWithinBlock: Math.max(0, contentTop - index.blockIndexToRowOffset(blockIndex)) }
}

/** Where a reader stands in one session's transcript, as a place another
 *  process can find again (ARCH-DISTRIBUTION-031): following the live end, or a block's
 *  absolute index and the rows scrolled into it. Measured offsets are this
 *  process's own and never travel. A place handed in and not shown yet is
 *  handed on as it came. */
export function transcriptPlace(slot: TranscriptLayoutSlot, snapshot: TranscriptSnapshot | undefined): LaunchScroll | undefined {
  if (slot.restoreAnchor) return slot.restoreAnchor
  const { scroll: state, heightIndex: record } = slot
  if (!state || !snapshot || !record || record.generation !== snapshot.generation) return undefined
  if (!snapshot.window.hasAfter && state.offset >= state.lastMaxScrollTop) return { tail: true }
  const anchor = anchorAtOffset(state.offset, record.index, windowGeometry(snapshot), state.lastLeadingRows)
  return anchor.kind === "block" ? { blockIndex: anchor.blockIndex, rowOffsetWithinBlock: anchor.rowOffsetWithinBlock } : undefined
}

type PageAction = "page-up" | "page-down" | "half-page-up" | "half-page-down"

/** The viewport the mounted range covers. A prepend can reseed estimates
 *  before the next scroll frame. Shift the cover with the same content so
 *  native mouse targets survive until that frame resolves the text anchor. */
export function createViewport(
  state: TranscriptScrollState,
  snapshot: Accessor<TranscriptSnapshot | undefined>,
  heightIndex: Accessor<HeightIndex>,
  seekingHead: () => boolean,
  jumpTarget?: () => number | undefined,
  leadingRows?: Accessor<number>,
) {
  const [painted, publish] = createSignal({ scrollTop: state.offset, viewportRows: 0, dragging: false, first: 0, firstTop: 0 })
  const viewport = createMemo(() => {
    const v = painted()
    const snap = snapshot()
    const first = snap?.window.startBlockIndex ?? 0
    const target = jumpTarget?.()
    if (target !== undefined && target >= first && target <= (snap?.window.endBlockIndex ?? -1)) {
      return { ...v, scrollTop: heightIndex().blockIndexToRowOffset(target) }
    }
    if (seekingHead()) return { ...v, scrollTop: heightIndex().blockIndexToRowOffset(first) }
    if (!snap || snap.generation !== state.generation || first >= v.first || v.scrollTop < v.firstTop) return v
    return { ...v, scrollTop: v.scrollTop + heightIndex().blockIndexToRowOffset(v.first) - v.firstTop }
  })
  /** `shift` is how far the rows move in the layout that this frame still does. */
  function sync(e: ScrollBoxRenderable, dragging: boolean, shift = 0) {
    const scrollTop = Math.max(0, e.scrollTop + shift)
    const first = untrack(snapshot)?.window.startBlockIndex ?? 0
    publish(v => v.scrollTop === scrollTop && v.viewportRows === e.viewport.height && v.dragging === dragging && v.first === first
      ? v
      : { scrollTop, viewportRows: e.viewport.height, dragging, first, firstTop: untrack(heightIndex).blockIndexToRowOffset(first) })
  }
  /** Absolute blocks on screen and one screen on either side. A folded row
   * can hold more than the block budget, so both store trims and explicit
   * cuts must respect the measured span (ARCH-PROTOCOL-060). */
  function readerSpan() {
    const { scrollTop, viewportRows } = viewport()
    const top = scrollTop - (leadingRows?.() ?? 0)
    const index = heightIndex()
    index.extentVersion()
    const blockAt = (row: number) => index.rowOffsetToBlockIndex(Math.max(0, row))
    return {
      first: blockAt(top),
      last: blockAt(top + viewportRows),
      bufferFirst: blockAt(top - viewportRows),
      bufferLast: blockAt(top + viewportRows * 2),
    }
  }
  function evictionCut(): number | undefined {
    const bounds = snapshot()?.window
    if (!bounds) return
    const { startBlockIndex: start, endBlockIndex: end } = bounds
    if (start === null || end === null || end - start + 1 <= RESIDENT_BLOCK_BUDGET) return
    const { first, bufferFirst } = readerSpan()
    const cut = Math.min(first - EVICT_PROTECTED_BLOCKS, bufferFirst, end)
    return cut - start >= EVICT_MIN_BLOCKS ? cut : undefined
  }
  return { viewport, sync, readerSpan, evictionCut }
}

function pageRows(action: PageAction, height: number): number {
  const rows = action.startsWith("half-") ? Math.max(1, Math.floor(height / 2)) : height
  return action.endsWith("up") ? -rows : rows
}

/** Relative input belongs to the frame that can display it. A page never
 *  spends its movement on a spacer, and the first layout after a prepend
 *  compensates the previous reading position before another step uses it.
 *  The queue holds one direction of travel: wheel rows and pages toward it
 *  add up, and input against it starts again from the painted rows. */
export function createScrollSteps(profile: WheelProfile, mounted: MountedRowRegistry | undefined) {
  const wheelRows = createWheelRows(profile)
  const pages: PageAction[] = []
  let wheel = 0
  let queuedAt = 0
  // The next step needs rows that are not loaded yet.
  let waiting = false
  // The read that the waiting step needs failed.
  let released = false
  // The edge whose last read failed reads again only after the next input:
  // a failure notice repaints, and a read per paint would repeat the failure
  // as fast as the runtime answers it.
  let failedSign = 0
  let head = false
  let generation: number | undefined
  let start: number | null | undefined

  const queuedSign = () => Math.sign(pages[0] ? pageRows(pages[0], 1) : wheel)

  function dropQueued(): void {
    pages.length = 0
    wheel = 0
    queuedAt = 0
    waiting = false
    released = false
  }

  function clear(): void {
    dropQueued()
    head = false
    failedSign = 0
  }

  function take(e: ScrollBoxRenderable, snap: TranscriptSnapshot, index: HeightIndex, offset: number, leading: number, now: number) {
    const window = snap.window
    const changed = generation !== snap.generation || start !== window.startBlockIndex
    generation = snap.generation
    start = window.startBlockIndex
    if (head) {
      head = window.hasBefore
      // Input queued behind Home moves from the head once the head paints.
      if (pages.length || wheel) e.requestRender()
      return { step: index.blockIndexToRowOffset(start ?? 0) - offset, source: "command.top" }
    }
    const top = offset - leading
    const action = pages[0]
    if (!action && !wheel) return
    const height = e.viewport.height
    if (snap.status.kind === "loading" || height === 0) return
    if (changed) { e.requestRender(); return }
    let step = action ? pageRows(action, height) : frameWheelRows(profile, wheel)
    const source = action ? `command.${action}` : "user.wheel"
    const older = step < 0
    let space = Infinity
    if (older ? window.hasBefore : window.hasAfter) {
      space = older
        ? top - index.blockIndexToRowOffset(start ?? 0)
        : index.blockIndexToRowOffset((window.endBlockIndex ?? -1) + 1) - top - height
      // A coalesced wheel burst can be larger than an entire loaded window.
      if (!action && Math.abs(step) > height) step = Math.sign(step) * height
      waiting = space < Math.abs(step)
      if (waiting && !released) return
      if (waiting) {
        // No rows arrive for the rest of this motion: it ends on the loaded edge.
        step = Math.sign(step) * Math.max(0, space)
        dropQueued()
        return step === 0 ? undefined : { step, source }
      }
    }
    waiting = false
    if (action) {
      // A burst can skip intermediate paints inside the overscan. Beyond
      // it the next layout must settle before another page consumes rows.
      let count = 1
      while (count < pages.length) {
        // SAFETY: The queue is dense and the splice runs only after this walk.
        const next = step + pageRows(pages[count]!, height)
        if (Math.abs(next) > space) break
        const edge = offset + next + (older ? 0 : height - 1)
        const block = index.rowOffsetToBlockIndex(edge - leading)
        const rows = mounted?.layoutRows(block)
        if (!rows || edge < rows.top || edge >= rows.top + rows.height) break
        step = next
        count++
      }
      pages.splice(0, count)
    } else wheel -= step
    queuedAt = wheel ? now : 0
    if (pages.length || wheel) e.requestRender()
    return { step, source }
  }

  return {
    clear, take,
    /** Home's head arrived. Input queued since the jump began moves from
     *  the head after the step that places it. */
    seekHead() { head = true },
    seekingHead: () => head,
    get pendingWheelRows() { return wheel },
    // Reserve a screen per queued page, including half pages. Prefetch
    // follows the unresolved destination, not only the last paint.
    leadRows: (height: number) => pages.length * height + Math.abs(wheel),
    get wheelQueuedAt() { return queuedAt },
    direction: queuedSign,
    page(action: PageAction) {
      failedSign = 0
      if (pageRows(action, 1) * queuedSign() < 0) dropQueued()
      pages.push(action)
    },
    report(sign: WheelDirection, at: number) {
      // Opposite wheel reports net within a burst. A reversal after a
      // blocked frame or against a queued page starts at what the reader
      // can still see instead.
      if ((waiting && sign * wheel < 0) || (pages[0] && sign * pageRows(pages[0], 1) < 0)) dropQueued()
      failedSign = 0
      if (!wheel) queuedAt = at
      wheel += sign * wheelRows(sign, at)
    },
    /** A read toward `sign` failed and was reported. A step that waits for
     *  it ends on the loaded edge in the next frame. */
    readFailed(sign: number) {
      failedSign = sign
      if (waiting && queuedSign() === sign) released = true
    },
    mayRead: (sign: number) => sign !== failedSign,
    pageRows,
  }
}

/** The paging signals for one scrolled frame: which unhydrated edge the viewport
 *  approaches, and the underfill deficit that warrants a tail read. Pure
 *  window math over the extent index; the scroll controller acts on the result. */
export function frameEdgeSignals(
  el: ScrollGeometryElement,
  snapshot: TranscriptSnapshot,
  index: HeightIndex,
  direction = 0,
  leadingRows = 0,
  queuedRows = 0,
) {
  const geometry = windowGeometry(snapshot)
  const spacers = spacerRows(geometry, index)
  const viewportRows = el.viewport.height
  const bottom = index.totalRows() - spacers.bottom
  const windowRows = Math.max(0, bottom - spacers.top)
  const top = el.scrollTop - leadingRows
  // At 30 page steps per second, 100 ms spends three screens before
  // layout. Double the lead on a slow lane, only in the direction of travel.
  const lead = viewportRows * ((snapshot.window.lastPageMs ?? 0) >= 100 ? 8 : 4) + queuedRows
  const older = snapshot.window.hasBefore && top - spacers.top <= (direction < 0 ? lead : NEAR_EDGE_ROWS)
  const newer = snapshot.window.hasAfter && bottom - top - viewportRows <= (direction > 0 ? lead : NEAR_EDGE_ROWS)
  const edge: EdgeDirection | null = older && (!newer || direction <= 0) ? "older" : newer ? "newer" : null
  const deficit = snapshot.window.hasBefore ? Math.max(0, viewportRows - windowRows) : 0
  return { edge, deficit }
}

export interface ScrollGeometryElement {
  readonly scrollTop: number
  readonly viewport: { readonly height: number }
  readonly scrollHeight: number
}

export function maxScrollTop(el: ScrollGeometryElement): number {
  return Math.max(0, el.scrollHeight - el.viewport.height)
}
