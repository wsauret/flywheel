/** @jsxImportSource @opentui/solid */

import { StyledText, bold as stBold, fg as stFg, type TextChunk, type TextRenderable } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { chunksWidth, displayWidth, fitChunks, nextGraphemeBoundary, truncateToWidth } from "@tui/terminal/text.js"
import { createEffect, createMemo, For, type JSX } from "solid-js"
import { snippetParts } from "../../../protocol/transcript/search-snippet.js"
import { DETAIL_INDENT, foundExcerpt, formatCompactTimeAgo, pickerRowLastActive, buildDiffStatChunks, stopDetail } from "./picker-helpers.js"
import { MARK_GLYPHS, markColor, type ChatMark } from "../../components/notices/chat-marks.js"
import type { PickerFoundRow, PickerSessionRow, SelectablePickerRow } from "./picker-types.js"

const DELETE_PROMPT = "Press ctrl+d again to delete "
const TITLE_ELLIPSIS = "…"

interface BuildSessionRowChunksInput {
  row: SelectablePickerRow
  theme: TuiTheme
  rowWidth: number
  selected: boolean
  foregroundId?: string
  isWorking: boolean
  /** What the chat holds for the person. The row carries the mark that its
   *  tab carries (PI-INTERACTION-184). */
  mark?: ChatMark
  spinner: string
  now: number
  timeAgoWidth: number
  confirmDeleteSessionId?: string
}

interface SessionPickerRowProps extends BuildSessionRowChunksInput {
  rowIndex: number
  onRowClick: (rowIndex: number) => void
}

/** The styled lines of one row: one for a session, for a chat found by its
 *  messages also the matching words and where it stands, and for a chat that
 *  stopped unread also what it stopped with. */
function buildSessionRowLines(input: BuildSessionRowChunksInput): TextChunk[][] {
  const width = Math.max(0, input.rowWidth)
  if (width === 0) return []
  const fit = (chunks: readonly TextChunk[]) => fitChunks(padChunks(chunks, input.theme, width), width)
  const { row } = input
  const name = row.kind === "corrupt" ? row.sessionId : row.session.title || row.session.shortTitle || row.session.id
  const first = isConfirming(input)
    ? [stFg(input.theme.background)(deletePrompt(name, width))]
    : fit(row.kind === "corrupt" ? corruptRowChunks(input, name) : sessionRowChunks(input, row, name))
  const lines = [first]
  if (row.kind === "found") lines.push(...foundDetailLines(input, row).map(fit))
  const stopped = row.kind === "session" ? row.stopped : undefined
  const detail = stopped ? stopDetail(stopped) : undefined
  if (stopped && detail !== undefined) lines.push(fit([
    stFg(input.theme.textMuted)(DETAIL_INDENT),
    stFg(stopped.ending.kind === "completed" ? input.theme.textMuted : input.theme.error)(detail),
  ]))
  // A row that waits on its delete confirmation is painted in the error
  // colour, so every line of it takes the background colour to stay legible.
  return isConfirming(input) ? lines.map((line) => line.map((chunk) => ({ ...chunk, fg: input.theme.background }))) : lines
}

function deletePrompt(name: string, width: number): string {
  const room = width - displayWidth(DELETE_PROMPT)
  const first = name.slice(0, nextGraphemeBoundary(name, 0))
  const compact = displayWidth(name) > room && displayWidth(first + TITLE_ELLIPSIS) > room
  return titleToWidth((compact ? "ctrl+d delete " : DELETE_PROMPT) + name, width)
}

function isConfirming(input: BuildSessionRowChunksInput): boolean {
  const id = input.row.kind === "corrupt" ? input.row.sessionId : input.row.session.id
  return input.confirmDeleteSessionId === id
}

/** The cursor and, in the column after it, the unread mark. The mark keeps
 *  one column on every row, next to the status dot, so it lines up down the
 *  list and the spinner stays: the row still says that its agent works
 *  (PI-INTERACTION-188). */
function rowPrefix(input: BuildSessionRowChunksInput): TextChunk[] {
  const cursor = (text: string) => input.selected ? stFg(input.theme.primary)(text) : stFg(input.theme.textMuted)(text)
  if (input.mark !== "unread") return [cursor(input.selected ? "> " : "  ")]
  return [cursor(input.selected ? ">" : " "), stFg(markColor(input.theme, "unread"))(MARK_GLYPHS.unread)]
}

export function SessionPickerRow(props: SessionPickerRowProps): JSX.Element {
  const lines = createMemo(() => buildSessionRowLines(props))
  const backgroundColor = createMemo(() => {
    if (isConfirming(props)) return props.theme.error
    return props.selected ? props.theme.backgroundElement : undefined
  })

  const height = createMemo(() => lines().length)
  return (
    <box selectable={false} width={props.rowWidth} height={height()} flexDirection="column" backgroundColor={backgroundColor()} onMouseDown={() => props.onRowClick(props.rowIndex)}>
      <For each={Array.from({ length: height() }, (_, line) => line)}>
        {(line) => <text ref={(el: TextRenderable) => { createEffect(() => { el.content = new StyledText(lines()[line] ?? []) }) }} overflow="hidden" wrapMode="none" />}
      </For>
    </box>
  )
}

