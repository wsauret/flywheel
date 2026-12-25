import type { Renderable } from "@opentui/core"
import type { ScrollPreserveChannel } from "../../context/transcript/scroll-preserve.js"
import type { MountedRowRegistry, TranscriptScrollState } from "./output-window-scroll.js"

type ReadingPosition = Pick<TranscriptScrollState, "offset" | "anchor" | "textPosition" | "textDepth">

interface RowHold extends Pick<ScrollPreserveChannel, "holdRow" | "standIn"> {
  /** Ends the pending requests: the reader or a landing chose another place. */
  clear(): void
  /** Ends the pending requests and, when `apply` holds, places `reading` for
   *  them on the current layout. Answers whether it placed the view. */
  take(apply: boolean): boolean
}

/** Places a reader's view for a change that text alone cannot hold, such as
 *  calls that fold into a line. A request lasts one frame. `viewRows` answers
 *  the height of the view while its reader is away from the tail. */
export function createRowHold(mounted: MountedRowRegistry | undefined, reading: ReadingPosition, viewRows: () => number | undefined): RowHold {
  type Request = { readonly row: Renderable; readonly depth: number }
  let held: Request | undefined
  let heading: Request | undefined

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
    holdRow(row) {
      const rows = viewRows()
      const depth = depthOf(row)
      // Above the view, the reader's own text holds the place: rows of `row`
      // that wrap anew above the top would move it.
      if (rows !== undefined && depth !== undefined && depth >= 0 && depth < rows) held = { row, depth }
    },
    standIn(row) {
      if (viewRows() === undefined) return
      const depth = depthOf(row)
      // Of several headings above the view, the nearest one took the reader's row.
      if (depth !== undefined && depth < 0 && depth > (heading?.depth ?? -Infinity) && readingStands()) heading = { row, depth }
    },
    take(apply) {
      const above = heading?.row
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
