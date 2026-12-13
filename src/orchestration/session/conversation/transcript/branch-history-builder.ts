import { isVisibleMessageBlock, type AnyBlock, type WatchCommand, type WatchCommandSeed } from "../../../../infra/substrate/events/output-blocks.js"
import type { ConversationTreeTranscriptEntry } from "../conversation-projection.js"
import { TreeBlockProjection, type ToolBlockReader, type TreeBlockProjectionOptions } from "./conversation-block-projection.js"
import type { IndexedGroupChildren } from "./tool-result-meta.js"
import type { ToolResultDisplayMeta } from "./tool-result-display-meta.js"
import type { ToolHistorySummary } from "../../../module-contract/module-seams.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"
import { blockEntryKeys, blockIdentity } from "../../../../protocol/transcript/block-identity.js"

export interface BranchHistory {
  readonly blocks: readonly AnyBlock[]
  readonly consistencyToken: string
  readonly tipEntryId: string | null
}

/** Absolute display coordinates. Reading an identity or count never resolves tool content. */
export interface IndexedBlockReader {
  readonly blockCount: number
  readonly visibleMessageCount: number
  indexOf(blockId: string): number
  /** The first block a chat entry (or tool use) produced, or -1. */
  indexOfEntry(entryId: string): number
  readBlock(index: number): AnyBlock | Promise<AnyBlock>
}

/** The first index per entry key, from identities in display order. */
export function indexEntries(identities: readonly string[]): Map<string, number> {
  const entries = new Map<string, number>()
  for (const [index, identity] of identities.entries()) {
    for (const key of blockEntryKeys(identity)) if (!entries.has(key)) entries.set(key, index)
  }
  return entries
}

export interface IndexedTranscript extends IndexedBlockReader {
  /** Calls that can still receive deliveries before a bounded display tail. */
  readonly pendingWatchIds?: readonly string[]
  readonly consistencyToken: string
  readonly tipEntryId: string | null
  /** The slots that the history of an agent of a workflow shows: every slot
   *  except a user message that no person or session wrote, which is a seeded
   *  brief. */
  readonly visibleUserFilteredIndices: readonly number[]
  /** The block ids of the calls of the conversation's open turn: each call
   *  that has no result and that no turn end closed. A conversation does not
   *  record whether its turn still runs, so these calls read interrupted; a
   *  reader that knows the turn runs shows them running. */
  readonly openCallIds: ReadonlySet<string>
  /** The operations of a card. A settled card's are its run's operations,
   *  counted by the run's measured figures, so they resolve when read. */
  groupChildren(blockId: string): Promise<IndexedGroupChildren>
}

/** Reactivation reads one display tail plus just the earlier calls that can
 *  still receive watch deliveries. All selected rows share one batched read. */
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

export type BranchHistoryBuilderOptions = TreeBlockProjectionOptions & {
  readonly runtimeInvocations?: ReadonlyMap<string, readonly ToolExecutionEntry[]>
}

export class BranchHistoryBuilder {
  private readonly projection: TreeBlockProjection
  private readonly runtimeInvocations: ReadonlyMap<string, readonly ToolExecutionEntry[]>
  private tipEntryId: string | null = null

  constructor(options: BranchHistoryBuilderOptions) {
    this.projection = new TreeBlockProjection(options)
    this.runtimeInvocations = options.runtimeInvocations ?? new Map()
  }

  add(entry: ConversationTreeTranscriptEntry): void {
    this.projection.add(entry)
    if (entry.kind !== "degraded") {
      for (const invocation of this.runtimeInvocations.get(entry.id) ?? []) {
        this.projection.addRuntimeWorkflowInvocation(invocation)
      }
    }
    if (entry.kind !== "degraded") this.tipEntryId = entry.id
  }

  updateToolResultMeta(toolUseId: string, meta: ToolResultDisplayMeta): void {
    this.projection.updateToolResultMeta(toolUseId, meta)
  }

  updateToolSummary(run: ToolHistorySummary): void {
    this.projection.updateToolSummary(run)
  }

  watchSnapshot(records: ReadonlyMap<string, WatchCommand>, indices: ReadonlyMap<string, number>) {
    return this.projection.watchDeliveries.snapshot(records, id => indices.has(`tool:${id}`))
  }

  toolExecutionCwd(block: Extract<AnyBlock, { kind: "tool" | "agentGroup" }>): string {
    return this.projection.toolExecutionCwd(block)
  }

  toolBlockReader(block: Extract<AnyBlock, { kind: "tool" | "agentGroup" }>): ToolBlockReader {
    return this.projection.toolBlockReader(block)
  }

  snapshot(): BranchHistory {
    return {
      blocks: this.projection.snapshot(),
      consistencyToken: branchHistoryConsistencyToken(this.tipEntryId),
      tipEntryId: this.tipEntryId,
    }
  }
}

function branchHistoryConsistencyToken(tipEntryId: string | null): string {
  return `chat-tree:v1:${tipEntryId ?? "root"}`
}