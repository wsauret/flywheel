import type { UserMessageBlock } from "@infra/substrate/events/output-blocks"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import { foldTranscript, stretchKey, type StretchMember, type ToolStretch, type TranscriptWindow } from "../../../protocol/client/chat/transcript/transcript-model.js"
import { messageDisclosureEntry } from "../../../protocol/client/chat/message-sender.js"
import { stretchNoticeEntry } from "../../../protocol/transcript/notice-rows.js"
import type { ToolRenderEntry } from "./tool-entry-helpers.js"

/** Rows mounted and acquired on either side of the viewport before they
 *  enter it: the transcript window mounts its rows by this margin, and a
 *  block that loads content on demand acquires it within the same margin. */
export const OVERSCAN_ROWS = 120

/** Display-only fold of consecutive calls and notices that join a run,
 *  synthesized per frame. TUI-local view vocabulary, not a block: it never
 *  travels the wire, has no durable identity, and its status derives from its
 *  children. Contrast with the agent group, the durable block for a subagent. */
export interface ToolRun {
  readonly kind: "toolRun"
  readonly id: string
  readonly status: ToolRunStatus
  readonly children: readonly ToolRenderEntry[]
  readonly timestamp: number
  /** A later row ends the run even when a call is still active. */
  readonly closed: boolean
}

export type ToolRunStatus = "active" | "paused" | "completed"

/** A reader's choice follows the same group through growth, settlement and remounts. */
export function toolRunDisclosureKey(run: ToolRun): string {
  return `${run.id}#run`
}

/** The renderer's row vocabulary: every durable block plus the display fold. */
export type VisibleBlock = FrontendOutputBlock | ToolRun

declare const presented: unique symbol
export type PresentedTerminalRow = VisibleBlock & { readonly [presented]: true }

/** Whether `next` stands directly under `previous`: two subagents that follow each other read as one list. */
export function joinsSubagentLines(previous: VisibleBlock | undefined, next: VisibleBlock): boolean {
  return isSubagentLine(previous) && isSubagentLine(next)
}

const isSubagentLine = (block: VisibleBlock | undefined): boolean => block?.kind === "agentGroup" && block.containerKind === "subagent"

/** blockIdentity extended over the renderer's row vocabulary: the display fold
 *  keys by its window-stable synthetic id; every durable block keeps the shared
 *  identity so live and derived rows reconcile identically. */
export function visibleBlockIdentity(block: VisibleBlock): string {
  return block.kind === "toolRun" ? `toolRun:${block.id}` : blockIdentity(block)
}

/** Terminal rows retain the shared model's absolute coordinates. */
export interface TerminalTranscript {
  readonly timelineBlocks: readonly PresentedTerminalRow[]
  readonly pendingBlocks: readonly (PresentedTerminalRow & { kind: "userMessage" })[]
  readonly timelineBlockIndices: readonly number[]
  readonly zeroHeightBlockIndices: readonly number[]
}

// Streaming flushes re-present the window every frame while most tool runs are
// unchanged. Reusing the prior run object preserves row identity and avoids
// re-rendering group headers. The cache is keyed by the first child, whose
// identity changes with the run, and field checks invalidate real content or
// status changes. A run lives only as long as that child block.
const toolRunCache = new WeakMap<StretchMember, ToolRun>()
const adapterEntryCache = new WeakMap<FrontendOutputBlock, ToolRenderEntry>()

function sameChildren(a: readonly FrontendToolEntry[], b: readonly FrontendToolEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

function presentMember(member: StretchMember): ToolRenderEntry {
  if (member.kind === "tool") return member
  const cached = adapterEntryCache.get(member)
  if (cached) return cached
  let child: ToolRenderEntry
  if (member.kind === "userMessage") {
    // The transcript owner hydrates images onto the row after it arrives.
    const { images }: Pick<UserMessageBlock, "id" | "images"> = member
    child = {
      ...messageDisclosureEntry(member, member.from), disclosureId: blockIdentity(member),
      ...(images === undefined ? {} : { images }),
    }
  } else {
    child = { ...stretchNoticeEntry(member), disclosureId: blockIdentity(member) }
  }
  adapterEntryCache.set(member, child)
  return child
}

function createToolRun(stretch: ToolStretch, keptKeys: ReadonlySet<string> | undefined): ToolRun {
  const children = stretch.members.map(presentMember)
  const first = stretch.firstBlock
  const status = stretch.status === "interrupted" ? "paused" : stretch.status
  const closed = stretch.endTimestamp !== undefined
  const id = stretchKey(stretch, "tools", keptKeys)
  const cached = toolRunCache.get(first)
  if (cached && cached.id === id && cached.status === status && cached.closed === closed && sameChildren(cached.children, children)) return cached
  const run: ToolRun = { kind: "toolRun", id, status, children, timestamp: first.timestamp, closed }
  toolRunCache.set(first, run)
  return run
}

/** Fold a raw window and adapt each shared group to one terminal row. */
export function terminalTranscript(blocks: readonly FrontendOutputBlock[], showThinking: boolean | undefined, window?: TranscriptWindow & { readonly keptKeys?: ReadonlySet<string> }) {
  const model = foldTranscript(blocks, showThinking, window)
  // SAFETY: the marker records admission through this presenter and adds no runtime fields.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: only presentation admits raw blocks to the renderer.
  const timelineBlocks = model.rows.map(row => row.kind === "toolStretch" ? createToolRun(row, window?.keptKeys) : row) as PresentedTerminalRow[]
  // SAFETY: queued messages pass through the same presentation boundary as timeline rows.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: queued messages are presented in the pinned transcript region.
  const pendingBlocks = model.pendingBlocks as TerminalTranscript["pendingBlocks"]
  return { timelineBlocks, pendingBlocks, timelineBlockIndices: model.sourceBlockIndices, zeroHeightBlockIndices: model.zeroHeightBlockIndices, model }
}
