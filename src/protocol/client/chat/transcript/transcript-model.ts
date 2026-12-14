import type { FrontendMessageSender, FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import type { StatusView } from "../../../session/status-protocol-types.js"
import { foldReadRuns, toolGroupSummaryParts, toolRunCategoryFor } from "./tool-run-category.js"
import { isStretchNotice, startsToolStretch, type StretchNotice } from "../../../transcript/notice-rows.js"

type FrontendUserMessageBlock = Extract<FrontendOutputBlock, { kind: "userMessage" }>

/** Visual activity includes managed work after its launching call completes.
 * Process membership comes from live status, never the saved background flag.
 * Only a shell command is ever held, so a held call offers Detach whatever its name. */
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
function runEnd(members: readonly StretchMember[], closedAt: number): number {
  let end = closedAt
  for (const member of members) if (member.kind === "tool" && member.endedAt !== undefined && member.endedAt > end) end = member.endedAt
  return end
}

type CommandMessage = FrontendUserMessageBlock & { readonly from: FrontendMessageSender }

/** A call, compact session message or notice under a counting heading. */
export type StretchMember = FrontendToolEntry | CommandMessage | StretchNotice

/** Saved booleans keep their original meaning: all calls or closed. */
export type ToolGroupChoice = boolean | "preview"

const PREVIEW_ROWS = 4

interface GroupOptions {
  readonly closed: boolean
  readonly tailCanGrow: boolean
  readonly processStatus?: Parameters<typeof toolProcess>[0]
  readonly choice?: ToolGroupChoice | undefined
}

/** Bind a group's native members or tool-row adapters once. The returned
 *  selector follows live process and disclosure changes without merging
 *  reads again. A preview choice keeps a finished group open in full. */
export function toolGroupView<Member extends StretchMember>(members: readonly Member[]) {
  const summary = toolGroupSummaryParts(members)
  const outcomes: string[] = []
  if (summary.failed) outcomes.push(`${summary.failed} failed`)
  if (summary.interrupted) outcomes.push(`${summary.interrupted} interrupted`)
  const tally = { ...summary, outcome: outcomes.length ? `(${outcomes.join(", ")})` : "" }
  const ids = new Set<string>()
  let running = false
  for (const member of members) {
    if (member.kind !== "tool") continue
    ids.add(member.id)
    running ||= member.status === "pending" || member.status === "streaming"
  }
  const compactPreview = () => {
    const compact = foldReadRuns(members)
    const overflow = compact.length > PREVIEW_ROWS
    return { overflow, rows: overflow ? compact.slice(-PREVIEW_ROWS) : compact }
  }
  let recent: ReturnType<typeof compactPreview> | undefined
  return ({ closed, tailCanGrow, processStatus, choice }: GroupOptions) => {
    const active = running || processStatus?.activeForegroundBashToolCallIds.some(id => ids.has(id)) === true
      || processStatus?.activeBackgroundCommands.some(command => ids.has(command.toolUseId)) === true
    const canPreview = active || (!closed && tailCanGrow)
    if (choice === false || (!canPreview && choice === undefined)) {
      return { tally, active, canPreview, mode: "collapsed", full: false, canToggle: false, overflow: false, rows: [] } as const
    }
    if (!canPreview) return { tally, active, canPreview, mode: "expanded", full: true, canToggle: false, overflow: false, rows: members } as const
    recent ??= compactPreview()
    const { overflow, rows } = recent
    const canToggle = rows.length !== members.length
    if (choice === true) return { tally, active, canPreview, mode: "expanded", full: true, canToggle, overflow, rows: members } as const
    return { tally, active, canPreview, mode: "preview", full: !canToggle, canToggle, overflow, rows } as const
  }
}

/** One group on every client. A boundary sets its end to the later of the
 *  boundary and the last command's finish. A tail group has no end yet. */
export interface ToolStretch {
  readonly kind: "toolStretch"
  /** The identity of the call, script, or session message that opened the stretch. */
  readonly id: string
  readonly members: readonly StretchMember[]
  /** The identities of the scripts whose calls the stretch holds. A script
   *  renders nowhere, yet it belongs to the stretch: a viewer that keyed a
   *  row on one finds it here after an older call opens the stretch. */
  readonly scriptIds: readonly string[]
  /** Absolute block index of each member, parallel to `members`. */
  readonly memberBlockIndices: readonly number[]
  readonly status: "active" | "interrupted" | "completed"
  /** The first displayed member, or the interrupted script if it made no calls. */
  readonly firstBlock: StretchMember
  readonly endTimestamp?: number
}

/** A standalone block or one counted group of routine work. */
type TranscriptRow = FrontendOutputBlock | ToolStretch

/** A prepend keeps the rendered group key while the group still holds the
 *  block it names. After a split only one part can retain that key. */
export function stretchKey(stretch: ToolStretch, prefix: string, kept: ReadonlySet<string> | undefined): string {
  const opening = `${prefix}:${stretch.id}`
  if (!kept?.size || kept.has(opening)) return opening
  for (const id of stretch.scriptIds) {
    const key = `${prefix}:${id}`
    if (kept.has(key)) return key
  }
  for (const member of stretch.members) {
    const key = `${prefix}:${blockIdentity(member)}`
    if (kept.has(key)) return key
  }
  return opening
}

/** A prefix and suffix fold as the whole when cut after a closing block. */
export interface TranscriptWindow {
  readonly startBlockIndex: number
}

const WHOLE_TRANSCRIPT: TranscriptWindow = { startBlockIndex: 0 }

export interface TranscriptModel {
  readonly rows: readonly TranscriptRow[]
  /** Absolute index of the first block each row represents, parallel to `rows`. */
  readonly sourceBlockIndices: readonly number[]
  /** Every absolute index without a row of its own, including absorbed members. */
  readonly zeroHeightBlockIndices: readonly number[]
  /** Undelivered messages from the person or direct parent. */
  readonly pendingBlocks: readonly FrontendUserMessageBlock[]
  /** A prompt-only question prevents its explanation from folding as an answer. */
  readonly pendingQuestion: boolean
}

/** A safe seam for cached windows. A hidden thought never breaks a group. */
export function closesToolStretch(block: FrontendOutputBlock, showThinking?: boolean): boolean {
  if (block.kind === "tool") return toolRunCategoryFor(block) === null
  if (block.kind === "thinking") return showThinking === true
  if (isStretchNotice(block)) return false
  if (block.kind === "userMessage" && (block.pending || isCommandMessage(block))) return false
  return true
}

/** A compact session message joins tool work even before the recipient reads it. */
export function isCommandMessage(block: FrontendOutputBlock): block is CommandMessage {
  return block.kind === "userMessage" && block.from !== undefined && block.from.relation !== "parent"
}

/** A contract lookup has the same name as a script but is an ordinary search. */
function isScriptCarrier(member: StretchMember): boolean {
  return member.kind === "tool" && member.name === "code" && member.action !== "search"
}

function stretchStatus(members: readonly StretchMember[], scriptInterrupted: boolean): ToolStretch["status"] {
  let interrupted = scriptInterrupted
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
    && toolRunCategoryFor(block) !== null
}

interface OpenStretch {
  readonly id: string
  readonly members: StretchMember[]
  readonly scriptIds: string[]
  readonly indices: number[]
  interruption?: { readonly block: FrontendToolEntry; readonly index: number }
}

/** Fold one window into the ordered rows, queued messages and absolute block
 *  coordinates shared by all viewers. Only explicit dividers are rows. */
export function foldTranscript(blocks: readonly FrontendOutputBlock[], showThinking: boolean | undefined, window: TranscriptWindow = WHOLE_TRANSCRIPT): TranscriptModel {
  const rows: TranscriptRow[] = []
  const sourceBlockIndices: number[] = []
  const zeroHeightBlockIndices: number[] = []
  const pendingBlocks: FrontendUserMessageBlock[] = []
  let pendingQuestion = false

  const pushRow = (row: TranscriptRow, sourceBlockIndex: number): void => {
    rows.push(row)
    sourceBlockIndices.push(sourceBlockIndex)
  }

  // Assigned inside the helpers below, so the loop reads it through one too:
  // a direct read would be narrowed to the initial null.
  let open: OpenStretch | null = null
  const current = (): OpenStretch | null => open
  const openStretch = (anchor: FrontendOutputBlock): OpenStretch => {
    open ??= { id: blockIdentity(anchor), members: [], scriptIds: [], indices: [] }
    return open
  }
  const addMember = (member: StretchMember, index: number): void => {
    const stretch = openStretch(member)
    if (stretch.members.length > 0) zeroHeightBlockIndices.push(index)
    stretch.members.push(member)
    stretch.indices.push(index)
  }
  const closeStretch = (endTimestamp: number | undefined): void => {
    if (open === null) return
    const { id, members, scriptIds, indices, interruption } = open
    open = null
    const firstBlock = members[0] ?? interruption?.block
    const firstIndex = indices[0] ?? interruption?.index
    // A settled script that made no calls opened a stretch and left nothing in it.
    if (firstBlock === undefined || firstIndex === undefined) return
    if (interruption && members.length > 0) zeroHeightBlockIndices.push(interruption.index)
    pushRow({
      kind: "toolStretch",
      id,
      members,
      scriptIds,
      memberBlockIndices: indices,
      status: stretchStatus(members, interruption !== undefined),
      firstBlock,
      ...(endTimestamp === undefined ? {} : { endTimestamp: runEnd(members, endTimestamp) }),
    }, firstIndex)
  }

  for (const [i, block] of blocks.entries()) {
    const index = window.startBlockIndex + i
    if (block.kind === "thinking" && !showThinking) { zeroHeightBlockIndices.push(index); continue }
    if (isStretchNotice(block)) {
      // A linked delivery updates the original command, even across pages.
      if (block.watch?.toolUseId !== undefined) { zeroHeightBlockIndices.push(index); continue }
      if (!current()?.members.length && !startsToolStretch(block)) {
        closeStretch(block.timestamp)
        pushRow(block, index)
      } else addMember(block, index)
      continue
    }
    if (isCommandMessage(block)) {
      addMember(block, index)
      continue
    }
    if (block.kind === "userMessage" && block.pending) {
      pendingBlocks.push(block)
      zeroHeightBlockIndices.push(index)
      continue
    }
    if (block.kind === "tool" && !closesToolStretch(block)) {
      if (isScriptCarrier(block)) {
        const stretch = openStretch(block)
        stretch.scriptIds.push(blockIdentity(block))
        if (block.status === "interrupted" && !stretch.interruption) stretch.interruption = { block, index }
        else zeroHeightBlockIndices.push(index)
        continue
      }
      if (awaitsCommandText(block)) { zeroHeightBlockIndices.push(index); continue }
      addMember(block, index)
      continue
    }
    closeStretch(block.timestamp)
    // The provisional Ask User call becomes the question at the same index.
    if ((block.kind === "question" && block.answers === undefined && block.cancelled !== true)
      || (block.kind === "tool" && block.action === "ask_user" && (block.status === "streaming" || block.status === "pending"))) {
      pendingQuestion = true
      zeroHeightBlockIndices.push(index)
      continue
    }
    pushRow(block, index)
  }
  closeStretch(undefined)

  return {
    rows,
    sourceBlockIndices,
    zeroHeightBlockIndices: zeroHeightBlockIndices.sort((a, b) => a - b),
    pendingBlocks,
    pendingQuestion,
  }
}
