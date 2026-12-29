import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { waitingChatsLabel } from "../../../protocol/client/projects/project-data-copy.js"
import type { SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import { rowMark, type RowMark } from "../../../protocol/client/session/row-marks.js"
import { displayWidth, graphemes, truncateToWidth } from "../../terminal/text.js"
import type { PickerChatRow, PickerCommandRow } from "./picker-types.js"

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
    case "offer": return [{ label: row.named ? `${ADD_PROJECT_COPY.action} ${row.row.name}` : row.row.name }]
    case "retry": return [{ label: ADD_PROJECT_COPY.retry }]
    case "add": return [{ label: ADD_PROJECT_COPY.action }]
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

/** Nonzero line counts in the session preview, in display order. */
export function diffLabels(diff: NonNullable<SessionCatalogRow["diffStats"]>) {
  return [
    ...(diff.added ? [{ text: "+" + diff.added, tone: "success" as const }] : []),
    ...(diff.modified ? [{ text: "~" + diff.modified, tone: "warning" as const }] : []),
    ...(diff.removed ? [{ text: "-" + diff.removed, tone: "error" as const }] : []),
  ]
}

/** The mark of a row by the rule that every client shares. */
export function pickerRowMark(row: PickerChatRow): RowMark | undefined {
  const { chat } = row
  return rowMark({ question: chat.question !== undefined, stopped: chat.stopped, error: chat.error === true, working: chat.working, pinned: row.pinned === true })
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
