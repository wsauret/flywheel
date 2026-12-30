import { untrack } from "solid-js"
import type { Renderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import type { ScrollPreserveChannel } from "../../context/transcript/scroll-preserve.js"
import type { HeightIndex } from "./create-height-index.js"
import type { MountedRowRegistry, TranscriptScrollState } from "./output-window-scroll.js"

type ReadingPosition = Pick<TranscriptScrollState, "offset" | "anchor" | "textPosition" | "textDepth">

interface RowHold {
  readonly channel: Omit<ScrollPreserveChannel, "preserveScroll">
  /** Ends the pending requests: the reader or a landing chose another place. */
  clear(): void
  /** Ends the pending requests and, when `apply` holds, places `reading` for
   *  them on the current layout. Answers whether it placed the view. */
  take(apply: boolean): boolean
}

/** Places a reader's view for a change that text alone cannot hold, such as
 *  calls that fold into a line. A request lasts one frame. `viewRows` answers
 *  the height of the view while its reader is away from the tail. */
export function createRowHold(mounted: MountedRowRegistry | undefined, reading: ReadingPosition, viewRows: () => number | undefined, recapture: () => void): RowHold {
  type Request =
    | { readonly row: Renderable; readonly depth: number }
    | { readonly row: TextRenderable; readonly depth: number; readonly line: number }
  let held: Request | undefined
  let heading: Renderable | undefined

  /** Rows from the top of the view down to `row`, which is negative above the view. */
  const depthOf = (row: Renderable): number | undefined => {
    const top = mounted?.contentRow(row)
    return top === undefined ? undefined : top - reading.offset
  }
  /** The reader's text still shows the line that the position was taken on. */
  const readingStands = (): boolean => {
    const { anchor, textPosition } = reading
    const text = textPosition?.text?.deref()
    return anchor !== undefined && textPosition !== undefined && text !== undefined && !text.isDestroyed
      && mounted?.contentRow(text) !== undefined && mounted.resolveText(anchor.blockIndex, textPosition) !== undefined
  }
  const clear = (): void => {
    held = undefined
    heading = undefined
  }

  return {
    clear,
    channel: {
      readingLine(text) {
        const rows = viewRows()
        if (rows === undefined) return undefined
        if (reading.textPosition?.text?.deref() === text) return reading.textPosition.sourceLine
        const depth = depthOf(text)
        return depth !== undefined && depth >= 0 && depth < rows ? 0 : undefined
      },
      moveReadingLine(text, line) {
        if (reading.textPosition?.text?.deref() === text) reading.textPosition = { ...reading.textPosition, sourceLine: line }
        else {
          const depth = depthOf(text)
          if (depth !== undefined) held = { row: text, depth, line }
        }
      },
      holdRow(row) {
        const rows = untrack(viewRows)
        const depth = depthOf(row)
        // Above the view, the reader's own text holds the place: rows of `row`
        // that wrap anew above the top would move it.
        if (rows !== undefined && depth !== undefined && depth >= 0 && depth < rows) held = { row, depth }
      },
      standIn(row, covers) {
        if (untrack(viewRows) === undefined) return
        const text = reading.textPosition?.text?.deref()
        // Several headings can form at once. Use the one that took this call.
        if (text && covers(text) && readingStands()) heading = row
      },
    },
    take(apply) {
      const above = heading
      let request = held
      clear()
      if (!apply || !mounted || !reading.anchor) return false
      const { blockIndex } = reading.anchor
      if (above && mounted.rowWithin(blockIndex, above) !== undefined && !readingStands()) {
        const text = mounted.captureFirstText(above)
        if (text) {
          reading.textPosition = text
          request = { row: above, depth: 0 }
        }
      }
      const top = request && mounted.contentRow(request.row)
      if (request === undefined || top === undefined) return false
      if ("line" in request) {
        // Earlier lines can displace even the block at the top. Keep the visible output and anchor the new top.
        const visual = request.row.lineInfo.lineSources.indexOf(request.line)
        if (visual < 0) return false
        reading.offset = Math.max(0, top + visual - request.depth)
        recapture()
        return true
      }
      reading.offset = Math.max(0, top - request.depth)
      // The reader's text moves with the view. Capturing it again would walk every earlier call of the group.
      const textRow = reading.textPosition && mounted.resolveText(blockIndex, reading.textPosition)
      const block = mounted.layoutRows(blockIndex)
      if (textRow !== undefined) reading.textDepth = textRow - reading.offset
      else if (block) reading.anchor = { kind: "block", blockIndex, rowOffsetWithinBlock: reading.offset - block.top }
      return true
    },
  }
}

/** Adopts the frame's viewport size and returns how many rows it grew.
 *  Wrapped rows scale ~ oldCols/newCols until they re-measure, which
 *  `changeWidth` does. Both sizes persist in the slot, so a terminal resized
 *  while this session was backgrounded rescales on its first frame back in the
 *  foreground. */
export function adoptViewportSize(state: Pick<TranscriptScrollState, "lastViewportWidth" | "lastViewportRows">, viewport: Pick<ScrollBoxRenderable["viewport"], "width" | "height">, changeWidth: (ratio: number) => void): number {
  const { width, height } = viewport
  if (state.lastViewportWidth > 0 && width > 0 && width !== state.lastViewportWidth) changeWidth(state.lastViewportWidth / width)
  if (width > 0) state.lastViewportWidth = width
  const growth = state.lastViewportRows > 0 && height > 0 ? height - state.lastViewportRows : 0
  if (height > 0) state.lastViewportRows = height
  return growth
}

/** Scales the known heights to a new width, and answers how far the mounted
 *  rows move by it. The row that holds the view says so: the block that is
 *  read, else the last one, which the tail pins. */
export function rescaleHeights(index: HeightIndex, mounted: MountedRowRegistry | undefined, ratio: number, leadingRows: number, reading: number | undefined): number {
  const held = reading !== undefined && mounted?.layoutRows(reading) ? reading : mounted?.mountedRange()?.last
  const before = held === undefined ? undefined : mounted?.layoutRows(held)?.top
  index.rescaleKnown(ratio)
  // The rescale also moved rows whose height the new width kept, and those
  // rows call no size callback. Every mounted row reports its true height.
  mounted?.reportHeights(index)
  if (held === undefined || before === undefined) return 0
  index.flushMeasurements()
  return leadingRows + index.blockIndexToRowOffset(held) - before
}
