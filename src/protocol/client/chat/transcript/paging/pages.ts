import type { FrontendOutputBlock } from "../../../../runtime/app-service-types.js"
import type { RuntimePosition } from "../../../../runtime/runtime-ui-protocol-types.js"
import { blockIdentity } from "../../../../transcript/block-identity.js"
import type { OutputDelta } from "../../../../transcript/output-protocol-types.js"
import { applyOutputDelta } from "../transcript-delta.js"
import { applyStreamingToolTextOps } from "../streaming-text-edits.js"
import type { TranscriptPage } from "../transcript-store-paging.js"
import type { TranscriptView } from "../transcript-view.js"

type Direction = "older" | "newer"
interface Span { start: number; end: number }
interface Slot { readonly block: FrontendOutputBlock; readonly token: string | null }

/** The pages of one watched conversation, indexed by absolute block number.
 * A jump can leave a gap. Track only the disjoint spans, not one boundary per
 * page: a prepend extends a span without shifting or revisiting older pages. */
export class TranscriptPages {
  private readonly slots: Slot[] = []
  private readonly spans: Span[] = []
  /** The identities the slots hold, so a redelivered row is not a new one. */
  private readonly held = new Set<string>()
  private tail?: { end: number; position: RuntimePosition; streamingToolText: TranscriptView["streamingToolText"] }

