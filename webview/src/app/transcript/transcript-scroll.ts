import { createSignal, onCleanup, untrack } from "solid-js"

import type { ReadingState } from "../../client/input/reading-state.js"
import type { SessionMemory } from "../../client/session/residents/session-residents.js"
import { rowBlockIdentities, rowHolding, rowIdentity, type TranscriptViewRow } from "../../client/session/residents/tool-runs.js"
import { swipeAbandoned } from "../screens/screen-swipe.js"

export interface ReaderExpansionState {
  readonly pending: boolean
  readonly following: boolean
}

/** Keeps the live tail clear when the viewport or transcript content resizes,
 * and otherwise calls `holdReader` to keep the reader's row in place. A resize
 * can reflow the rows above the reader with no DOM mutation, such as a pane
 * width change or a rotation, and the browser's own anchoring is off. The
 * caller owns following intent and the reader's anchor. Disposing stops all
 * layout observation. */
export function followTranscriptLayout(viewport: HTMLElement, content: HTMLElement, following: () => boolean, holdReader: () => void, afterLayout?: () => void): () => void {
  const observer = new ResizeObserver(() => {
    if (following()) viewport.scrollTo({ top: viewport.scrollHeight, behavior: "instant" })
    else holdReader()
    afterLayout?.()
  })
  observer.observe(viewport)
  observer.observe(content)
  return () => observer.disconnect()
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
 *  declared, because the element grows with its content. Disposing stops the
 *  observation and removes the length. */
export function publishPaneHeight(element: HTMLElement, property: string): () => void {
  // SAFETY: Composer and FindBar mount inside PersistentPane before their onMount callbacks run.
  const pane = element.closest<HTMLElement>(".pane-resident")!
  const measure = (): void => pane.style.setProperty(property, `${element.offsetHeight}px`)
  const observer = new ResizeObserver(measure)
  // The border box, because the height read is offsetHeight: a padding change
  // alone, such as the home-indicator inset returning as the keyboard closes,
  // leaves the content box as it was.
  observer.observe(element, { box: "border-box" })
  measure()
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
 * of a reading position. Only visible rows go to the recovery owner. */
export function transcriptReader(rendered: Iterable<ReaderAnchorRect>, rows: readonly TranscriptViewRow[], viewport: Pick<DOMRect, "top" | "bottom">, following: boolean, readAhead: boolean): NonNullable<SessionMemory["reader"]> {
  const margin = readAhead ? (viewport.bottom - viewport.top) * (following ? LEAD_SCREENS : 1) : 0
  const visible = new Set<string>()
  let first: string | undefined
  let last: string | undefined
  for (const row of rendered) {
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
export function firstVisibleReaderAnchor<Row extends ReaderAnchorRect>(rows: Iterable<Row>, viewportTop: number, restorableRows?: readonly TranscriptViewRow[]): Row | undefined {
  for (const row of rows) {
    if (row.bottom <= viewportTop) continue
    // An open heading owns no blocks. A saved position needs both the
    // coordinate and the measured offset of the real row below it.
    const candidate = restorableRows?.find(item => rowIdentity(item) === row.id)
    if (candidate?.kind !== "turnFold" || !candidate.open) return row
  }
  return undefined
}

/** The part of an open tool group that the reader is on, its heading or one of
 *  its rows, because a row that joins the group above it moves it. The group is
 *  the part's offset parent. Nothing for a row that is no group. */
export function readerGroupPart(row: HTMLElement, viewportTop: number): HTMLElement | undefined {
  return [...row.querySelectorAll<HTMLElement>(".tool-group > .tool-head, .tool-group > .group-body > *")].find(part => part.getBoundingClientRect().bottom > viewportTop)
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
    anchor: Pick<ReaderAnchorRect, "id" | "top">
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
      anchor: { id: anchor.id, top: anchor.top },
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
      if (anchor !== undefined) pending.anchor = { id: anchor.id, top: anchor.top }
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
      const previousAnchor = operation.rows.find(row => row.id === anchorId)
      const previousTop = anchorId === operation.anchor.id
        ? operation.anchor.top
        : previousAnchor === undefined ? undefined : previousAnchor.top + operation.scrollTop - options.viewport.scrollTop
      if (currentAnchor !== undefined && previousTop !== undefined) {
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
  readonly viewport: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number }
  /** The two absolute edges as drawn. An absent edge has nothing to load. */
  readonly window: () => { readonly older: number | undefined; readonly newer: number | undefined; readonly following: boolean }
  /** Pages older history in, or answers nothing while a page is on its way. */
  readonly older: () => Promise<boolean> | undefined
  readonly newer: () => Promise<boolean>
}

interface HistoryLead {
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
    const { scrollTop, scrollHeight, clientHeight } = options.viewport
    if (clientHeight <= 0) return
    const window = untrack(options.window)
    const lead = LEAD_SCREENS * clientHeight
    const short = scrollHeight <= clientHeight + 1
    const forward = window.newer !== undefined && (direction === "newer" || (short && window.older === undefined))
    if (forward && window.newer !== undefined) {
      if (untrack(refusedNewer) !== window.newer && scrollHeight - scrollTop - clientHeight < lead) newer(window.newer)
    } else if (window.older !== undefined && (window.following || direction === "older" || short)
      && scrollTop < lead && untrack(refusedOlder) !== window.older) {
      void options.older()?.then((loaded) => { if (!disposed && !loaded) setRefusedOlder(window.older) })
    }
  }
  return {
    touch(event) {
      const point = event.touches.length === 1 ? event.touches[0] : undefined
      if (!finger || !point) { finger = point; return }
      const dy = point.clientY - finger.clientY
      if (!swipeAbandoned(point.clientX - finger.clientX, dy)) return
      const { scrollTop, scrollHeight, clientHeight } = options.viewport
      if (dy > 0 ? scrollTop <= 1 : scrollHeight - scrollTop - clientHeight <= 1) {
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
  readonly hasBefore: boolean
}

interface ReadingRestoreOptions<Window extends RestoreWindow> {
  /** How many older pages the restore reads back before it settles for the tail. */
  readonly pages: number
  /** The rendered window: its first absolute block index and whether older
   *  history exists. Undefined while no window has rendered. */
  readonly window: () => Window | undefined
  /** Scrolls the saved row back to its offset inside the same rendered
   *  window the attempt read. Answers `landed` when it did, `pending` while
   *  the saved index lies inside the window but its row is not in the
   *  document yet, and `before` while it lies before the window. When
   *  folded rows leave too little height below the target, request the
   *  next page by the last rendered index, until the position fits. */
  readonly land: (window: Window, canExtend: boolean) => "landed" | "pending" | "before" | { readonly end: number; readonly load: () => Promise<boolean> }
  readonly loadOlder: () => Promise<boolean>
  /** Asks for another attempt after a page request ends without a page. */
  readonly retry: () => void
  /** The saved place cannot become resident. Called once. */
  readonly settleAtTail: () => void
}

interface ReadingRestore {
  /** Lands the saved place if it is rendered, or reads one more older page
   *  back once the previous page has rendered. */
  attempt(): void
  /** A hidden or recovering chat loses the read, not the saved place. */
  pause(): void
}

/** Owns reading older pages back until a saved reading place is rendered.
 *  Each attempt reads the rendered window, never a request's settlement. */
export function createReadingRestore<Window extends RestoreWindow>(options: ReadingRestoreOptions<Window>): ReadingRestore {
  let pagesLeft = options.pages
  // A committed page can paint after its request settles. Only a change
  // at the requested edge means the page has reached the screen.
  let requestedFrom: { readonly start: number | null } | { readonly end: number } | undefined
  return {
    pause() {
      if (requestedFrom) pagesLeft += 1
      requestedFrom = undefined
    },
    attempt() {
      const window = options.window()
      if (!window) return
      const result = options.land(window, pagesLeft > 0)
      if (result === "landed" || result === "pending") return
      const request = result === "before" ? { start: window.start, load: options.loadOlder } : result
      if ("start" in request) {
        if (requestedFrom && "start" in requestedFrom && request.start === requestedFrom.start) return
        if (!window.hasBefore || pagesLeft === 0) { options.settleAtTail(); return }
      } else if (requestedFrom && "end" in requestedFrom && request.end === requestedFrom.end) return
      pagesLeft -= 1
      requestedFrom = request
      void request.load().then((loaded) => {
        if (loaded || requestedFrom !== request) return
        if ("end" in request) pagesLeft = 0
        requestedFrom = undefined
        options.retry()
      })
    },
  }
}

/** A saved reading place that waits to land, and the pager that reads older
 *  pages back to it. `seenMessages` is how many messages the reader had seen
 *  there, which a reload does not know. */
export interface PendingRestore {
  readonly place: ReadingState
  readonly seenMessages?: number
  readonly pager: ReadingRestore
}

/** The one owner of the transcript's scroll position: the tail pin, the
 *  reader, or a saved place that waits for its row. A restore never follows
 *  the tail, because they are different variants of one value. */
export type ReaderMode =
  | { readonly kind: "following" }
  | { readonly kind: "reading" }
  | { readonly kind: "restoring"; readonly restore: PendingRestore }

export type ReaderEvent =
  | { readonly kind: "scrolled"; readonly expansionPending: boolean; readonly nearTail: boolean; readonly upward: boolean }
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
 *  scroll event, whether the reader's or a clamp's, changes nothing: only the
 *  restore's landing, its settling at the tail, a block landing, Return to
 *  latest, or another session ends it. */
export function nextReaderMode(mode: ReaderMode, event: ReaderEvent): ReaderMode {
  switch (event.kind) {
    case "scrolled":
      if (mode.kind === "restoring") return mode
      if (event.expansionPending) return READING
      if (event.nearTail) return FOLLOWING
      return event.upward ? READING : mode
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
  readonly place: ReadingState["top"]
  reconcile(): void
  /** Accepts a position already restored by another scroll owner. */
  rebase(): void
}

/** Captures a row's scroll-content position and reconciles only layout movement.
 * Each correction is consumed once. A detached row no longer owns a reading position.
 * Content that shrinks under the viewport makes the browser clamp the scroll
 * offset to its new maximum before the correction runs, so a clamped offset
 * is corrected from the reader's last known offset instead.
 * `saved` is the transcript row that a saved reading place names, which holds
 * `row` when the reader is inside an open group. */
export function captureReaderAnchor(
  viewport: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    getBoundingClientRect(): Pick<DOMRect, "top">
    scrollTo(options: ScrollToOptions): void
  },
  row: { readonly isConnected: boolean; getBoundingClientRect(): Pick<DOMRect, "top"> },
  saved?: { readonly index: number; readonly row: { getBoundingClientRect(): Pick<DOMRect, "top"> } },
): ReaderAnchor {
  const contentTop = (element: { getBoundingClientRect(): Pick<DOMRect, "top"> } = row) => element.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop
  let previousTop = contentTop()
  let savedTop = saved && contentTop(saved.row)
  let previousScrollTop = viewport.scrollTop
  // Below the maximum the offset was not clamped and still carries the
  // reader's own scrolling since capture, which a correction must keep. At
  // the maximum the browser can have clamped it. The reader's offset can also
  // have moved past the captured one, and then been clamped before the next
  // scroll event captured again, so the larger of the two is the reader's.
  const readerScrollTop = () => {
    const current = viewport.scrollTop
    return current >= viewport.scrollHeight - viewport.clientHeight ? Math.max(current, previousScrollTop) : current
  }
  return {
    // A browser can change the page's input and layout metrics on unload.
    // Save the position that held through the last visible layout instead.
    get place() { return saved === undefined || savedTop === undefined ? undefined : { index: saved.index, offset: savedTop - previousScrollTop } },
    reconcile() {
      if (!row.isConnected) return
      const top = contentTop()
      const delta = top - previousTop
      previousTop = top
      savedTop = saved && contentTop(saved.row)
      if (delta === 0) return
      previousScrollTop = readerScrollTop() + delta
      viewport.scrollTo({ top: previousScrollTop, behavior: "instant" })
    },
    rebase() {
      previousTop = contentTop()
      savedTop = saved && contentTop(saved.row)
      previousScrollTop = viewport.scrollTop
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
