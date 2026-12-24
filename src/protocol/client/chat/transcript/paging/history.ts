import type { RuntimePosition } from "../../../../runtime/runtime-ui-protocol-types.js"
import type { OutputDelta } from "../../../../transcript/output-protocol-types.js"
import type { HydratedOutputRange, OutputRangeAnchor } from "../../../../transcript/transcript-protocol-types.js"
import { blockIdentity } from "../../../../transcript/block-identity.js"
import { createReadRetry } from "../../../runtime/background-reads.js"
import { lostWithLane } from "../../../runtime/connection-failures.js"
import type { ReadWindow, TranscriptPage } from "../transcript-store-paging.js"
import type { TranscriptView } from "../transcript-view.js"
import { TranscriptPages } from "./pages.js"

type PageRead = HydratedOutputRange & Pick<TranscriptPage, "tailPosition">
type Direction = "older" | "newer"
type Edge = { readonly direction: Direction; readonly index: number; readonly blockId: string }
export type PageLoadResult = "loaded" | "skipped" | "failed"
type PageAttempt = PageLoadResult | "deferred" | "stale"

const FIRST_STALE_RETRY_MS = 16
const MAX_STALE_RETRY_MS = 250

interface PendingRead {
  readonly edge: Edge
  readonly signal: AbortSignal
  readonly promise: Promise<PageRead | undefined>
  readonly expedite: () => void
  readonly dispose: () => void
  touched: number
}

interface ResumableDemand {
  readonly result: PromiseWithResolvers<PageLoadResult>
  state: "queued" | "waiting" | { readonly timer: ReturnType<typeof setTimeout> }
  started: boolean
  retryDelayMs: number
}

/** History belongs to one watched session. Hiding the chat withdraws its
 * reads. Navigation changes where a page can land, but a pending read can
 * still fill a gap if the new window proves the same output position. */
