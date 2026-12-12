import { isAgentInFlight, TOOL_PREVIEW_LINE_LIMIT, WATCH_TRUNCATED, type SystemWatch } from "../../../../infra/substrate/events/output-blocks.js"
import type { FrontendMessageSender, FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import type { StatusView } from "../../../session/status-protocol-types.js"
import { toolRunCategoryFor } from "./tool-run-category.js"
import { isReviewNotice, type ReviewNoticeBlock } from "../../../transcript/review-notice.js"

/** The transcript model every viewer shows. One fold over a window of blocks
 *  decides what is a row, in what order, which blocks render on no client,
 *  where a divider falls, and which messages are still queued. The
 *  terminal and the web client differ only in how they present a row: the
 *  terminal splits a stretch of tool work into counted runs at each edit,
 *  Ask User, or visible thought and pins queued messages under the timeline;
 *  the web shows one counted heading per stretch and keeps queued messages in
 *  place. Neither client decides content, so a transcript reads the same
 *  wherever it is opened. */

type FrontendThinkingBlock = Extract<FrontendOutputBlock, { kind: "thinking" }>
type FrontendUserMessageBlock = Extract<FrontendOutputBlock, { kind: "userMessage" }>

/** What every client shows of a watch row (PI-AGENT-159). Every row has a
 *  label line, and an end row says how the watch ended as `ending`, on a line
 *  of its own.
 *
 *  A watch with a summary heads its row with the summary as `label` and
 *  `counts` after it: for an event, its count of new lines, without the
 *  marker of a cut. A client keeps `counts` whole on the label line and
 *  shortens only the summary, so the label stays one line. The lines show
 *  only when the person opens the label, which `labelDiscloses` says.
 *
 *  A watch without one, as every notice committed before summaries existed,
 *  has a label that says whether the row is an event or the end of the
 *  watch and names the command, and shows the command's lines, at most
 *  TOOL_PREVIEW_LINE_LIMIT of them until the person opens the rest, as a
 *  command's output shows.
 *
 *  Both count the events dropped before the row. `hidden` counts the lines
 *  left out behind a "more lines" disclosure, and `expandable` says whether a
 *  disclosure exists. */
export function watchRowView(row: { readonly watch: SystemWatch; readonly message: string }, open: boolean) {
  const { watch } = row
  const all = row.message.split("\n")
  const lines = watch.kind === "end" ? all.slice(1) : all
  const ending = watch.kind === "end" ? all[0] : undefined
  const dropped = watch.dropped ? `${watch.dropped} dropped` : undefined
  if (watch.summary !== undefined) {
    const count = lines.at(-1) === WATCH_TRUNCATED ? lines.length - 1 : lines.length
    const counts = [watch.kind === "event" ? `${count} new ${count === 1 ? "line" : "lines"}` : undefined, dropped].filter((part) => part !== undefined)
    return { label: watch.summary, counts: counts.length > 0 ? counts.join(" · ") : undefined, ending, lines: open ? lines : [], hidden: 0, expandable: lines.length > 0, labelDiscloses: true }
  }
  const shown = open ? lines : lines.slice(0, TOOL_PREVIEW_LINE_LIMIT)
  return {
    label: `${watch.kind === "end" ? "watch ended" : "watch"} · ${watch.description}${dropped === undefined ? "" : ` · ${dropped}`}`,
    counts: undefined,
    ending,
    lines: shown,
    hidden: lines.length - shown.length,
    expandable: lines.length > TOOL_PREVIEW_LINE_LIMIT,
    labelDiscloses: false,
  }
}

/** Visual activity includes managed work after its launching call completes.
 * Process membership comes from live status, never the saved background flag.
 * This does not change the transcript fold or its narration dividers. Only a
 * shell command is ever held, so a held call offers Detach whatever its name. */
export function toolActivity(
  entry: Pick<FrontendToolEntry, "status">,
  process: { readonly held: boolean; readonly managed: boolean },
) {
  const control = process.held ? "detach" : process.managed ? "stop" : undefined
  return { active: entry.status === "pending" || entry.status === "streaming" || control !== undefined, control } as const
}

/** The part of a session's live status that a transcript row reads: which
 *  shell calls the foreground holds, which commands the background manages,
 *  and which of them wait for processor time. */
export type ProcessStatus = Pick<StatusView, "activeBackgroundCommands" | "activeForegroundBashToolCallIds" | "processorHeldToolCallIds">

/** Whether the foreground holds the command of one call or the background
 *  manages it, read from its session's live status. Every client asks here,
 *  so a row shows the same activity and control wherever it is open. It is a
 *  plain read: a caller in a reactive scope tracks the status, and a caller
 *  outside one, such as a pointer handler, leaves nothing behind. */
export function toolProcess(
  status: Pick<ProcessStatus, "activeBackgroundCommands" | "activeForegroundBashToolCallIds"> | undefined,
  toolUseId: string | undefined,
) {
  if (status === undefined || toolUseId === undefined) return { held: false, managed: false }
  return {
    held: status.activeForegroundBashToolCallIds.includes(toolUseId),
    managed: status.activeBackgroundCommands.some((command) => command.toolUseId === toolUseId),
  }
}

/** The note on the row of a command that waits for processor time. */
export const PROCESSOR_WAIT_NOTE = "Waiting for CPU"

/** Whether a row shows that its command waits for processor time
 *  (PI-AGENT-052). Processor admission can hold a foreground or a background
 *  shell command. A held command is still running work, so the hold adds the
 *  note and changes nothing else: the row keeps its running marker and its
 *  control. A row that has stopped running never shows the note, even when
 *  the status has not yet dropped its id. */
export function waitsForProcessor(activity: { readonly active: boolean }, processorHeld: boolean): boolean {
  return activity.active && processorHeld
}

/** When a run of members ends, given when the block that closed it starts:
 *  then, or later when a member's work outlived its call, such as a
 *  background command that ran on after the agent replied. A run that
 *  nothing closed has no end yet, because more work can still join it. */
export function runEnd(members: readonly StretchMember[], closedAt: number | undefined): number | undefined {
  if (closedAt === undefined) return undefined
  let end = closedAt
  for (const member of members) if (member.kind === "tool" && member.endedAt !== undefined && member.endedAt > end) end = member.endedAt
  return end
}

type CommandMessage = FrontendUserMessageBlock & { readonly from: FrontendMessageSender }

/** A call, a session message, a visible thought, or a learning review's
 *  notice inside command activity. */
export type StretchMember = FrontendToolEntry | FrontendThinkingBlock | CommandMessage | ReviewNoticeBlock

/** Consecutive tool work between two things the agent said or was told. A
 *  visible thought or a learning review's notice between calls rides inside
 *  the stretch; any other notice, an assistant
 *  message, a subagent, a question, or a delivered human or parent message ends it and
 *  stamps `endTimestamp`. A script the agent ran through the code tool is
 *  never a member: its calls are, and an interrupted script trails them as a
 *  carrier so the run reads as interrupted. */
export interface ToolStretch {
  readonly kind: "toolStretch"
  /** The identity of the block that opened the stretch, a call or a script. */
  readonly id: string
  readonly members: readonly StretchMember[]
  /** The identities of the scripts whose calls the stretch holds. A script
   *  renders nowhere, yet it belongs to the stretch: a viewer that keyed a
   *  row on one finds it here after an older call opens the stretch. */
  readonly scriptIds: readonly string[]
  /** Absolute block index of each member, parallel to `members`. */
  readonly memberBlockIndices: readonly number[]
  readonly status: "active" | "interrupted" | "completed"
  readonly timestamp: number
  readonly endTimestamp?: number
}

/** A row of the transcript: any block that is not a call, or a stretch of calls. */
export type TranscriptRow = Exclude<FrontendOutputBlock, FrontendToolEntry> | ToolStretch

/** Where a window sits inside the absolute transcript. A slice hands in the
 *  row just before it, so a prefix fold followed by a suffix fold equals one
 *  fold of the whole, as long as the seam sits after a block that closes a
 *  stretch. */
export interface TranscriptWindow {
  readonly startBlockIndex: number
  readonly predecessorRow: TranscriptRow | null
}

const WHOLE_TRANSCRIPT: TranscriptWindow = { startBlockIndex: 0, predecessorRow: null }

export interface TranscriptModel {
  readonly rows: readonly TranscriptRow[]
  /** Absolute index of the first block each row represents, parallel to `rows`. */
  readonly sourceBlockIndices: readonly number[]
  /** Whether a divider renders before each row, parallel to `rows`. */
  readonly boundaryBefore: readonly boolean[]
  /** Blocks no client renders as a row: hidden thoughts, settled scripts,
   *  queued messages, and a shell call whose command text has not arrived. */
  readonly zeroHeightBlockIndices: readonly number[]
  /** Messages the person sent that the runtime has not delivered yet. */
  readonly pendingBlocks: readonly FrontendUserMessageBlock[]
}

/** A block that closes an open stretch. Thoughts and review notices never do:
 *  a visible thought and a notice ride inside the stretch and a hidden thought
 *  is not there; the seam between two slices must therefore fall after one of
 *  these. */
export function closesToolStretch(block: FrontendOutputBlock): boolean {
  if (block.kind === "tool" || block.kind === "thinking" || isReviewNotice(block)) return false
  if (block.kind === "userMessage" && (block.pending || isCommandMessage(block))) return false
  return true
}

function isCommandMessage(block: FrontendOutputBlock): block is CommandMessage {
  return block.kind === "userMessage" && block.from !== undefined && block.from.relation !== "parent"
}

/** Finalized tool work that narration can resume after: a settled stretch
 *  whose last member other than a message or a notice is a call, or a
 *  settled subagent. A stretch that ends in a visible thought is not, so the
 *  narration that follows the thought starts no new step. */
function narrationResumesAfter(row: TranscriptRow): boolean {
  if (row.kind === "toolStretch") return row.status !== "active" && row.members.findLast(member => member.kind !== "userMessage" && member.kind !== "system")?.kind === "tool"
  if (row.kind === "agentGroup") return !isAgentInFlight(row.status)
  return false
}

function stretchStatus(members: readonly StretchMember[]): ToolStretch["status"] {
  let interrupted = false
  for (const member of members) {
    if (member.kind !== "tool") continue
    if (member.status === "pending" || member.status === "streaming") return "active"
    if (member.status === "interrupted") interrupted = true
  }
  return interrupted ? "interrupted" : "completed"
}

/** A shell call shows once its summary or its command text has arrived, also
 *  when it continues a run of shell calls. A streaming row carries its summary
 *  only once the call's shape is known, so a row first shows in the shape it
 *  keeps: a call that turns out to mutate never joins a run and leaves it. */
function awaitsCommandText(block: FrontendToolEntry): boolean {
  return block.action === "shell_exec" && block.status === "streaming" && block.presentation.detail === "" && block.presentation.summary === undefined
    && toolRunCategoryFor(block) === "exec"
}

interface OpenStretch {
  readonly id: string
  readonly members: StretchMember[]
  readonly scriptIds: string[]
  readonly indices: number[]
}

export function foldTranscript(blocks: readonly FrontendOutputBlock[], showThinking: boolean | undefined, window: TranscriptWindow = WHOLE_TRANSCRIPT): TranscriptModel {
  const rows: TranscriptRow[] = []
  const sourceBlockIndices: number[] = []
  const boundaryBefore: boolean[] = []
  const zeroHeightBlockIndices: number[] = []
  const pendingBlocks: FrontendUserMessageBlock[] = []
  let prior = window.predecessorRow

  const pushRow = (row: TranscriptRow, sourceBlockIndex: number): void => {
    rows.push(row)
    sourceBlockIndices.push(sourceBlockIndex)
    boundaryBefore.push(prior !== null && row.kind === "text" && narrationResumesAfter(prior))
    prior = row
  }

  // Assigned inside the helpers below, so the loop reads it through one too:
  // a direct read would be narrowed to the initial null.
  let open: OpenStretch | null = null
  const current = (): OpenStretch | null => open
  const openStretch = (anchor: FrontendOutputBlock): OpenStretch => {
    open ??= { id: blockIdentity(anchor), members: [], scriptIds: [], indices: [] }
    return open
  }
  const closeStretch = (endTimestamp: number | undefined): void => {
    if (open === null) return
    const { id, members, scriptIds, indices } = open
    open = null
    const first = members[0]
    const firstIndex = indices[0]
    // A settled script that made no calls opened a stretch and left nothing in it.
    if (first === undefined || firstIndex === undefined) return
    pushRow({
      kind: "toolStretch",
      id,
      members,
      scriptIds,
      memberBlockIndices: indices,
      status: stretchStatus(members),
      timestamp: first.timestamp,
      ...(endTimestamp === undefined ? {} : { endTimestamp }),
    }, firstIndex)
  }

  // The interrupted script's carrier trails the calls its execution produced:
  // the block order is materialization order, so the script lands before its
  // calls, and the carrier waits for the next script, a thought, a closing
  // block, or the end of the window.
  let carrier: { readonly block: FrontendToolEntry; readonly index: number } | null = null
  const flushCarrier = (): void => {
    if (carrier === null) return
    const { block, index } = carrier
    carrier = null
    const stretch = openStretch(block)
    stretch.members.push(block)
    stretch.indices.push(index)
  }

  for (const [i, block] of blocks.entries()) {
    const index = window.startBlockIndex + i
    if (block.kind === "userMessage" && block.pending) {
      pendingBlocks.push(block)
      zeroHeightBlockIndices.push(index)
      continue
    }
    if (block.kind === "thinking" && !showThinking) { zeroHeightBlockIndices.push(index); continue }
    if (block.kind === "thinking" || isReviewNotice(block)) {
      flushCarrier()
      // A thought or a review notice before any call is its own row; one inside
      // tool work rides with the stretch, since only what the agent says or is
      // told ends it.
      const stretch = current()
      if (stretch === null) { pushRow(block, index); continue }
      stretch.members.push(block)
      stretch.indices.push(index)
      continue
    }
    if (isCommandMessage(block)) {
      flushCarrier()
      const stretch = openStretch(block)
      stretch.members.push(block)
      stretch.indices.push(index)
      continue
    }
    if (block.kind === "tool") {
      if (block.name === "code") {
        flushCarrier()
        openStretch(block).scriptIds.push(blockIdentity(block))
        if (block.status === "interrupted") carrier = { block, index }
        else zeroHeightBlockIndices.push(index)
        continue
      }
      if (awaitsCommandText(block)) { zeroHeightBlockIndices.push(index); continue }
      const stretch = openStretch(block)
      stretch.members.push(block)
      stretch.indices.push(index)
      continue
    }
    flushCarrier()
    closeStretch(block.timestamp)
    pushRow(block, index)
  }
  flushCarrier()
  closeStretch(undefined)

  return {
    rows,
    sourceBlockIndices,
    boundaryBefore,
    zeroHeightBlockIndices: zeroHeightBlockIndices.sort((a, b) => a - b),
    pendingBlocks,
  }
}
