import { createEffect, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"

import type { ReadingState } from "../../client/reading/reading-state.js"
import type { SessionMemory } from "../../client/session/residents/session-residents.js"
import { rowBlockIdentities, rowHolding, rowIdentity, type TranscriptViewRow } from "../../client/session/residents/tool-runs.js"
import { swipeAbandoned } from "../screens/screen-swipe.js"

export interface ReaderExpansionState {
  readonly pending: boolean
  readonly following: boolean
}

/** Calls `pinTail` when the viewport or transcript content resizes under a
 * reader who follows the live tail, and otherwise `holdReader` to keep the
 * reader's row in place. A resize
 * can reflow the rows above the reader with no DOM mutation, such as a pane
 * width change or a rotation, and the browser's own anchoring is off. The
 * caller owns following intent and the reader's anchor. Disposing stops all
 * layout observation. */
export function followTranscriptLayout(viewport: HTMLElement, content: HTMLElement, following: () => boolean, pinTail: () => void, holdReader: () => void, afterLayout?: () => void): () => void {
  const observer = new ResizeObserver(() => {
    if (following()) pinTail()
    else holdReader()
    afterLayout?.()
  })
  observer.observe(viewport)
  observer.observe(content)
  return () => observer.disconnect()
}

/** Scrolls the transcript for a wheel over a control that lies over it but
 *  outside its scroller, where a wheel scrolls nothing by itself. `onGesture`
 *  hears the reader's input first. A wheel that began over the transcript still
 *  scrolls it when a control comes under the pointer, and only such an event
 *  cannot be canceled. A wheel with Ctrl is the browser's zoom. */
export function scrollBeneath(event: WheelEvent, scroller: HTMLElement | undefined, onGesture: () => void): void {
  if (event.ctrlKey || !event.cancelable) return
  event.preventDefault()
  onGesture()
  scroller?.scrollBy({ top: event.deltaY, behavior: "instant" })
}

/** A delivery can reach the resident before the frame with its output.
 *  Only the line count on a visible command heading has been read. Use
 *  the same clearances as a landing, above the prompt and below Find. */
export function createWatchVisibility() {
  // Keep lookups only for the last visible pane's pending commands. A folded
  // or paged-out command cannot appear on scroll, resize or text change alone.
  let headings = new Map<string, HTMLElement | null>()
  return (viewport: HTMLElement, watches: SessionMemory["watches"], mutations: readonly MutationRecord[] = []): void => {
    if (!watches?.first() || viewport.ownerDocument.hidden || viewport.closest("[inert]")) {
      headings.clear()
      return
    }
    const previous = headings
    headings = new Map()
    const inserted = mutations.some(change => change.attributeName === "data-watch-tool" || [...change.addedNodes].some(node => node.nodeType === 1))
    const rect = viewport.getBoundingClientRect()
    const style = getComputedStyle(viewport)
    const top = rect.top + Number(style.scrollPaddingTop.replace("px", ""))
    const bottom = rect.bottom - Number(style.scrollPaddingBottom.replace("px", ""))
    for (const { toolUseId: id } of watches.unread()) {
      let heading = previous.get(id)
      if (heading === undefined || (heading === null ? inserted : !viewport.contains(heading) || heading.dataset.watchTool !== id)) {
        heading = viewport.querySelector<HTMLElement>(`[data-watch-tool="${CSS.escape(id)}"]`)
      }
      headings.set(id, heading)
      if (!heading) continue
      const bounds = heading.getBoundingClientRect()
      const count = heading.dataset.watchLines
      if (count !== undefined && bounds.height > 0 && bounds.bottom > top && bounds.top < bottom) watches.seen(id, Number(count))
    }
  }
}

/** Publishes the rendered height of an element inside a resident pane
 *  to that shared pane as the CSS length `property`, and follows it as the
 *  element resizes. The transcript reads the length to keep its newest output
 *  and the row a landing centers clear of the element. Measured, not
 *  declared, because the element grows with its content. A change to `remeasureOn`
 *  publishes the height before a landing can run, ahead of ResizeObserver. Disposing stops the
 *  observation and removes the length. */
export function publishPaneHeight(element: HTMLElement, property: string, remeasureOn?: Accessor<unknown>): () => void {
  // SAFETY: Composer and FindBar mount inside PersistentPane before their onMount callbacks run.
  const pane = element.closest<HTMLElement>(".pane-resident")!
  const measure = (): void => pane.style.setProperty(property, `${element.offsetHeight}px`)
  const observer = new ResizeObserver(measure)
  // The border box, because the height read is offsetHeight: a padding change
  // alone, such as the home-indicator inset returning as the keyboard closes,
  // leaves the content box as it was.
  observer.observe(element, { box: "border-box" })
  if (remeasureOn) createEffect(on(remeasureOn, measure))
  else measure()
  return () => {
    observer.disconnect()
    pane.style.removeProperty(property)
  }
}

export type ReaderDisclosureIntent =
  | { readonly action: "open"; readonly pending: boolean }
  | { readonly action: "close" }

export interface ReaderExpansionMutation extends ReaderExpansionState {
  readonly consumed: boolean
}

export interface ReaderAnchorRect {
  readonly id: string
  readonly top: number
  readonly bottom: number
}

/** A folded group can hold hundreds of blocks. Keep the prepared screens
 * above a following reader through live appends, and a screen either side
 * of a reading position. Only visible rows go to the recovery owner.
 * `rendered` measures the rows from the first that reaches below a position. */
export function transcriptReader(rendered: (from: number) => Iterable<ReaderAnchorRect>, rows: readonly TranscriptViewRow[], viewport: Pick<DOMRect, "top" | "bottom">, following: boolean, readAhead: boolean): NonNullable<SessionMemory["reader"]> {
  const margin = readAhead ? (viewport.bottom - viewport.top) * (following ? LEAD_SCREENS : 1) : 0
  const visible = new Set<string>()
  let first: string | undefined
  let last: string | undefined
  for (const row of rendered(viewport.top - margin)) {
    if (row.top >= viewport.bottom + margin) break
    if (row.bottom <= viewport.top - margin) continue
    first ??= row.id
    last = row.id
    if (!following && row.bottom > viewport.top && row.top < viewport.bottom) visible.add(row.id)
  }
  const blockIds: string[] = []
  const nearby: string[] = []
  for (const row of rows) {
    const key = rowIdentity(row)
    const boundary = readAhead && (key === first || key === last)
    if (!boundary && !visible.has(key)) continue
    const ids = rowBlockIdentities(row)
    if (visible.has(key)) for (const id of ids) blockIds.push(id)
    if (boundary && ids.length > 0) nearby.push(ids[0]!, ids.at(-1)!)
  }
  return readAhead ? { following, blockIds, nearby } : { following, blockIds }
}

/** Selects the first transcript row that reaches into the visible viewport.
 *  It reads `rows` only up to that row. */
function firstVisibleReaderAnchor<Row extends ReaderAnchorRect>(rows: Iterable<Row>, viewportTop: number, restorableRows?: readonly TranscriptViewRow[]): Row | undefined {
  for (const row of rows) {
    if (row.bottom <= viewportTop) continue
    // An open heading owns no blocks. A saved position needs both the
    // coordinate and the measured offset of the real row below it.
    const candidate = restorableRows?.find(item => rowIdentity(item) === row.id)
    if (candidate?.kind !== "turnFold" || !candidate.open) return row
  }
  return undefined
}

/** A rendered row with its measured place in the viewport. */
export interface RenderedRow extends ReaderAnchorRect {
  readonly element: HTMLElement
}

/** The row the reader is on, with how far its top sits from the transcript's
 *  top edge. */
export interface ReaderRow extends RenderedRow {
  readonly offset: number
}

export const measured = (id: string, element: HTMLElement): RenderedRow => {
  const { top, bottom } = element.getBoundingClientRect()
  return { id, top, bottom, element }
}

/** The index of the first of `elements`, which stack in document order, that
 *  reaches below `from`, or their number when none does. */
function firstReaching(elements: ArrayLike<HTMLElement>, from: number): number {
  let first = 0
  for (let end = elements.length; first < end;) {
    const middle = Math.floor((first + end) / 2)
    if (elements[middle]!.getBoundingClientRect().bottom <= from) first = middle + 1
    else end = middle
  }
  return first
}

/** The rendered rows in document order, from the first that reaches below
 *  `from`. Rows stack, so the search for that one measures only a few.
 *  @yields {RenderedRow} Each row, measured only as it is read. */
export function* measuredRows(scroller: HTMLElement, from = Number.NEGATIVE_INFINITY): Generator<RenderedRow> {
  const elements = scroller.querySelectorAll<HTMLElement>(".row[data-block]")
  for (let index = from > Number.NEGATIVE_INFINITY ? firstReaching(elements, from) : 0; index < elements.length; index += 1) {
    const element = elements[index]!
    const id = element.dataset.block
    if (id !== undefined) yield measured(id, element)
  }
}

/** The first row that reaches into the viewport, the row the reader is on. */
export function firstReaderRow(scroller: HTMLElement, rows: readonly TranscriptViewRow[]): ReaderRow | undefined {
  const { top } = scroller.getBoundingClientRect()
  const row = firstVisibleReaderAnchor(measuredRows(scroller, top), top, rows)
  return row && { ...row, offset: row.top - top }
}

/** The layout offset, in its call, of what the reader is on there: the opened
 *  output once the call's own row is above the view, and that row otherwise. The
 *  own row is under the heading of the line that the call opens, or is the only
 *  heading. A notice of the call comes between the two. In a diff the reader is
 *  on one of its lines, because a landed diff can bring context above it. A line
 *  that leaves keeps its last place in the output. Zero for a part that is no
 *  call. */
function readerCallOffset(call: HTMLElement | undefined, viewportTop: number): () => number {
  const ownRow = () => [...call?.querySelectorAll<HTMLElement>(":scope > .tool-head") ?? []].at(-1)
  const aboveView = (ownRow()?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY) <= viewportTop
  const output = aboveView ? call?.querySelector<HTMLElement>(":scope > .tool-body") : undefined
  const lines = output?.querySelectorAll<HTMLElement>(".diff-file-header, .diff-line")
  const line = lines?.[firstReaching(lines, viewportTop)]
  let below = 0
  return () => {
    if (!output?.isConnected) return ownRow()?.offsetTop ?? 0
    if (line?.isConnected) below = line.offsetTop - output.offsetTop
    return output.offsetTop + below
  }
}

/** The layout offset, in its row, of the part that the reader is on: a call that
 *  stands alone, or in a tool group the heading or a call, because a row that joins the group above it moves it, and
 *  so does the heading of a line that comes or leaves. The answer follows later
 *  layouts. A line that forms closed hides its later calls, which stay mounted
 *  without a height, and its heading, the nearest part before them that shows,
 *  takes their place. Zero for a row without calls, and once the part left
 *  the page. */
export function readerGroupOffset(row: HTMLElement, viewportTop: number): () => number {
  const parts = [...row.querySelectorAll<HTMLElement>(".timed-block > .tool, .tool-group > .tool-head, .tool-group > .group-body > *")]
  const reader = parts.find(part => part.getBoundingClientRect().bottom > viewportTop)
  const callOffset = readerCallOffset(reader, viewportTop)
  return () => {
    if (!reader?.isConnected) return 0
    // A cycle puts the call under its own heading, not the preceding call.
    if (reader.offsetHeight) return reader.offsetTop + callOffset()
    for (let part = reader.previousElementSibling; part; part = part.previousElementSibling) {
      if ("offsetHeight" in part && part.offsetHeight && "offsetTop" in part && typeof part.offsetTop === "number") return part.offsetTop
    }
    return 0
  }
}

/** The place, for a reader anchor, of a call in view. The anchor reads layout
 *  offsets, which no entrance animation moves; they miss the group's own offset
 *  in its row, so only their change has a meaning. Nothing for a call out of
 *  view, or below an opened call of its group in view, whose output would move
 *  to keep this call in place. */
export function callRowPlace(call: HTMLElement, viewport: Pick<DOMRect, "top" | "bottom">) {
  const row = call.closest<HTMLElement>(".row")
  const { top, bottom } = call.getBoundingClientRect()
  if (row === null || bottom <= viewport.top || top >= viewport.bottom) return undefined
  const opened = [...row.querySelectorAll<HTMLElement>(".group-body > .open")].map(part => part.getBoundingClientRect()).find(part => part.bottom > viewport.top)
  if (opened !== undefined && opened.top < top) return undefined
  const callOffset = readerCallOffset(call, viewport.top)
  return {
    get isConnected() { return call.isConnected },
    getBoundingClientRect: () => ({ top: row.getBoundingClientRect().top + call.offsetTop + callOffset() }),
  }
}

/** Distinguishes history inserted before the resident rows from live output appended after them. */
function hasPrependedReaderRows(previousIds: readonly string[], currentIds: readonly string[]): boolean {
  const previousFirst = previousIds[0]
  return previousFirst !== undefined && currentIds.indexOf(previousFirst) > 0
}

interface ReaderViewport {
  readonly scrollTop: number
  top(): number
  rows(): Iterable<ReaderAnchorRect>
  scrollTo(top: number): void
}

interface OlderPageScrollOptions {
  readonly viewport: ReaderViewport
  readonly sessionId: () => string | undefined
  readonly blockIds: () => readonly string[]
  readonly loadOlder: () => Promise<boolean>
}

interface OlderPageScroll {
  /** Release the old landing when its window leaves the screen. */
  reset(): void
  /** Starts a page unless one is pending, and answers whether it loaded. */
  load(): Promise<boolean> | undefined
  /** Refreshes a pending page's reading position from `reader`, the row the
   *  scroll measured the reader on, or starts a page if the scroll requests
   *  one. It reads no rows itself. */
  onScroll(loadOlder: boolean, reader: () => Pick<ReaderAnchorRect, "id" | "top"> | undefined): void
  /** Returns whether this mutation consumed an older-page landing. */
  reconcile(): boolean
}

/** Owns one older-page request and keeps the reader's rendered row in place when it lands. */
export function createOlderPageScroll(options: OlderPageScrollOptions): OlderPageScroll {
  let pending: {
    readonly sessionId: string | undefined
    readonly blockIds: readonly string[]
    readonly rows: readonly ReaderAnchorRect[]
    readonly scrollTop: number
    /** The row that the reader is on, with its top at the `scrollTop` of that measurement. */
    anchor: Pick<ReaderAnchorRect, "id" | "top"> & { readonly scrollTop: number }
  } | undefined

  const load = () => {
    if (pending !== undefined) return
    const rows = [...options.viewport.rows()]
    const anchor = firstVisibleReaderAnchor(rows, options.viewport.top())
    // A whole window of hidden thoughts can have no anchor to protect.
    if (anchor === undefined) return options.loadOlder()
    const operation = {
      sessionId: options.sessionId(),
      blockIds: options.blockIds(),
      rows,
      scrollTop: options.viewport.scrollTop,
      anchor: { id: anchor.id, top: anchor.top, scrollTop: options.viewport.scrollTop },
    }
    pending = operation
    return options.loadOlder().then((loaded) => {
      if (pending === operation && !loaded) pending = undefined
      return loaded
    })
  }

  return {
    reset() { pending = undefined },
    load,
    onScroll(loadOlder, reader) {
      if (pending === undefined) {
        if (loadOlder) void load()
        return
      }
      const anchor = reader()
      if (anchor !== undefined) pending.anchor = { id: anchor.id, top: anchor.top, scrollTop: options.viewport.scrollTop }
    },
    reconcile() {
      const operation = pending
      if (operation === undefined) return false
      if (options.sessionId() !== operation.sessionId) {
        pending = undefined
        return false
      }
      if (!hasPrependedReaderRows(operation.blockIds, options.blockIds())) return false
      const rows = [...options.viewport.rows()]
      const currentIds = rows.map(row => row.id)
      const anchorId = survivingReaderAnchor(operation.rows.map(row => row.id), currentIds, operation.anchor.id)
      const currentAnchor = rows.find(row => row.id === anchorId)
      const previousAnchor = anchorId === operation.anchor.id ? operation.anchor
        : operation.rows.filter(row => row.id === anchorId).map(row => ({ top: row.top, scrollTop: operation.scrollTop }))[0]
      if (currentAnchor !== undefined && previousAnchor !== undefined) {
        // A momentum can have moved the rows since their last scroll event.
        const previousTop = previousAnchor.top + previousAnchor.scrollTop - options.viewport.scrollTop
        options.viewport.scrollTo(preserveReaderAnchor(options.viewport.scrollTop, currentAnchor.top, previousTop))
      }
      pending = undefined
      return true
    },
  }
}

/** How many screens of rows stay drawn beyond the viewport toward each edge
 *  while the transcript reads ahead. A folded page can add almost no height,
 *  so the lead is measured, not counted in blocks. */
const LEAD_SCREENS = 4

interface HistoryLeadOptions {
  readonly viewport: { readonly scrollTop: number; readonly scrollStart: number; readonly scrollHeight: number; readonly clientHeight: number }
  /** The two absolute edges as drawn. An absent edge has nothing to load. */
  readonly window: () => { readonly older: number | undefined; readonly newer: number | undefined; readonly following: boolean }
  /** Pages older history in, or answers nothing while a page is on its way. */
  readonly older: () => Promise<boolean> | undefined
  readonly newer: () => Promise<boolean>
}

interface HistoryLead {
  /** The edge that the reader moves to. */
  readonly toward: "older" | "newer"
  /** A clamped swipe can give the direction without a scroll event. */
  touch(event: TouchEvent): void
  /** The reader scrolled to `scrollTop`, which sets the direction they read in. */
  moved(scrollTop: number): void
  /** The transcript moved its own position to `scrollTop`, as a page's
   *  correction or the tail pin does. That is not the reader's motion. */
  rebased(scrollTop: number): void
  /** Loads a page toward the edge the reader moves to when it is less than
   *  the lead away from the viewport. The caller calls it after every scroll
   *  and layout change, so a window too short to scroll fills as well. */
  fill(): void
  /** Only a failed read at the current edge offers a retry. Reactive. */
  stalled(direction: "older" | "newer"): boolean
  retryNewer(): void
}

/** Keeps several screens of transcript drawn ahead of the reader, from
 *  history the transcript store already holds. It pages only toward the
 *  edge the reader moves to: a page at one edge trims the other at the
 *  resident bound, so paging both ways would trade pages back and forth.
 *  A reader who follows the live end reads toward older history, which the
 *  store adds without trimming the live end. A refused page is not asked for
 *  again until the window or the reader's mode moves. */
export function createHistoryLead(options: HistoryLeadOptions): HistoryLead {
  const [refusedOlder, setRefusedOlder] = createSignal<number>()
  const [refusedNewer, setRefusedNewer] = createSignal<number>()
  let newerPending = false
  let disposed = false
  onCleanup(() => { disposed = true })
  let direction: "older" | "newer" = "older"
  let baseline: number | undefined
  let finger: Touch | undefined
  const newer = (edge: number) => {
    if (newerPending) return
    newerPending = true
    void options.newer().then((loaded) => {
      if (disposed) return
      newerPending = false
      if (!loaded) setRefusedNewer(edge)
      // If the page painted before this read settled, no later mutation
      // will ask whether the screen still needs more.
      else if (untrack(options.window).newer !== edge) fill()
    })
  }
  const fill = () => {
    const { scrollTop, scrollStart, scrollHeight, clientHeight } = options.viewport
    if (clientHeight <= 0) return
    const window = untrack(options.window)
    const lead = LEAD_SCREENS * clientHeight
    const short = scrollHeight - scrollStart <= clientHeight + 1
    const forward = window.newer !== undefined && (direction === "newer" || (short && window.older === undefined))
    if (forward && window.newer !== undefined) {
      if (untrack(refusedNewer) !== window.newer && scrollHeight - scrollTop - clientHeight < lead) newer(window.newer)
    } else if (window.older !== undefined && (window.following || direction === "older" || short)
      && scrollTop - scrollStart < lead && untrack(refusedOlder) !== window.older) {
      void options.older()?.then((loaded) => { if (!disposed && !loaded) setRefusedOlder(window.older) })
    }
  }
  return {
    get toward() { return direction },
    touch(event) {
      const point = event.touches.length === 1 ? event.touches[0] : undefined
      if (!finger || !point) { finger = point; return }
      const dy = point.clientY - finger.clientY
      if (!swipeAbandoned(point.clientX - finger.clientX, dy)) return
      const { scrollTop, scrollStart, scrollHeight, clientHeight } = options.viewport
      if (dy > 0 ? scrollTop - scrollStart <= 1 : scrollHeight - scrollTop - clientHeight <= 1) {
        direction = dy > 0 ? "older" : "newer"
        fill()
      }
      finger = point
    },
    moved(scrollTop) {
      // A pixel of drift, such as a rounding of a fractional position, is not a direction.
      if (baseline !== undefined && Math.abs(scrollTop - baseline) > 1) direction = scrollTop < baseline ? "older" : "newer"
      baseline = scrollTop
    },
    rebased(scrollTop) { baseline = scrollTop },
    fill,
    stalled(which) {
      const edge = options.window()[which]
      return edge !== undefined && edge === (which === "older" ? refusedOlder() : refusedNewer())
    },
    retryNewer() {
      const edge = untrack(options.window).newer
      if (edge !== undefined) newer(edge)
    },
  }
}

interface RestoreWindow {
  readonly start: number | null
  readonly blocks: { readonly length: number }
}

interface ReadingRestoreOptions<Window extends RestoreWindow> {
  /** How many pages the restore reads before it reads around the saved
   *  index, which leaves the live end. */
  readonly pages: number
  /** The rendered window: its first absolute block index and its blocks.
   *  Undefined while no window has rendered. */
  readonly window: () => Window | undefined
  /** Scrolls the saved row back to its offset inside the same rendered
   *  window the attempt read. Answers `landed` when it did, `pending` while
   *  nothing can tell or show the place yet, `before` and `after` while the
   *  place lies on that side of the window, and `gone` when the transcript
   *  ends before it. With `canExtend` it answers `short` when folded rows
   *  leave too little height below the row for its offset. */
  readonly land: (window: Window, canExtend: boolean) => "landed" | "pending" | "before" | "after" | "gone" | "short"
  readonly loadOlder: () => Promise<boolean>
  readonly loadNewer: () => Promise<boolean>
  /** Replaces the window with one around the saved index. */
  readonly loadAround: () => Promise<"held" | "gone" | "unread">
  /** Asks for another attempt after a page request ends without a page. */
  readonly retry: () => void
  /** The transcript no longer holds the saved index. */
  readonly settleAtTail: () => void
}

interface ReadingRestore {
  /** No read answered for the place in this window. The next window asks
   *  again, and until then the reader can take the position over. */
  readonly unanswered: boolean
  /** Lands the saved place if it is rendered. Otherwise reads toward it, one
   *  request at a time: a page, or around the place when no page can reach it. */
  attempt(): void
  /** The window or the lane changed, so what was asked of the last one no
   *  longer counts. The next attempt asks again. */
  renew(): void
}

type RestorePhase =
  | { readonly kind: "ready" }
  /** One request is out. A read can paint after its request settles, so the
   *  request holds until the edge of the window that it moves has rendered
   *  elsewhere, or until it fails. */
  | { readonly kind: "asked"; readonly edge: "start" | "end"; readonly at: number }
  | { readonly kind: "unanswered" }

/** Owns reading the transcript until a saved reading place is rendered. Only
 *  a transcript that no longer holds the place gives it up. */
export function createReadingRestore<Window extends RestoreWindow>(options: ReadingRestoreOptions<Window>): ReadingRestore {
  let pagesLeft = options.pages
  let phase: RestorePhase = { kind: "ready" }
  return {
    get unanswered() { return phase.kind === "unanswered" },
    renew() { phase = { kind: "ready" } },
    attempt() {
      const window = options.window()
      if (!window) return
      const found = options.land(window, pagesLeft > 0)
      if (found === "landed" || found === "pending") return
      if (found === "gone") { options.settleAtTail(); return }
      const start = window.start ?? 0
      const edge = found === "before" ? "start" : "end"
      const at = edge === "start" ? start : start + window.blocks.length
      if (phase.kind === "unanswered" || (phase.kind === "asked" && phase.edge === edge && phase.at === at)) return
      const asked: RestorePhase = { kind: "asked", edge, at }
      phase = asked
      if (found !== "after" && pagesLeft > 0) {
        pagesLeft -= 1
        void (found === "before" ? options.loadOlder() : options.loadNewer()).then((loaded) => {
          if (loaded || phase !== asked) return
          // No other page follows one that failed.
          pagesLeft = 0
          phase = { kind: "ready" }
          options.retry()
        })
        return
      }
      void options.loadAround().then((answer) => {
        if (phase !== asked) return
        if (answer === "gone") options.settleAtTail()
        else if (answer === "held") pagesLeft = options.pages
        else phase = { kind: "unanswered" }
      })
    },
  }
}

/** A saved reading place that waits to land, and the pager that reads back to it. */
export interface PendingRestore {
  readonly place: ReadingState
  readonly pager: ReadingRestore
  /** Withdraws a read that still waits, once something else owns the position. */
  cancel(): void
}

/** The one owner of the transcript's scroll position: the tail pin, the
 *  reader, or a saved place that waits for its row. A restore never follows
 *  the tail, because they are different variants of one value. */
export type ReaderMode =
  | { readonly kind: "following" }
  | { readonly kind: "reading" }
  | { readonly kind: "restoring"; readonly restore: PendingRestore }

export type ReaderEvent =
  /** `distance` is how far down the viewport moved, less what the transcript
   *  moved it. `byReader` says that the reader's input came before it, and
   *  that no end of shrinking content moved it. `takenOver` says that the
   *  reader scrolled away from a restore that no read answered. */
  | { readonly kind: "scrolled"; readonly expansionPending: boolean; readonly nearTail: boolean; readonly distance: number; readonly byReader: boolean; readonly takenOver: boolean }
  | { readonly kind: "expansionSettled"; readonly following: boolean }
  | { readonly kind: "restoreStarted"; readonly restore: PendingRestore }
  | { readonly kind: "restoreLanded" }
  | { readonly kind: "restoreSettledAtTail" }
  | { readonly kind: "blockLanded" }
  | { readonly kind: "jumpedToLatest" }
  | { readonly kind: "sessionOpened" }

const FOLLOWING: ReaderMode = { kind: "following" }
const READING: ReaderMode = { kind: "reading" }

/** The reader mode after one event. While a restore owns the position, a
 *  scroll changes nothing unless the reader takes over from it: only that, the
 *  restore's landing, its settling at the tail, a block landing, Return to
 *  latest, or another session ends it. A follower's own first move up leaves
 *  the tail: while output arrives, each new row starts the way out again, so a
 *  distance to cover first would hold a slow drag at the tail. Near the tail, a
 *  reader away from it follows again only by scrolling down. */
export function nextReaderMode(mode: ReaderMode, event: ReaderEvent): ReaderMode {
  switch (event.kind) {
    case "scrolled":
      if (mode.kind === "restoring" && !event.takenOver) return mode
      if (event.expansionPending) return READING
      if (mode.kind === "following") {
        const left = event.byReader ? event.distance < 0 : event.distance < -2 && !event.nearTail
        return left ? READING : mode
      }
      return event.nearTail && event.distance > 0 ? FOLLOWING : READING
    case "expansionSettled": return event.following ? FOLLOWING : READING
    case "restoreStarted": return { kind: "restoring", restore: event.restore }
    case "restoreLanded":
    case "blockLanded": return READING
    case "restoreSettledAtTail":
    case "jumpedToLatest":
    case "sessionOpened": return FOLLOWING
  }
}

/** Returns the scroll offset that keeps one row at its pre-mutation viewport position. */
export function preserveReaderAnchor(scrollTop: number, currentTop: number, anchorTop: number): number {
  return scrollTop + currentTop - anchorTop
}

interface ReaderAnchor {
  /** The content is too short for the reader's offset now, so the browser
   *  holds the viewport at the end of the content. The reader did not move. */
  readonly clamped: boolean
  reconcile(): void
  /** Accepts a position already restored by another scroll owner. */
  rebase(): void
}

/** Captures a row's scroll-content position and reconciles only layout movement.
 * Each correction is consumed once. A detached row no longer owns a reading position.
 * Content that shrinks under the viewport makes the browser clamp the scroll
 * offset to its new maximum before the correction runs, so a clamped offset
 * is corrected from the reader's last known offset instead, and the reader
 * returns there as the content grows back.
 * `readerTop` is the offset the reader is at, which a restore can ask for
 * before the content is tall enough. A viewport measured from its end is
 * clamped the same way at `scrollStart`, when rows below the reader leave.
 * The row hears the box of the viewport that its place is read against. */
export function captureReaderAnchor<Box extends Pick<DOMRect, "top">>(
  viewport: {
    readonly scrollTop: number
    readonly scrollStart: number
    readonly scrollHeight: number
    readonly clientHeight: number
    getBoundingClientRect(): Box
    scrollTo(options: ScrollToOptions): void
  },
  row: { readonly isConnected: boolean; getBoundingClientRect(viewport: Box): Pick<DOMRect, "top"> },
  readerTop = viewport.scrollTop,
): ReaderAnchor {
  const contentTop = () => {
    const box = viewport.getBoundingClientRect()
    return row.getBoundingClientRect(box).top - box.top + viewport.scrollTop
  }
  let previousTop = contentTop()
  const end = () => Math.max(viewport.scrollStart, viewport.scrollHeight - viewport.clientHeight)
  // The bounce past an end of the content on iOS is no place of the reader,
  // so its return is no clamp.
  const settledTop = () => Math.max(viewport.scrollStart, Math.min(viewport.scrollTop, end()))
  // The browser rounds an offset, so only a whole pixel less is a clamp.
  const short = (reader: number) => viewport.scrollTop < reader - 1
  let clampedAt = short(readerTop) ? viewport.scrollTop : undefined
  let previousScrollTop = clampedAt === undefined ? settledTop() : readerTop
  // Below the maximum the offset was not clamped and still carries the
  // reader's own scrolling since capture, which a correction must keep. A
  // reader who scrolls up ends below the maximum, so an offset that is less
  // than the reader's and at the maximum was clamped, and it stays so until
  // it moves. The reader who moves away from there has a new offset.
  const readerScrollTop = () => {
    const current = viewport.scrollTop
    if (short(previousScrollTop) ? current >= end() - 1 : current > previousScrollTop + 1 && current <= viewport.scrollStart + 1) clampedAt = current
    if (current === clampedAt) return previousScrollTop
    clampedAt = undefined
    previousScrollTop = settledTop()
    return current
  }
  return {
    get clamped() { return readerScrollTop() !== viewport.scrollTop },
    reconcile() {
      if (!row.isConnected) return
      const top = contentTop()
      const delta = top - previousTop
      previousTop = top
      const reader = readerScrollTop()
      if (delta === 0 && reader === viewport.scrollTop) return
      previousScrollTop = reader + delta
      viewport.scrollTo({ top: previousScrollTop, behavior: "instant" })
    },
    rebase() {
      previousTop = contentTop()
      previousScrollTop = settledTop()
      clampedAt = undefined
    },
  }
}

/** Keeps an identity anchor, falling forward and then backward through its prior order. */
export function survivingReaderAnchor(previousIds: readonly string[], currentIds: readonly string[], anchorId: string): string | undefined {
  if (currentIds.includes(anchorId)) return anchorId
  const oldIndex = previousIds.indexOf(anchorId)
  return previousIds.slice(oldIndex + 1).find(id => currentIds.includes(id))
    ?? previousIds.slice(0, oldIndex).toReversed().find(id => currentIds.includes(id))
}

/** Decides whether one transcript mutation belongs to a reader-started expansion. */
export function settleReaderExpansionMutation(
  state: ReaderExpansionState,
  disclosure: ReaderDisclosureIntent | undefined,
  stillPending: boolean,
  nearTail: boolean,
): ReaderExpansionMutation {
  if (disclosure?.action === "close") {
    return { pending: stillPending, following: nearTail, consumed: true }
  }
  if (disclosure?.action === "open") {
    return {
      pending: stillPending,
      following: disclosure.pending ? false : nearTail,
      consumed: true,
    }
  }
  if (state.pending) {
    return { pending: stillPending, following: false, consumed: true }
  }
  return { ...state, consumed: false }
}

interface BlockLandingOptions {
  /** The rows the transcript renders now. */
  readonly rows: () => readonly TranscriptViewRow[]
  /** Reveals a collapsed row only while this landing is pending. */
  readonly reveal?: (row: TranscriptViewRow, blockId: string) => void
  /** Brings the named block, inside the rendered row with this key, to the
   *  middle of the view. A block taller than the view shows from its top. It
   *  answers false while the block is not rendered. */
  readonly center: (rowId: string, blockId: string) => boolean
}

export interface BlockLanding {
  /** Asks the view to land on the row that holds a block, as a search hit or
   *  a background row names it. An undefined block cancels a landing that
   *  still waits. */
  land(blockId: string | undefined): void
  /** Lands the waiting request once a transcript mutation has rendered its
   *  row. Answers true when this call moved the view. */
  reconcile(): boolean
}

/** Owns one landing request. The block a landing names usually arrives with
 *  a window the client paints after the request resolves, so the landing
 *  waits for the render that brings its row into the document, then lands
 *  once and leaves the reader there. */
export function createBlockLanding(options: BlockLandingOptions): BlockLanding {
  let pending: string | undefined
  const attempt = (): boolean => {
    if (pending === undefined) return false
    const blockId = pending
    const holder = () => {
      const rows = options.rows()
      const id = rowHolding(rows, blockId)
      return rows.find(candidate => rowIdentity(candidate) === id)
    }
    let row = holder()
    if (row?.kind === "turnFold") {
      options.reveal?.(row, blockId)
      row = holder()
    }
    if (row === undefined || row.kind === "turnFold") return false
    options.reveal?.(row, blockId)
    if (!options.center(rowIdentity(row), blockId)) return false
    pending = undefined
    return true
  }
  return {
    land(blockId) {
      pending = blockId
      attempt()
    },
    reconcile: attempt,
  }
}
