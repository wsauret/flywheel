import { waitingChatsLabel } from "../../../protocol/client/projects/project-data-copy.js"
import { fg as stFg, type RGBA, type TextChunk } from "@opentui/core"
import type { SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import type { ChatTurnEnding } from "../../../protocol/session/chat-settlement-protocol-types.js"
import { displayWidth, graphemes, truncateToWidth } from "../../terminal/text.js"
import type { PickerChatRow, PickerCommandRow, PickerSessionRow } from "./picker-types.js"

export interface DiffStatChunkColors {
  readonly success: RGBA
  readonly warning: RGBA
  readonly error: RGBA
  readonly muted: RGBA
}

export function formatCompactTimeAgo(nowMs: number, thenMs: number): string {
  const elapsedMs = Math.max(0, nowMs - thenMs)
  const minutes = Math.floor(elapsedMs / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const weeks = Math.floor(days / 7)
  const months = Math.floor(days / 30)

  if (minutes < 1) return "1m"
  if (minutes < 60) return `${minutes}m`
  if (hours < 24) return `${hours}h`
  if (days < 7) return `${days}d`
  if (weeks <= 4) return `${weeks}w`
  return `${months}mo`
}

/** A project's name, or the path that tells it from another of its name, in
 *  at most `width` columns. A path that is too wide loses the folders that
 *  the other project also has, and then the text is cut in its middle,
 *  because the names of copies differ at their start or at their end. */
export function projectNameToWidth(name: string, width: number): string {
  if (displayWidth(name) <= width) return name
  const own = /^(?:…?\/)?[^/]+/.exec(name)?.[0] ?? name
  if (displayWidth(own) <= width) return own
  const start = truncateToWidth(own, Math.ceil(width / 2), "…")
  let end = ""
  for (const { segment } of graphemes(own).toReversed()) {
    if (displayWidth(start + segment + end) > width) break
    end = segment + end
  }
  return start + end
}

/** The words of a row that Enter runs. */
export function commandRowText(row: PickerCommandRow): string {
  return commandRowParts(row).map((part) => part.label).join("")
}

/** Keep project names separate from instructions so only names take the preset. */
export function commandRowParts(row: PickerCommandRow): readonly { label: string; colorSlot?: number }[] {
  switch (row.kind) {
    case "new": return [{ label: row.path ?? row.project.label }]
    case "more": return [{ label: `View all ${row.count}` }]
    case "waiting": return [{ label: waitingChatsLabel(row.project) ?? "" }]
    case "search": {
      if (row.projects.length > 2) return [{ label: `Search messages in ${row.projects.length} more projects` }]
      const names = row.projects.flatMap((project, index) => index === 0 ? [project] : [{ label: " and " }, project])
      return [{ label: "Search messages in " }, ...names, { label: " too" }]
    }
  }
}

export function parseSessionIdQuery(query: string, knownIds: ReadonlySet<string>): string | null {
  const trimmed = query.trim()
  return knownIds.has(trimmed) ? trimmed : null
}

export function timeAgoColumnWidth(labels: readonly string[]): number {
  let width = 0
  for (const label of labels) width = Math.max(width, label.length)
  return width
}

/** Nonzero line counts in display order, shared by measurement and painting. */
export function diffLabels(diff: NonNullable<SessionCatalogRow["diffStats"]>, format: (count: number) => string = String) {
  return [
    ...(diff.added ? [{ text: "+" + format(diff.added), tone: "success" as const }] : []),
    ...(diff.modified ? [{ text: "~" + format(diff.modified), tone: "warning" as const }] : []),
    ...(diff.removed ? [{ text: "-" + format(diff.removed), tone: "error" as const }] : []),
  ]
}

export function buildDiffStatChunks(
  diffStats: SessionCatalogRow["diffStats"],
  colors: DiffStatChunkColors,
  format: (count: number) => string = String,
): TextChunk[] {
  if (!diffStats) return []
  return diffLabels(diffStats, format).flatMap(({ text, tone }, index) =>
    [...(index ? [stFg(colors.muted)(" ")] : []), stFg(colors[tone])(text)])
}

/** What the time column says of a chat: how long ago it was last active, or
 *  that its agent works, where no heading says so. */
export function pickerRowTime(row: PickerChatRow, nowMs: number): string {
  return row.kind === "session" && row.namesWork && row.chat.working ? "working" : formatCompactTimeAgo(nowMs, row.lastActiveAt)
}

/** A chat's name in a row and in a toast: its title, or its id when untitled. */
export function chatName({ title, shortTitle, id }: Pick<AccountFeedChat, "title" | "shortTitle" | "id">): string {
  return title || shortTitle || id
}

/** The lines that a chat changed. The catalog of a connected project is newer than the feed. */
export function chatDiffStats({ chat, catalog }: Pick<PickerChatRow, "chat" | "catalog">): AccountFeedChat["diffStats"] {
  return catalog === undefined || catalog.totalsLoading ? chat.diffStats : catalog.diffStats
}

/** What a chat used, as `chatDiffStats` takes it. */
export function chatUsage({ chat, catalog }: Pick<PickerChatRow, "chat" | "catalog">): AccountFeedChat["usage"] {
  return catalog === undefined || catalog.totalsLoading ? chat.usage : catalog
}

type TurnFailureKind = Extract<ChatTurnEnding, { readonly kind: "failed" }>["failure"]

/** The words for each way a run fails, as the person reads them. */
const FAILURE_WORDS = {
  local_persistence_error: "Could not save the session",
  context_overflow: "The conversation is too long for the model",
  output_overflow: "The answer was longer than the model allows",
  api_error: "The model provider returned an error",
  model_unavailable: "The model is not available",
  transient_disconnect: "The connection to the model provider dropped",
  stream_stalled: "The model stopped responding",
  api_overloaded: "The model provider is overloaded",
} as const satisfies { readonly [kind in TurnFailureKind]: string }

/** What a stopped chat stopped with: the first line of its final message,
 *  or the words for its error. None for a final message with no text. */
export function stopDetail(stopped: NonNullable<PickerSessionRow["stopped"]>): string | undefined {
  const { ending } = stopped
  if (ending.kind === "failed") return FAILURE_WORDS[ending.failure]
  if (ending.kind === "refused") return "The model provider refused the conversation"
  return stopped.firstLine || undefined
}
