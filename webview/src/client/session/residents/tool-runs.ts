import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { isSkillChangeEntry, reviewNoticeEntry } from "../../../../../src/protocol/transcript/notice-rows.js"
import type { RunRow } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import type { StretchMember, ToolStretch, TranscriptModel } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { foldTranscript, stretchKey, toolActivity, toolProcess } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { agentGroupClockRuns } from "../../../../../src/protocol/client/work/agent-group-summary.js"
import { messageDisclosureEntry } from "../../../../../src/protocol/client/chat/message-sender.js"
import { shownQueuedRows } from "../../../../../src/protocol/client/chat/chat-submissions.js"

declare const presented: unique symbol

/** When a block's work ended, given when the next block starts. A call that
 *  states its own end, such as a command, ends then; any other block ends
 *  where the next one starts. Nothing when no later block has started. */
function blockEnd(block: FrontendOutputBlock, nextTimestamp: number | undefined): number | undefined {
  if (block.kind === "tool" && block.endedAt !== undefined) return block.endedAt
  return nextTimestamp !== undefined && nextTimestamp > block.timestamp ? nextTimestamp : undefined
}

export type PresentedWebBlock = FrontendOutputBlock & { readonly [presented]: true }

function presentBlock<Block extends FrontendOutputBlock>(block: Block): Block & { readonly [presented]: true } {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: presentation admits native blocks to the web renderer.
  return block as Block & { readonly [presented]: true }
}

/** Rows whose displayed elapsed time grows, including managed and child work. */
export function runningTimeIds(
  blocks: readonly FrontendOutputBlock[],
  process: Pick<StatusView, "activeBackgroundCommands" | "activeForegroundBashToolCallIds"> | undefined,
  liveTail: boolean,
): ReadonlySet<string> {
  const ids = new Set<string>()
  const toolRuns = (tool: FrontendToolEntry) => toolActivity(tool, toolProcess(process, tool.id)).active
  for (const block of blocks) {
    if (block.kind === "tool" && toolRuns(block)) ids.add(blockIdentity(block))
    if (block.kind === "thinking" && block.status === "streaming") ids.add(blockIdentity(block))
    if (block.kind === "agentGroup" && agentGroupClockRuns(block)) ids.add(blockIdentity(block))
  }
  const tail = blocks.at(-1)
  if (liveTail && tail?.kind === "text") ids.add(blockIdentity(tail))
  return ids
}

/** The resident web identity and timing of a shared tool stretch. */
export interface ToolGroup {
  readonly kind: "toolGroup"
  /** The key the group renders under, so it stays mounted as calls join it. */
  readonly id: string
  /** The identity of the block that opened the stretch. */
  readonly opening: string
  /** The scripts whose calls the stretch holds and that have no row. */
  readonly scriptIds: readonly string[]
  /** Active while any call is still running; interrupted when the script or
   *  one of its calls was cut short; completed otherwise. */
  readonly status: ToolStretch["status"]
  /** The calls, in order. */
  readonly children: readonly FrontendToolEntry[]
  /** Native blocks in order, including compact session messages and notices. */
  readonly members: readonly (StretchMember & PresentedWebBlock)[]
  readonly timestamp: number
  readonly endTimestamp?: number | undefined
}

/** A settled turn as one row: its work folds under one line until it opens. */
export interface TurnFold {
  readonly kind: "turnFold"
  readonly id: string
  readonly rows: readonly TranscriptViewRow[]
  readonly open: boolean
  readonly timestamp: number
  readonly duration: number
}

export type TranscriptViewRow = FrontendOutputBlock | ToolGroup | TurnFold

/** A row ends at its next wire block, including blocks presentation hides,
 *  unless its own work ended at another time (`blockEnd`). */
export function blockEndTimes(blocks: readonly FrontendOutputBlock[]): ReadonlyMap<string, number | undefined> {
  return new Map(blocks.map((block, index) => [blockIdentity(block), blockEnd(block, blocks[index + 1]?.timestamp)]))
}

export interface TranscriptView<Row extends TranscriptViewRow = TranscriptViewRow> {
  readonly rows: readonly Row[]
  /** An unanswered question docks outside the transcript, but keeps its turn open. */
  readonly pendingQuestion: boolean
}

/** The key a transcript row renders under. A group borrows its stretch's
 *  identity, so it stays mounted as more calls join it. */
export function rowIdentity(row: TranscriptViewRow | RunRow): string {
  return row.kind === "toolGroup" || row.kind === "turnFold" || row.kind === "callLine" ? row.id : blockIdentity(row)
}

/** The identities of the blocks a row renders, in order. */
export function rowBlockIdentities(row: TranscriptViewRow): readonly string[] {
  if (row.kind === "turnFold") return row.open ? [] : row.rows.flatMap(rowBlockIdentities)
  return row.kind === "toolGroup" ? row.members.map(blockIdentity) : [blockIdentity(row)]
}

/** The rendered row that holds a block, named by the key the row renders
 *  under. A command's card renders inside its stretch's group, so the row of
 *  a command's block is the group, and a landing then finds the command
 *  inside it. Nothing while no resident row holds the block. */
export function rowHolding(rows: readonly TranscriptViewRow[], blockId: string): string | undefined {
  const row = rows.find((candidate) => rowBlockIdentities(candidate).includes(blockId))
  return row === undefined ? undefined : rowIdentity(row)
}

/** The absolute index of a rendered row's first block, given the resident
 *  blocks and the absolute index of the first one. A place in the transcript
 *  is kept by this index, which a page can ask for before it has read any
 *  block (ARCH-PROTOCOL-054). */
