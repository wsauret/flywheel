import type { AnyBlock } from "../../src/infra/substrate/events/output-blocks.js"
import { TreeBlockProjection, type TreeBlockProjectionOptions } from "../../src/orchestration/session/conversation/transcript/conversation-block-projection.js"
import type { ConversationTreeTranscriptEntry } from "../../src/orchestration/session/conversation/conversation-projection.js"

/** The transcript blocks of a stored branch, folded entry by entry through
 *  the fold that the transcript projection uses. */
export function branchBlocks(entries: readonly ConversationTreeTranscriptEntry[], options: TreeBlockProjectionOptions): AnyBlock[] {
  const projection = new TreeBlockProjection(options)
  for (const entry of entries) projection.add(entry)
  return projection.snapshot()
}
