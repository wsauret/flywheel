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
interface PendingRead {
  readonly edge: Edge
  readonly promise: Promise<PageRead | undefined>
  readonly expedite: () => void
  readonly dispose: () => void
  touched: number
}

/** History belongs to one watched session. Hiding the chat withdraws its
 * reads. Navigation changes where a page can land, but a pending read can
 * still fill a gap if the new window proves the same output position. */
export function createTranscriptHistory(options: {
  readonly pageBlocks: number
  readonly window: () => TranscriptView
  readonly ready: () => boolean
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
  let walking: PendingRead | undefined
  const stopped = new Map<Direction, string>()
  let prefer: Direction = "older"

  function cancel(): void {
    reads?.abort()
    reads = undefined
    for (const read of pending.values()) read.dispose()
    pending.clear()
    demands.clear()
    stopped.clear()
    walking = undefined
    prefer = "older"
  }

  function reset(): void {
    cancel()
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
    if (!collecting || walking || !options.ready()) return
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

  /** Phone reads never own the queue that a jump or recovery needs. A
   * completed page is consumed synchronously from the current buffer. */
  async function load(direction: Direction, current: () => boolean): Promise<boolean> {
    const edge = edgeOf(direction)
    if (!edge || !options.ready()) return false
    const active = collecting
    const held = pages?.page(direction, options.window(), options.pageBlocks)
    if (held) return options.adopt(direction, held, true, active) === true
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = request(edge)
      read.expedite()
      const page = await read.promise
      if (!current() || !options.ready() || page?.kind !== "ok") return false
      if (stale(read, page)) continue
      if (!active) return options.adopt(direction, page, false, false) === true
      if (edgeOf(direction)?.blockId !== edge.blockId) return false
      const prepared = pages?.page(direction, options.window(), options.pageBlocks)
      if (prepared) return options.adopt(direction, prepared, true, true) === true
    }
    return false
  }

  return {
    /** Repeated calls at one position share the operation, including its splice. */
    load(direction: Direction): Promise<boolean> {
      const existing = demands.get(direction)
      if (existing) return existing
      let loaded = false
      const run = async () => { loaded = await load(direction, () => demands.get(direction) === work) }
      // The non-phone pager serializes the full read, including jumps queued
      // behind it. Only the phone can read through a separate page buffer.
      const work: Promise<boolean> = (collecting ? run() : options.enqueue(run)).then(() => loaded).finally(() => {
        if (demands.get(direction) === work) demands.delete(direction)
      })
      demands.set(direction, work)
      return work
    },
    readAhead(on: boolean): void {
      if (on === collecting) return
      collecting = on
      if (!on) { cancel(); return }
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
      if (moved) cancel()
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
            if (index <= anchor) read.touched = Math.max(read.touched, index)
          } else if (index >= anchor || kind === "insert") read.touched = Math.min(read.touched, index)
        }
      }
      pages?.apply(delta, options.window(), next)
    },
    cancel,
    reset,
    pump,
  }
}