function sessionRowChunks(input: BuildSessionRowChunksInput, row: PickerSessionRow | PickerFoundRow, title: string): TextChunk[] {
  const { theme } = input
  const { session } = row
  const leftChunks: TextChunk[] = rowPrefix(input)

  if (input.mark !== undefined && input.mark !== "unread") leftChunks.push(stFg(markColor(theme, input.mark))(`${MARK_GLYPHS[input.mark]} `))
  else if (input.isWorking) leftChunks.push(stBold(stFg(theme.success)(input.spinner + " ")))
  else leftChunks.push(stFg(theme.textMuted)(session.lifecycleState === "active" ? "● " : "  "))

  const current = session.id === input.foregroundId ? "  current" : ""
  const rightChunks = sessionRightChunks(input, row, input.rowWidth - chunksWidth(leftChunks) - current.length)
  const titleWidth = Math.max(0, input.rowWidth - chunksWidth(leftChunks) - chunksWidth(rightChunks) - current.length)
  const titleColor = input.selected ? theme.selectedListItemText : theme.text
  const name = truncateToWidth(title, titleWidth, TITLE_ELLIPSIS)
  const padding = " ".repeat(Math.max(0, titleWidth - displayWidth(name)))
  return [...leftChunks, stFg(titleColor)(name), stFg(theme.textMuted)(current + padding), ...rightChunks]
}

function sessionRightChunks(input: BuildSessionRowChunksInput, row: PickerSessionRow | PickerFoundRow, room: number): TextChunk[] {
  const { theme } = input
  const { session } = row
  const timeLabel = formatCompactTimeAgo(input.now, pickerRowLastActive(row)).padStart(input.timeAgoWidth)
  const time = stFg(theme.textMuted)(timeLabel)
  const gap = stFg(theme.textMuted)("  ")
  if (session.totalsLoading || !session.diffStats) return [gap, time]
  const colors = { success: theme.success, warning: theme.warning, error: theme.error, muted: theme.textMuted }
  const counts = buildDiffStatChunks(session.diffStats, colors)
  if (!counts.length) return [gap, time]
  // Keep room for a wide first letter and the ellipsis, even for a large generated change.
  if (chunksWidth(counts) + timeLabel.length + 4 + 3 <= room) return [gap, ...counts, gap, time]
  const narrow = stFg(theme.textMuted)(" ")
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 })
  return [narrow, ...buildDiffStatChunks(session.diffStats, colors, compact.format), narrow, time]
}


/** The matching words, with the matches marked, and then where the chat stands. */
function foundDetailLines(input: BuildSessionRowChunksInput, row: PickerFoundRow): TextChunk[][] {
  const { theme } = input
  const snippet = snippetParts(row.found.snippet.replace(/\s+/g, " ")).map((part) => part.match ? stBold(stFg(theme.accent)(part.text)) : stFg(theme.textMuted)(part.text))
  const lines = [[stFg(theme.textMuted)(DETAIL_INDENT), ...snippet]]
  const excerpt = foundExcerpt(row, input.rowWidth)
  if (excerpt) lines.push([stFg(theme.textMuted)(DETAIL_INDENT), stFg(theme.textMuted)(excerpt)])
  return lines
}

function corruptRowChunks(input: BuildSessionRowChunksInput, title: string): TextChunk[] {
  const { theme } = input
  const leftChunks: TextChunk[] = [...rowPrefix(input), stFg(theme.error)("! ")]
  const rightChunks: TextChunk[] = [stFg(theme.textMuted)("  "), stFg(theme.error)("unreadable")]
  const titleWidth = Math.max(0, input.rowWidth - chunksWidth(leftChunks) - chunksWidth(rightChunks))
  const titleColor = input.selected ? theme.selectedListItemText : theme.text
  return [...leftChunks, stFg(titleColor)(titleToWidth(title, titleWidth)), ...rightChunks]
}

/** The title in exactly `width` columns: cut with an ellipsis when it is
 *  wider, padded when it is narrower, so the columns after it line up. */
function titleToWidth(title: string, width: number): string {
  const cut = truncateToWidth(title, width, TITLE_ELLIPSIS)
  return cut + " ".repeat(Math.max(0, width - displayWidth(cut)))
}

function padChunks(chunks: readonly TextChunk[], theme: TuiTheme, width: number): TextChunk[] {
  const missing = width - chunksWidth(chunks)
  return missing > 0 ? [...chunks, stFg(theme.text)(" ".repeat(missing))] : [...chunks]
}
