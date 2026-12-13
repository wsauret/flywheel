import type { FrontendOutputBlock } from "../../../protocol/runtime/app-service-types.js"
import { blockEntryKeys, blockIdentity } from "../../../protocol/transcript/block-identity.js"
import { closesToolStretch } from "../../../protocol/client/chat/transcript/transcript-model.js"
import { foldReadRuns, readRowLabel } from "../../../protocol/client/chat/transcript/tool-run-category.js"
import type { FindMatcher } from "../../../protocol/transcript/transcript-find.js"
import type { FindTarget } from "../../context/find/find-highlight.js"
import type { TranscriptSnapshot } from "../transcript-store/output-transcript-cache-types.js"
import { terminalTranscript, type PresentedTerminalRow, type TerminalTranscript } from "../output-blocks/visible-output-blocks.js"

/** The shared projection already carries every index the viewport needs. */
export type TranscriptWindowProjection = TerminalTranscript

/** The runtime counts matches per call. A merged read has one tool name and
 *  one mounted text, so a hit in a later file follows the earlier labels. */
export function visibleFindTarget(row: PresentedTerminalRow, target: FindTarget, match: FindMatcher | undefined): FindTarget {
  if (row.kind !== "toolRun" || !match) return target
  for (const compact of foldReadRuns(row.children)) {
    if (compact.kind !== "readRun") continue
    let preceding = 0
    for (const member of compact.members) {
      const label = readRowLabel(member)
      if (blockIdentity(member) === target.blockId) {
        const names = match(compact.presentation.name).length
        const occurrence = target.occurrence < names ? target.occurrence : target.occurrence + preceding
        return { blockId: compact.id, occurrence }
      }
      preceding += match(label).length
      if (member.status === "error") preceding += match(member.errorMessage).length
    }
  }
  return target
}

/** Resolve an entry (a chat entry or a tool use) to the first mounted row that
 * it produced, by the shared entry rule of `blockEntryKeys`, and that row's
 * absolute source index. Tool-run children resolve to their run. */
export function targetTimelineRow(
  projection: TranscriptWindowProjection,
  entryId: string,
): { readonly row: PresentedTerminalRow; readonly blockIndex: number } | undefined {
  const holds = (block: FrontendOutputBlock) => blockEntryKeys(blockIdentity(block)).includes(entryId)
  const rowIndex = projection.timelineBlocks.findIndex((block) => {
    if (block.kind === "toolRun") return block.children.some(holds)
    if (block.kind === "agentGroup" && block.toolUseId === entryId) return true
    return holds(block)
  })
  const row = projection.timelineBlocks[rowIndex]
  const blockIndex = projection.timelineBlockIndices[rowIndex]
  return row === undefined || blockIndex === undefined ? undefined : { row, blockIndex }
}

const EMPTY: TranscriptWindowProjection = {
  timelineBlocks: [],
  timelineBlockIndices: [],
  zeroHeightBlockIndices: [],
  pendingBlocks: [],
}

/** The cache appends to the settled prefix, so it owns mutable arrays. */
type SliceProjection = { [K in keyof TerminalTranscript]: TerminalTranscript[K][number][] }

function projectSlice(
  blocks: readonly FrontendOutputBlock[],
  sliceStart: number,
  sliceEnd: number,
  windowStart: number,
  showThinking: boolean | undefined,
  keptKeys: ReadonlySet<string>,
): SliceProjection {
  const terminal = terminalTranscript(blocks.slice(sliceStart, sliceEnd), showThinking, { startBlockIndex: windowStart + sliceStart, keptKeys })
  return {
    timelineBlocks: [...terminal.timelineBlocks],
    timelineBlockIndices: [...terminal.timelineBlockIndices],
    // Sorted per slice: slices cover disjoint ascending ranges, so slice-wise
    // concatenation stays globally sorted and prefix+suffix equals one pass.
    zeroHeightBlockIndices: [...terminal.zeroHeightBlockIndices],
    pendingBlocks: [...terminal.pendingBlocks],
  }
}

/** The settled prefix ends after the SECOND-to-last block that closes a stretch
 *  of tool work: the last one can still be a streaming block (its replacement
 *  would only invalidate the cache), and everything after it - the open stretch
 *  and the live tail - is volatile by definition. */
function settledPrefixLength(blocks: readonly FrontendOutputBlock[], showThinking: boolean | undefined): number {
  let terminators = 0
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    // SAFETY: i ranges in [0, blocks.length).
    if (!closesToolStretch(blocks[i]!, showThinking)) continue
    terminators += 1
    if (terminators === 2) return i + 1
  }
  return 0
}

