import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import type { TranscriptView } from "../../../protocol/client/chat/transcript/transcript-view.js"
import type { TranscriptSnapshot } from "./output-transcript-cache-types.js"

/** Whether a row of the published snapshot stands at another absolute index in
 *  `view`, so that the row heights measured by index no longer describe it. */
export function coordinatesMoved(published: TranscriptSnapshot | undefined, view: TranscriptView): boolean {
  const beforeStart = published?.window.startBlockIndex
  const afterStart = view.startBlockIndex
  if (!published || beforeStart === undefined || beforeStart === null || afterStart === null) return false
  const coordinates = new Map(view.blocks.map((block, index) => [blockIdentity(block), index + afterStart]))
  return published.blocks.some((block, index) => {
    const next = coordinates.get(blockIdentity(block))
    return next !== undefined && next !== index + beforeStart
  })
}
