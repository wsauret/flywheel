import { isVisibleMessageBlock, type AnyBlock, type UserMessageImage, type WatchCommandSeed } from "../../../../infra/substrate/events/output-blocks.js"
import type { IndexedGroupChildren } from "./tool-result-meta.js"
import { blockEntryKeys, blockIdentity } from "../../../../protocol/transcript/block-identity.js"

/** Absolute display coordinates. Reading an identity or count never resolves tool content. */
export interface IndexedBlockReader {
  readonly blockCount: number
  readonly visibleMessageCount: number
  indexOf(blockId: string): number
  /** The first block a chat entry (or tool use) produced, or -1. */
  indexOfEntry(entryId: string): number
  readBlock(index: number, options?: BlockReadOptions): AnyBlock | Promise<AnyBlock>
  /** The bytes of the images that the tool row `blockId` counts. A row never holds them, and each call reads them from
   *  the stored result. A reader without stored results leaves it out. */
  readImages?(blockId: string): readonly UserMessageImage[] | Promise<readonly UserMessageImage[]>
}

export interface BlockReadOptions {
  /** The caller shows the row only through `projectFrontendOutputBlock`, so
   *  the reader may state a tool body over `LIVE_TOOL_BODY_BYTES` as its line
   *  count (`contentOmittedLines`) and leave the body unread. A reader that
   *  returns the body anyway gives the same projected row. */
  readonly omitLargeBodies?: boolean
}

/** The first index per entry key, from identities in display order. */
function indexEntries(identities: readonly string[]): Map<string, number> {
  const entries = new Map<string, number>()
  for (const [index, identity] of identities.entries()) {
    for (const key of blockEntryKeys(identity)) if (!entries.has(key)) entries.set(key, index)
  }
  return entries
}

export interface IndexedTranscript extends IndexedBlockReader {
  /** Watches and person commands still receiving updates before the display tail. */
  readonly pendingWatchIds?: readonly string[]
  readonly consistencyToken: string
  readonly tipEntryId: string | null
  /** The directory in effect when the conversation reached the row `blockId`
   *  (ARCH-DIRECTORIES-007), or undefined for a row that it does not hold. */
  executionCwdOf(blockId: string): string | undefined
  /** The operations of a card. A settled card's are its run's operations,
   *  counted by the run's measured figures, so they resolve when read. */
  groupChildren(blockId: string): Promise<IndexedGroupChildren>
}

/** Reactivation reads one display tail plus just the earlier calls that can
 *  still receive deliveries or command output. All selected rows share one batched read. */
export async function readDisplaySeed(history: IndexedTranscript | null, limit = 64) {
  const blockCount = history?.blockCount ?? 0
  const start = Math.max(0, blockCount - limit)
  const earlier = history?.pendingWatchIds?.map(id => history.indexOf(`tool:${id}`)).filter(index => index >= 0 && index < start) ?? []
  const indices = [...earlier, ...Array.from({ length: blockCount - start }, (_, offset) => start + offset)]
  const rows = history ? await Promise.all(indices.map(async index => ({ index, block: await history.readBlock(index) }))) : []
  const watchCommands: WatchCommandSeed = rows.slice(0, earlier.length).flatMap(({ index, block }) => block.kind === "tool" ? [{ index, block }] : [])
  const tail = rows.slice(earlier.length).map(row => row.block)
  const visibleMessageCountSuffix = tail.filter(isVisibleMessageBlock).length
  return {
    tail, blockCount, visibleMessageCountSuffix,
    visibleMessageCountPrefix: (history?.visibleMessageCount ?? 0) - visibleMessageCountSuffix,
    ...(watchCommands.length ? { watchCommands } : {}),
  }
}

/** Index an already-owned array, without copying its bodies. */
export function indexOutputBlocks(blocks: readonly AnyBlock[]): Omit<IndexedBlockReader, "readBlock"> & { readBlock(index: number): AnyBlock } {
  const identities = blocks.map((block) => blockIdentity(block))
  const indices = new Map(identities.map((identity, index) => [identity, index]))
  const entries = indexEntries(identities)
  for (const [index, block] of blocks.entries()) {
    if (block.kind === "agentGroup" && !entries.has(block.toolUseId)) entries.set(block.toolUseId, index)
  }
  return {
    blockCount: blocks.length,
    visibleMessageCount: blocks.filter(isVisibleMessageBlock).length,
    indexOf: (id) => indices.get(id) ?? -1,
    indexOfEntry: (entryId) => entries.get(entryId) ?? -1,
    readBlock(index) {
      const block = blocks[index]
      if (!block) throw new Error("Output block index is out of bounds")
      return block
    },
  }
}