export function createTranscriptHistory(options: {
  readonly pageBlocks: number
  readonly window: () => TranscriptView
  readonly availability: () => "ready" | "gap" | "unavailable"
  readonly enqueue: (operation: () => Promise<void>) => Promise<void>
  readonly adopt: (direction: Direction, page: TranscriptPage, held: boolean, readingAhead: boolean) => boolean | undefined
  readonly failed: (direction: Direction, cause: unknown) => void
  readonly query: (anchor: OutputRangeAnchor, readingAhead: boolean, signal: AbortSignal) => Promise<PageRead>
  readonly connection: { readonly query: object }
}) {
  let pages: TranscriptPages | undefined
  let collecting = false
  let reads: AbortController | undefined
  let position: RuntimePosition | null = null
  const pending = new Map<string, PendingRead>()
  const demands = new Map<Direction, Promise<boolean>>()
  const resumable = new Map<Direction, ResumableDemand>()
  let walking: PendingRead | undefined
  const stopped = new Map<Direction, string>()
  let prefer: Direction = "older"

  function cancelReads(): void {
    reads?.abort()
    reads = undefined
    for (const read of pending.values()) read.dispose()
    pending.clear()
    demands.clear()
    stopped.clear()
    walking = undefined
    prefer = "older"
  }

  function finishDemand(direction: Direction, demand: ResumableDemand, result: PageLoadResult): void {
    if (resumable.get(direction) !== demand) return
    resumable.delete(direction)
    if (typeof demand.state === "object") clearTimeout(demand.state.timer)
    demand.result.resolve(result)
  }

  function cancelPageLoads(scope: "all" | "started" = "all"): void {
    if (!resumable.size) return
    // A page queued behind a new window has not chosen its starting row yet.
    for (const [direction, demand] of resumable) {
      if (scope === "all" || demand.started) finishDemand(direction, demand, "skipped")
    }
    if (scope === "all") cancelReads()
  }

  function reset(reason: "replace" | "repair" | "gap" = "replace"): void {
    // A gap leaves held pages intact. A repair also invalidates those pages,
    // but its seed can retain the view that asked for them.
    if (reason === "replace" && resumable.size) cancelPageLoads()
    else cancelReads()
    if (reason === "gap") return
    pages = undefined
    position = null
  }

  const stale = (read: PendingRead, page: PageRead) => {
    if (page.kind !== "ok") return false
    const { startBlockIndex, endBlockIndex } = page.window
    return startBlockIndex !== null && endBlockIndex !== null
      && (read.edge.direction === "older" ? startBlockIndex <= read.touched : endBlockIndex >= read.touched)
  }

  function request(edge: Edge): PendingRead {
    const { direction, index, blockId } = edge
    const key = `${direction}:${blockId}`
    const current = pending.get(key)
    if (current) return current
    reads ??= new AbortController()
    const { signal } = reads
    const active = collecting
    const anchor: OutputRangeAnchor = { kind: direction === "older" ? "beforeBlock" : "afterBlock", blockId }
    let retry: ReturnType<typeof createReadRetry> | undefined
    const query = async () => signal.aborted ? undefined : options.query(anchor, active, signal)
    const fetchPage = async () => {
      while (!signal.aborted) {
        try {
          const page = await (retry ? retry.read(query) : query())
          retry?.succeeded()
          return page
        } catch (cause) {
          if (signal.aborted) return
          if (!active) { options.failed(direction, cause); return }
          if (lostWithLane(cause)) return
          // The same pending promise owns the next attempt. A scroll joining
          // it can end the backoff, without duplicating a query on the wire.
          retry ??= createReadRetry(options.connection, "transcript history", () => {})
          retry.failed(cause)
        }
      }
    }
    const read: PendingRead = {
      edge,
      signal,
      expedite: () => retry?.expedite(),
      dispose: () => retry?.dispose(),
      touched: direction === "older" ? -1 : Infinity,
      promise: fetchPage().then(page => {
        if (signal.aborted) return undefined
        if (!active || !page || page.kind !== "ok" || stale(read, page)) return page
        if (!pages?.accept(direction, index, blockId, page)) return undefined
        stopped.delete(direction)
        return page
      }).finally(() => {
        if (pending.get(key) === read) pending.delete(key)
        read.dispose()
      }),
    }
    pending.set(key, read)
    return read
  }

  /** A refused seam stays available to a gesture. Live tokens do not
   * continually restart a read the runtime could not serve. */
  function pump(): void {
    if ((!collecting && resumable.size === 0) || options.availability() !== "ready") return
    for (const [direction, demand] of resumable) {
      if (demand.state === "waiting") queueDemand(direction, demand)
    }
    if (!collecting || walking) return
    const view = options.window()
    // The surface can mount in the first window notification, just before
    // the store publishes readiness. A closed cursor gap resumes here too.
    if (!pages) {
      pages = new TranscriptPages()
      pages.remember(view)
    }
    const missing = (direction: Direction) => {
      const edge = pages?.edge(view, direction)
      return edge && stopped.get(direction) !== edge.blockId ? edge : undefined
    }
    const edge = missing(prefer) ?? missing(prefer === "older" ? "newer" : "older")
    if (!edge) return
    const read = request(edge)
    walking = read
    prefer = edge.direction === "older" ? "newer" : "older"
    void read.promise.then(page => {
      if (walking !== read) return
      walking = undefined
      if (page?.kind !== "ok") stopped.set(edge.direction, edge.blockId)
      pump()
    })
  }

  function edgeOf(direction: Direction): Edge | undefined {
    const view = options.window()
    const older = direction === "older"
    const start = view.startBlockIndex
    if (start === null || (older ? !view.hasBefore : view.atTail)) return undefined
    const offset = older ? 0 : view.blocks.length - 1
    const block = view.blocks[offset]
    return block && { direction, index: start + offset, blockId: blockIdentity(block) }
  }

  /** Read at the current seam. A completed read still has to meet the window
   * that received live edits while the request was out. */
  async function readPage(direction: Direction, current: () => boolean, attempts = 2): Promise<PageAttempt> {
    if (!edgeOf(direction)) return "skipped"
    const initial = options.availability()
    if (initial !== "ready") return initial === "gap" ? "deferred" : "skipped"
    const active = collecting
    const held = pages?.page(direction, options.window(), options.pageBlocks)
    if (held) return options.adopt(direction, held, true, active) === true ? "loaded" : "skipped"
    for (let attempt = 0; attempt < attempts; attempt++) {
      const edge = edgeOf(direction)
      if (!edge) return "skipped"
      const read = request(edge)
      read.expedite()
      const page = await read.promise
      if (!current()) return "skipped"
      // The predecessor can arrive before the cancelled query settles. The
      // signal still says this answer cannot fill the seam after that gap
      // or while an authoritative repair has put the live anchor aside.
      if (read.signal.aborted) return "deferred"
      const availability = options.availability()
      if (availability === "gap") return "deferred"
      if (availability === "unavailable") return "skipped"
      if (page?.kind !== "ok") return "failed"
      if (stale(read, page)) continue
      if (!active) return options.adopt(direction, page, false, false) === true ? "loaded" : "failed"
      if (edgeOf(direction)?.blockId !== edge.blockId) return "skipped"
      const prepared = pages?.page(direction, options.window(), options.pageBlocks)
      if (prepared) return options.adopt(direction, prepared, true, true) === true ? "loaded" : "skipped"
    }
    return "stale"
  }

  function retryStalePage(direction: Direction, demand: ResumableDemand): void {
    // Keep the first retry fast. Once that also goes stale, use one
    // attempt at a time and back off while output continues to change.
    demand.retryDelayMs = demand.retryDelayMs === 0 ? FIRST_STALE_RETRY_MS : Math.min(MAX_STALE_RETRY_MS, demand.retryDelayMs * 2)
    const timer = setTimeout(() => queueDemand(direction, demand), demand.retryDelayMs)
    demand.state = { timer }
  }

  /** The queue is held only for a page attempt, never for readiness or pacing. */
  function queueDemand(direction: Direction, demand: ResumableDemand): void {
    demand.state = "queued"
    const current = () => resumable.get(direction) === demand
    let result: PageAttempt = "failed"
    void options.enqueue(async () => {
      if (!current()) return
      demand.started = true
      result = await readPage(direction, current, demand.retryDelayMs === 0 ? 2 : 1)
    }).then(() => {
      if (!current()) return
      if (result === "deferred") {
        demand.state = "waiting"
        pump()
      } else if (result === "stale") retryStalePage(direction, demand)
      else finishDemand(direction, demand, result)
    })
  }

  return {
    /** Repeated calls at one position share the operation, including its splice. */
    load(direction: Direction): Promise<boolean> {
      const existing = demands.get(direction)
      if (existing) return existing
      let loaded = false
      const run = async () => { loaded = await readPage(direction, () => demands.get(direction) === work) === "loaded" }
      // The non-phone pager serializes the full read, including jumps queued
      // behind it. Only the phone can read through a separate page buffer.
      const work: Promise<boolean> = (collecting ? run() : options.enqueue(run)).then(() => loaded).finally(() => {
        if (demands.get(direction) === work) demands.delete(direction)
      })
      demands.set(direction, work)
      return work
    },
    loadPage(direction: Direction): Promise<PageLoadResult> {
      const current = resumable.get(direction)
      if (current) return current.result.promise
      const demand: ResumableDemand = { result: Promise.withResolvers(), state: "queued", started: false, retryDelayMs: 0 }
      resumable.set(direction, demand)
      queueDemand(direction, demand)
      return demand.result.promise
    },
    cancelPageLoads,
    readAhead(on: boolean): void {
      if (on === collecting) return
      collecting = on
      if (!on) { cancelReads(); return }
      pump()
    },
    /** Keep the old view only across an uninterrupted watch. A new snapshot
     * can cover a missed edit anywhere, not just in the returned range. */
    snapshot(read: ReadWindow, next: TranscriptView): void {
      const moved = read.snapshotPosition !== position
      position = read.snapshotPosition
      if (moved) pages = undefined
      // Serialized pages queued behind this snapshot have not chosen an
      // edge yet. Only concurrent phone reads can belong to the old window.
      if (!collecting) return
      if (moved) cancelReads()
      else {
        pages?.remember(options.window())
        demands.clear()
        stopped.clear()
      }
      pages ??= new TranscriptPages()
      pages.remember(next)
    },
    trim(next: TranscriptView, head: number, kept: number): void {
      if (pages && (head > 0 || kept < next.blocks.length)) pages.remember(next, head, head + kept)
    },
    /** Record the closest affected slot on each outstanding read. A page
     * beyond a live append can still be used without another round trip. */
    apply(delta: OutputDelta, next: RuntimePosition): void {
      position = next
      if (!pages && !pending.size) return
      for (const read of pending.values()) {
        const { direction, index: anchor } = read.edge
        // Attaching an idle runner can replace just the last few blocks.
        // A restore before that cut still needs the page already in flight.
        if (delta.truncateTo !== undefined) {
          if (direction === "newer") read.touched = Math.min(read.touched, delta.truncateTo)
          else if (delta.truncateTo <= anchor) read.touched = anchor
        }
        for (const { index, kind } of delta.blocks) {
          if (direction === "older") {
            // A new row before the anchor moves the anchor, so the page can count from either side of it.
            if (index <= anchor) read.touched = kind === "insert" ? anchor : Math.max(read.touched, index)
          } else if (index >= anchor || kind === "insert") read.touched = Math.min(read.touched, index)
        }
      }
      pages?.apply(delta, options.window(), next)
    },
    reset,
    pump,
  }
}