export function rowIndex(rows: readonly TranscriptViewRow[], blocks: readonly FrontendOutputBlock[], startIndex: number | null, rowId: string): number | undefined {
  const row = rows.find((candidate) => rowIdentity(candidate) === rowId)
  if (startIndex === null || row === undefined) return undefined
  const held = new Set(row.kind === "turnFold" ? row.rows.flatMap(rowBlockIdentities) : rowBlockIdentities(row))
  const position = blocks.findIndex((block) => held.has(blockIdentity(block)))
  return position < 0 ? undefined : startIndex + position
}

/** The rendered row that holds the block at an absolute index, or the nearest
 *  rendered row before it, or the first one when none is before it; nothing
 *  while the index lies before the resident window. */
export function rowAtIndex(rows: readonly TranscriptViewRow[], blocks: readonly FrontendOutputBlock[], startIndex: number | null, index: number): string | undefined {
  if (startIndex === null || index < startIndex) return undefined
  const row = rows[rowsThrough(rows, blocks, index - startIndex) - 1] ?? rows.find((candidate) => rowBlockIdentities(candidate).length > 0)
  return row && rowIdentity(row)
}

/** How many of `rows` reach through the one that holds the block at `position` of `blocks`, or through the nearest one
 *  before it. Zero when no row holds that block or an earlier one. */
export function rowsThrough(rows: readonly TranscriptViewRow[], blocks: readonly FrontendOutputBlock[], position: number): number {
  const through = new Map(rows.flatMap((row, index) => rowBlockIdentities(row).map((identity) => [identity, index + 1] as const)))
  for (let at = Math.min(position, blocks.length - 1); at >= 0; at -= 1) {
    const block = blocks[at]
    const count = block && through.get(blockIdentity(block))
    if (count !== undefined) return count
  }
  return 0
}

/** Every key a group answers to: the key it renders under, then each key its
 *  stretch could render under in another window. A person's choice saved under
 *  any of them belongs to this group, so it survives a window that keys the
 *  stretch afresh, such as one a reload opens.
 *  @yields {string} Each key in that order, built only as it is read. */
export function* toolGroupKeys(group: ToolGroup): Generator<string> {
  yield group.id
  yield `toolGroup:${group.opening}`
  for (const id of group.scriptIds) yield `toolGroup:${id}`
  for (const member of group.members) yield `toolGroup:${blockIdentity(member)}`
}

/** The calls a stretch counts, including session messages and skill changes. */
function stretchCalls(stretch: ToolStretch): FrontendToolEntry[] {
  return stretch.members.flatMap((member) => {
    if (member.kind === "tool") return [member]
    if (member.kind === "userMessage") return [messageDisclosureEntry(member, member.from)]
    if (member.watch) return []
    // Skill files belong to the native notice's disclosure, not the turn's project edits.
    const { mutationEvidence: _evidence, ...entry } = reviewNoticeEntry(member)
    return isSkillChangeEntry(entry) ? [entry] : []
  })
}

/** A group is keyed on its stretch's opening block, unless one of its blocks,
 *  scripts included, named a key in `keptKeys`. Each key names a block of its
 *  own group, so keys stay unique when a stretch splits. */
function toolGroupOf(stretch: ToolStretch, keptKeys: ReadonlySet<string>): ToolGroup {
  const members = stretch.members.map(presentBlock)
  const children = stretchCalls(stretch)
  const id = stretchKey(stretch, "toolGroup", keptKeys)
  return { kind: "toolGroup", id, opening: stretch.id, scriptIds: stretch.scriptIds, status: stretch.status, children, members, timestamp: stretch.firstBlock.timestamp, endTimestamp: stretch.endTimestamp }
}

/** The rows the web transcript mounts: the model's rows with each stretch
 *  presented as one group, then the queued messages in place at the tail,
 *  without the `recalled` ones.
 *  A group keeps a key from `keptKeys` while it holds the block that key
 *  names. */
export function presentWebTranscript(model: TranscriptModel, keptKeys: ReadonlySet<string> = new Set(), recalled: ReadonlySet<string> = new Set()): TranscriptView<PresentedWebBlock | ToolGroup> {
  const rows: (PresentedWebBlock | ToolGroup)[] = model.rows.map((row) => row.kind === "toolStretch" ? toolGroupOf(row, keptKeys) : presentBlock(row))
  for (const pending of shownQueuedRows(model.pendingBlocks, recalled)) rows.push(presentBlock(pending))
  return { rows, pendingQuestion: model.pendingQuestion }
}

/** Folds and presents successive windows of one transcript for a web surface.
 *  A group keeps the key it rendered under while it holds the block that key
 *  names. Calls join a stretch at its end as they run and at its start as an
 *  older page lands, and neither may remount the row the reader sees. The
 *  memory holds only the keys of the last frame. Its owner is the resident
 *  session, not the coordinates of a window read. A group that holds the block
 *  `breakAfter` ends there, because something stands below that block. */
export function createWebTranscript() {
  let keys: ReadonlySet<string> = new Set()
  return (blocks: readonly FrontendOutputBlock[], showThinking: boolean | undefined, recalled?: ReadonlySet<string>, breakAfter?: string): TranscriptView<PresentedWebBlock | ToolGroup> => {
    const view = presentWebTranscript(foldTranscript(blocks, showThinking, { startBlockIndex: 0, breakAfter }), keys, recalled)
    const shownKeys = new Set<string>()
    for (const row of view.rows) if (row.kind === "toolGroup") shownKeys.add(row.id)
    keys = shownKeys
    return view
  }
}