/** Cache the settled prefix's projection and extend it while each 16ms flush
 *  re-projects only the volatile suffix. Validity requires the same showThinking
 *  value, window origin, and seedEpoch (seed reconciliation can mutate blocks
 *  under stable identities), plus pointer identity for every prefix block. Any
 *  mismatch pays one whole-window projection. */
export function createTranscriptWindowProjector(): (snapshot: TranscriptSnapshot | undefined, showThinking: boolean | undefined) => TranscriptWindowProjection {
  let cached: {
    showThinking: boolean | undefined
    windowStart: number
    seedEpoch: number
    prefixBlocks: FrontendOutputBlock[]
    prefix: SliceProjection
  } | null = null
  // Consumers key caches and Solid memos on each array's identity, so a flush
  // that changes only a streaming block's text must hand back the previous
  // arrays for every field whose items did not change. The prefix epoch counts
  // rebuilds: an extended prefix changes its length, a rebuilt one its epoch.
  let prefixEpoch = 0
  let last: { prefixEpoch: number; prefixLength: number; suffix: SliceProjection; result: TranscriptWindowProjection } | null = null

  const prefixValid = (blocks: readonly FrontendOutputBlock[], windowStart: number, seedEpoch: number, showThinking: boolean | undefined): boolean => {
    if (!cached) return false
    if (cached.showThinking !== showThinking || cached.windowStart !== windowStart || cached.seedEpoch !== seedEpoch) return false
    if (cached.prefixBlocks.length > blocks.length) return false
    for (let i = 0; i < cached.prefixBlocks.length; i += 1) if (blocks[i] !== cached.prefixBlocks[i]) return false
    return true
  }

  return (snapshot, showThinking) => {
    if (!snapshot) { cached = null; last = null; return EMPTY }
    const blocks: readonly FrontendOutputBlock[] = snapshot.blocks
    const windowStart = snapshot.window.startBlockIndex ?? 0
    const boundary = settledPrefixLength(blocks, showThinking)

    // Only a rebuilt prefix can change the membership of its groups. A
    // streaming flush needs the keys of the previous volatile suffix alone.
    const reuse = prefixValid(blocks, windowStart, snapshot.seedEpoch, showThinking)
    const prior = reuse ? last?.suffix : last?.result
    const keptKeys = new Set(prior?.timelineBlocks.flatMap(row => row.kind === "toolRun" ? [row.id] : []))
    if (!reuse) {
      prefixEpoch += 1
      cached = boundary > 0
        ? {
          showThinking,
          windowStart,
          seedEpoch: snapshot.seedEpoch,
          prefixBlocks: blocks.slice(0, boundary),
          prefix: projectSlice(blocks, 0, boundary, windowStart, showThinking, keptKeys),
        }
        : null
    } else if (cached && boundary > cached.prefixBlocks.length) {
      const from = cached.prefixBlocks.length
      const extension = projectSlice(blocks, from, boundary, windowStart, showThinking, keptKeys)
      cached.prefix.timelineBlocks.push(...extension.timelineBlocks)
      cached.prefix.timelineBlockIndices.push(...extension.timelineBlockIndices)
      cached.prefix.zeroHeightBlockIndices.push(...extension.zeroHeightBlockIndices)
      cached.prefix.pendingBlocks.push(...extension.pendingBlocks)
      cached.prefixBlocks.push(...blocks.slice(from, boundary))
    }

    const prefix = cached?.prefix
    const from = cached?.prefixBlocks.length ?? 0
    const suffix = projectSlice(blocks, from, blocks.length, windowStart, showThinking, keptKeys)
    const previous = last !== null && last.prefixEpoch === prefixEpoch && last.prefixLength === from ? last : null
    const field = <K extends keyof TranscriptWindowProjection>(key: K): TranscriptWindowProjection[K] => {
      if (previous && sameItems(previous.suffix[key], suffix[key])) return previous.result[key]
      // SAFETY: both records hold arrays of the same element type under the same key; TypeScript cannot carry that through a generic key into the spread.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: generic field concatenation over parallel record types
      return (prefix ? [...prefix[key], ...suffix[key]] : suffix[key]) as TranscriptWindowProjection[K]
    }
    const result: TranscriptWindowProjection = {
      timelineBlocks: field("timelineBlocks"),
      timelineBlockIndices: field("timelineBlockIndices"),
      zeroHeightBlockIndices: field("zeroHeightBlockIndices"),
      pendingBlocks: field("pendingBlocks"),
    }
    last = { prefixEpoch, prefixLength: from, suffix, result }
    return result
  }
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}