  /** The first span ending at or beyond this index. */
  private from(index: number): number {
    let lo = 0
    let hi = this.spans.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      // SAFETY: lo <= mid < hi <= spans.length.
      if (this.spans[mid]!.end < index) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  private span(index: number): Span | undefined {
    const span = this.spans[this.from(index)]
    return span && span.start <= index ? span : undefined
  }

  private put(start: number, blocks: readonly FrontendOutputBlock[], token: string | null): void {
    if (blocks.length === 0) return
    for (const [offset, block] of blocks.entries()) {
      this.slots[start + offset] = { block, token }
      this.held.add(blockIdentity(block))
    }
    const end = start + blocks.length - 1
    const at = this.from(start - 1)
    const first = this.spans[at]
    if (!first || first.start > end + 1) {
      this.spans.splice(at, 0, { start, end })
      return
    }
    first.start = Math.min(start, first.start)
    first.end = Math.max(end, first.end)
    let next = at + 1
    while (next < this.spans.length) {
      const adjacent = this.spans[next]
      if (!adjacent || adjacent.start > first.end + 1) break
      first.end = Math.max(first.end, adjacent.end)
      next++
    }
    if (next > at + 1) this.spans.splice(at + 1, next - at - 1)
  }

  /** Only a coordinate change invalidates an entire suffix. */
  private cut(from: number): void {
    if (this.slots.length <= from) return
    // `flatMap` skips the holes of a jump, which `for...of` over the slots would visit.
    for (const id of this.slots.slice(from).flatMap((slot) => [blockIdentity(slot.block)])) this.held.delete(id)
    this.slots.length = from
    const at = this.from(from)
    const span = this.spans[at]
    if (span && span.start < from) {
      span.end = from - 1
      this.spans.length = at + 1
    } else this.spans.length = at
    this.tail = undefined
  }

  /** A new row moves every later one by a slot. It takes the token of its
   * neighbour, because a page answers with the token of its edge. */
  private insert(index: number, block: FrontendOutputBlock): void {
    if (this.tail) this.tail = index > this.tail.end ? undefined : { ...this.tail, end: this.tail.end + 1 }
    if (index >= this.slots.length) return
    const token = (this.slots[index] ?? this.slots[index - 1])?.token ?? null
    this.slots.splice(index, 0, { block, token })
    for (const span of this.spans.slice(this.from(index))) {
      if (span.start >= index) span.start += 1
      span.end += 1
    }
    this.put(index, [block], token)
  }

  /** A snapshot or a window about to be replaced can be the only copy of
   * these rows. A trim hands over just the part it removes. */
  remember(view: TranscriptView, head = view.blocks.length, after = view.blocks.length): void {
    const start = view.startBlockIndex
    if (start === null || !view.blocks.length) return
    if (head > 0) this.put(start, head === view.blocks.length ? view.blocks : view.blocks.slice(0, head), view.consistencyToken)
    if (after < view.blocks.length) this.put(start + after, view.blocks.slice(after), view.consistencyToken)
    if (view.atTail && view.appliedOutputPosition !== null) {
      const end = start + view.blocks.length - 1
      this.cut(end + 1)
      this.tail = { end, position: view.appliedOutputPosition, streamingToolText: view.streamingToolText }
    }
  }

  /** Check the requested seam before it can become an anchor for another
   * read. Keep the existing seam: live output can already have updated it. */
  accept(direction: Direction, index: number, id: string, page: TranscriptPage): boolean {
    const { startBlockIndex: start, endBlockIndex: end, hasAfter } = page.window
    if (start === null || end === null || end - start + 1 !== page.blocks.length) return false
    const older = direction === "older"
    const edge = older ? end : start
    const overlap = edge === index
    if (overlap) {
      const seam = older ? page.blocks.at(-1) : page.blocks[0]
      if (!seam || blockIdentity(seam) !== id) return false
    } else if (edge !== index + (older ? -1 : 1)) return false
    if (older ? start >= index : end <= index) return false
    const blocks = !overlap ? page.blocks : older ? page.blocks.slice(0, -1) : page.blocks.slice(1)
    this.put(older ? start : index + 1, blocks, page.consistencyToken)
    if (!older && !hasAfter && page.tailPosition != null) {
      this.cut(end + 1)
      this.tail = { end, position: page.tailPosition, streamingToolText: page.streamingToolText ?? {} }
    }
    return true
  }

  /** The next missing edge on either side of the window, in constant work
   * for an uninterrupted history, even after a return or a reversal. */
  edge(view: TranscriptView, direction: Direction) {
    const start = view.startBlockIndex
    if (start === null || !view.blocks.length) return undefined
    const older = direction === "older"
    if (older ? !view.hasBefore : view.atTail) return undefined
    const end = start + view.blocks.length - 1
    const index = older ? this.span(start - 1)?.start ?? start : this.span(end + 1)?.end ?? end
    if (older ? index === 0 : index >= view.totalBlocks - 1 && this.tail?.end === index) return undefined
    const block = view.blocks[index - start] ?? this.slots[index]?.block
    return block && { direction, index, blockId: blockIdentity(block) }
  }

  /** Adjacent held rows form one page regardless of how they arrived. */
  page(direction: Direction, view: TranscriptView, limit: number): TranscriptPage | undefined {
    const start = view.startBlockIndex
    if (start === null) return undefined
    const older = direction === "older"
    const edge = older ? start - 1 : start + view.blocks.length
    const span = this.span(edge)
    const slot = this.slots[edge]
    if (!span || !slot) return undefined
    const low = older ? Math.max(span.start, edge - limit + 1) : edge
    const high = older ? edge : Math.min(span.end, edge + limit - 1)
    const live = this.tail?.end === high ? this.tail : undefined
    return {
      blocks: this.slots.slice(low, high + 1).map(item => item.block),
      window: { startBlockIndex: low, endBlockIndex: high, hasBefore: low > 0, hasAfter: !live },
      consistencyToken: slot.token,
      ...(live ? { tailPosition: live.position, streamingToolText: live.streamingToolText } : {}),
    }
  }

  /** A watched edit to one slot must not evict the pages beyond it. Replay
   * only off-screen edits here. The window owns its own slots until a trim. */
  apply(delta: OutputDelta, view: TranscriptView, position: RuntimePosition): void {
    if (delta.truncateTo !== undefined) this.cut(delta.truncateTo)
    let start = view.startBlockIndex ?? 0
    let end = start + view.blocks.length
    for (const change of delta.blocks) {
      const { index } = change
      if (change.kind === "insert" && !this.held.has(change.blockId)) {
        // A window read that ran ahead of these rows counts them differently.
        if (view.blocks.some((block) => blockIdentity(block) === change.blockId)) this.cut(index)
        else {
          this.insert(index, change.block)
          if (index < start) start += 1
          if (index < end) end += 1
          continue
        }
      }
      const slot = this.slots[index]
      if (index >= start && index < end) continue
      if (!slot || !this.slots[index]) {
        if (this.tail && index > this.tail.end) this.tail = undefined
        continue
      }
      const draft = { blocks: [slot.block], streamingToolText: {} }
      const identity = blockIdentity(slot.block)
      if (identity !== change.blockId || !applyOutputDelta(draft, { blocks: [change] }, new Map([[identity, 0]]), index)) {
        this.cut(index)
        continue
      }
      // SAFETY: a same-identity rewrite never removes the slot.
      this.slots[index] = { block: draft.blocks[0]!, token: slot.token }
    }
    if (!this.tail) return
    const text = delta.streamingToolTextOps ? applyStreamingToolTextOps(this.tail.streamingToolText, delta.streamingToolTextOps) : this.tail.streamingToolText
    this.tail = text === null ? undefined : { end: this.tail.end, position, streamingToolText: text }
  }
}
