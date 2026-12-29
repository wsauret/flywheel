/** @jsxImportSource @opentui/solid */

import { StyledText, bg as stBg, bold as stBold, fg as stFg, type RGBA, type TextChunk, type TextRenderable } from "@opentui/core"
import { projectColor } from "@tui/context/theme/project-color.js"
import { blendToward } from "@tui/context/theme/color-contrast.js"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { chunksWidth, displayWidth, fitChunks, nextGraphemeBoundary, truncateToWidth, wrapToWidth } from "@tui/terminal/text.js"
import { createEffect, createMemo, For, type JSX } from "solid-js"
import { contrastRatio, correctContrast, TEXT_MINIMUM_CONTRAST } from "../../../protocol/settings/color-contrast.js"
import { excerptRepeatsSnippet, snippetParts } from "../../../protocol/transcript/search-snippet.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import { buildDiffStatChunks, chatDiffStats, chatName, commandRowParts, commandRowText, diffLabels, pickerRowTime, projectNameToWidth, stopDetail } from "./picker-helpers.js"
import { hitsLabel } from "../../terminal/content-hit.js"
import { MARK_GLYPHS, markColor, type ChatMark } from "../../components/notices/chat-marks.js"
import type { PickerChatRow, PickerCommandRow, PickerCorruptRow, PickerRow, SelectablePickerRow } from "./picker-types.js"

export const NEW_SESSION_LABEL = "+ New"
const COLOR_LABEL = "Color"
const COMPACT_COLOR_LABEL = "◆"
const REMOVE_LABEL = "Remove from list"
const COMPACT_REMOVE_LABEL = "Remove"
const ACTION_GAP = "  "
const DELETE_PROMPT = "Press ctrl+d again to delete "
const compactCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 })
const TITLE_ELLIPSIS = "…"
const DIFF_DIMMING = 0.15
/** The columns before a title: the cursor, the unread mark, the status dot, and a space. */
const TITLE_INDENT = "    "
/** Between the facts of a chat on a line of their own, and beside its title. */
const UNDER_SEPARATOR = " · "
const BESIDE_SEPARATOR = "  "

/** How the list lays out its rows. Every line count comes from these alone,
 *  so the cursor or a delete never changes the height of a row. */
export interface PickerRowLayout {
  readonly rowWidth: number
  /** Whether a chat's facts stand beside its title when both fit in the line. */
  readonly factsBeside: boolean
  /** The identity of the row of the chat in front. */
  readonly frontRow?: string
  readonly now: number
  readonly timeAgoWidth: number
}

/** A row in a layout: the lines that it takes, and the measured parts of a chat. */
export interface MeasuredPickerRow<Row extends PickerRow = PickerRow> {
  readonly row: Row
  readonly layout: PickerRowLayout
  readonly lines: number
  readonly heading?: { readonly name: string; readonly color: string; readonly remove: string; readonly beside: string; readonly below: readonly string[] }
  readonly chat?: MeasuredChat
}

interface MeasuredChat {
  readonly name: string
  /** The columns that a line of the title has. */
  readonly room: number
  readonly title: readonly string[]
  readonly detail: string | undefined
  readonly facts: readonly ChatFact[]
  /** Whether the facts stand beside the title. */
  readonly beside: boolean
}

interface BuildSessionRowChunksInput {
  measured: MeasuredPickerRow<SelectablePickerRow>
  theme: TuiTheme
  selected: boolean
  isWorking: boolean
  spinner: string
  /** What the chat holds for the person. The row carries the mark that its
   *  tab carries (PI-INTERACTION-184). */
  mark?: ChatMark
  /** Whether the delete of this row waits on a second press. */
  confirming?: boolean
  /** Whether the row was deleted and waits to leave the list. */
  deleting?: boolean
}

interface SessionPickerRowProps extends BuildSessionRowChunksInput {
  rowIndex: number
  onRowClick: (rowIndex: number, start?: boolean) => void
}

/** What a row says of its chat, in reading order. The time stands last. */
type ChatFact =
  | { readonly kind: "current" | "time"; readonly text: string }
  | { readonly kind: "project"; readonly text: string; readonly slot: number | undefined }
  | { readonly kind: "diff"; readonly text: string; readonly format: (count: number) => string; readonly diff: NonNullable<AccountFeedChat["diffStats"]> }

function chatFacts(row: PickerChatRow, { frontRow, now, rowWidth }: PickerRowLayout): readonly ChatFact[] {
  const diff = chatDiffStats(row)
  const others: ChatFact[] = []
  const time: ChatFact = { kind: "time", text: pickerRowTime(row, now) }
  if (row.id === frontRow) others.push({ kind: "current", text: "current" })
  if (diff && diff.added + diff.modified + diff.removed > 0) {
    const labels = (format: (count: number) => string) => diffLabels(diff, format).map(label => label.text).join(" ")
    const full = labels(String)
    const taken = TITLE_INDENT.length + (others.length ? "current".length + UNDER_SEPARATOR.length : 0)
      + (row.projectName ? 1 + UNDER_SEPARATOR.length : 0) + UNDER_SEPARATOR.length + time.text.length
    const compact = taken + full.length > rowWidth
    others.push({ kind: "diff", text: compact ? labels(compactCount.format) : full, diff, format: compact ? compactCount.format : String })
  }
  if (row.projectName === undefined) return [...others, time]
  const taken = [...others, time].reduce((sum, { text }) => sum + displayWidth(text) + UNDER_SEPARATOR.length, TITLE_INDENT.length)
  return [...others, { kind: "project", slot: row.project.colorSlot, text: projectNameToWidth(row.projectName, Math.max(1, rowWidth - taken)) }, time]
}

/** Where the title and the facts of a chat stand. The title is never cut
 *  (PI-INTERACTION-282): it goes on in the next line. */
function measureChat(row: PickerChatRow, layout: PickerRowLayout, before: MeasuredChat | undefined): MeasuredChat {
  const room = layout.rowWidth - TITLE_INDENT.length
  const name = chatName(row.chat)
  const facts = chatFacts(row, layout)
  const besideWidth = facts.reduce((sum, fact) => sum + BESIDE_SEPARATOR.length + (fact.kind === "time" ? Math.max(layout.timeAgoWidth, displayWidth(fact.text)) : displayWidth(fact.text)), 1)
  const beside = layout.factsBeside && displayWidth(name) + besideWidth <= room
  const wrapped = before !== undefined && !before.beside && before.name === name && before.room === room ? before.title : undefined
  let detail: string | undefined
  if (row.kind === "found") {
    const excerpt = row.found.excerpt?.text.replace(/\s+/g, " ").trim()
    if (excerpt && !excerptRepeatsSnippet(row.found.snippet, excerpt, line => displayWidth(line) <= room)) detail = excerpt
  } else if (row.stopped) detail = stopDetail(row.stopped)
  return { name, room, detail, title: beside ? [name] : wrapped ?? wrapToWidth(name, room), facts, beside }
}

/** Measures a row: its title, its facts, and what the search found in it or
 *  what the chat stopped with. `before` is the last measure of the same row.
 *  It stands while the row and the layout do, and its title stands while the
 *  name and the width do, because to wrap a title is the costly part. */
export function measurePickerRow<Row extends PickerRow>(row: Row, layout: PickerRowLayout, before?: MeasuredPickerRow): MeasuredPickerRow<Row>
export function measurePickerRow(row: PickerRow, layout: PickerRowLayout, before?: MeasuredPickerRow): MeasuredPickerRow {
  if (before?.row === row && before.layout === layout) return before
  if (row.kind === "new") {
    const available = layout.rowWidth - 2 - NEW_SESSION_LABEL.length - 2
    const title = commandRowText(row)
    // Prefer the short action over cutting the name. On the smallest screens keep New and the footer shortcut.
    const actionRoom = available - ACTION_GAP.length
    let remove = ""
    if (row.remove && actionRoom >= COMPACT_REMOVE_LABEL.length + 4) {
      remove = displayWidth(title) + REMOVE_LABEL.length <= actionRoom ? REMOVE_LABEL : COMPACT_REMOVE_LABEL
    }
    const room = Math.max(1, remove ? actionRoom - remove.length : available)
    const name = projectNameToWidth(title, room)
    const state = row.state ? `  ${row.state}` : ""
    const beside = displayWidth(name + state) <= room
    const below = beside ? [] : wrapToWidth(state.trim(), Math.max(1, layout.rowWidth - 3))
    // Use only spare columns. Neither the name nor the other actions give up space.
    const spare = room - displayWidth(name + (beside ? state : ""))
    const fitsColor = spare >= COLOR_LABEL.length + ACTION_GAP.length
    const fitsCompact = spare >= displayWidth(COMPACT_COLOR_LABEL) + 1
    const color = row.color && fitsCompact ? (fitsColor ? COLOR_LABEL : COMPACT_COLOR_LABEL) : ""
    return { row, layout, lines: 1 + below.length, heading: { name, color, remove, beside: beside ? state : "", below } }
  }
  if (row.kind !== "session" && row.kind !== "found") return { row, layout, lines: 1 }
  const chat = measureChat(row, layout, before?.chat)
  const details = (row.kind === "found" ? 1 : 0) + (chat.detail ? 1 : 0)
  return { row, layout, lines: chat.title.length + (chat.beside ? 0 : 1) + details, chat }
}

function buildSessionRowLines(input: BuildSessionRowChunksInput): TextChunk[][] {
  const { theme } = input
  const width = Math.max(0, input.measured.layout.rowWidth)
  if (width === 0) return []
  const rows = rowChunks(input)
  const { row, chat } = input.measured
  if (input.confirming) {
    const name = row.kind === "corrupt" ? row.sessionId : chat?.name
    if (name) rows[0] = [stFg(theme.background)(deletePrompt(name, width))]
  }
  const lines = rows.map((line) => fitChunks(padChunks(line, theme, width), width))
  // A row that waits on its delete confirmation is painted in the error
  // colour, so every line of it takes the background colour to stay legible.
  return input.confirming ? lines.map((line) => line.map((chunk) => ({ ...chunk, fg: theme.background }))) : lines
}

function rowChunks(input: BuildSessionRowChunksInput): TextChunk[][] {
  const { row, chat, heading, layout } = input.measured
  const { theme } = input
  if (heading && row.kind === "new") {
    const color = projectColor(theme, row.project.colorSlot)
    const name = stBold(stFg(color ?? (input.selected ? theme.selectedListItemText : theme.text))(heading.name))
    const removal = heading.remove ? [stFg(theme.textMuted)(heading.remove), stFg(theme.textMuted)(ACTION_GAP)] : []
    const gap = layout.rowWidth - displayWidth(heading.name + heading.beside) - 3 - NEW_SESSION_LABEL.length - chunksWidth(removal)
    const action = heading.color === COMPACT_COLOR_LABEL
      ? [stFg(color ?? theme.textMuted)(heading.color + " ")]
      : heading.color ? [stFg(theme.textMuted)(heading.color + ACTION_GAP)] : []
    const label = stBold(stFg(theme.primary)(NEW_SESSION_LABEL))
    return [
      [...rowPrefix(input), name, stFg(theme.textMuted)(heading.beside + " ".repeat(Math.max(0, gap - chunksWidth(action)))), ...action, ...removal, label],
      ...heading.below.map((line) => [stFg(theme.textMuted)(`  ${line}`)]),
    ]
  }
  switch (row.kind) {
    case "session":
    case "found": return chat ? [...chatRowLines(input, row, chat), ...detailLines(input, row, chat.detail)] : []
    case "corrupt": return [corruptRowChunks(input, row)]
    default: return [commandRowChunks(input, row)]
  }
}

function chatRowLines(input: BuildSessionRowChunksInput, row: PickerChatRow, { title, facts, beside }: MeasuredChat): TextChunk[][] {
  const { theme, measured: { layout }, selected } = input
  const words = input.deleting ? "Deleting…" : input.confirming ? "" : undefined
  const shown = words === undefined ? title : title.map((_, line) => line === 0 ? words : "")
  // No other row has the colour of the chat in front.
  const paint = (text: string) => row.id === layout.frontRow ? stBold(stFg(theme.primary)(text)) : stFg(selected ? theme.selectedListItemText : theme.text)(text)
  const [first = "", ...rest] = shown
  const titles = [[...rowPrefix(input), ...statusDot(input, row), paint(first)], ...rest.map((text) => [stFg(theme.text)(TITLE_INDENT), paint(text)])]
  const lines = selected && !input.confirming
    ? titles.map(line => (beside ? line : padChunks(line, theme, layout.rowWidth)).map(stBg(theme.backgroundDrawerSelected)))
    : titles
  if (!beside) return [...lines, [stFg(theme.textMuted)(TITLE_INDENT), ...joinFacts(facts, UNDER_SEPARATOR, input)]]
  const right = [...joinFacts(facts, BESIDE_SEPARATOR, input), stFg(theme.textMuted)(" ")]
  const gap = layout.rowWidth - TITLE_INDENT.length - displayWidth(first) - chunksWidth(right)
  return [[...(lines[0] ?? []), stFg(theme.textMuted)(" ".repeat(Math.max(0, gap))), ...right]]
}

function joinFacts(facts: readonly ChatFact[], separator: string, { theme, measured: { layout }, selected }: BuildSessionRowChunksInput): TextChunk[] {
  const muted = theme.textMuted
  const tone = (color: RGBA) => {
    if (selected) return color
    const quiet = blendToward(color, muted, 0.4)
    const dim = (amount: number) => blendToward(quiet, theme.backgroundDrawer, amount)
    const readable = (candidate: RGBA) => contrastRatio(candidate, theme.backgroundDrawer) >= TEXT_MINIMUM_CONTRAST
    return correctContrast(dim(DIFF_DIMMING), readable, dim, DIFF_DIMMING, 0)
  }
  return facts.flatMap((fact, index) => {
    const text = fact.kind === "time" && separator === BESIDE_SEPARATOR ? fact.text.padStart(layout.timeAgoWidth) : fact.text
    const color = fact.kind === "project" ? projectColor(theme, fact.slot) : undefined
    const chunks = fact.kind === "diff"
      ? buildDiffStatChunks(fact.diff, { success: tone(theme.success), warning: tone(theme.warning), error: tone(theme.error), muted }, fact.format)
      : [stFg(fact.kind === "current" ? theme.success : color ?? muted)(text)]
    return index === 0 ? chunks : [stFg(muted)(separator), ...chunks]
  })
}

function statusDot(input: BuildSessionRowChunksInput, { chat, pinned }: PickerChatRow): TextChunk[] {
  const { theme, mark } = input
  if (mark !== undefined && mark !== "unread") return [stFg(markColor(theme, mark))(`${MARK_GLYPHS[mark]} `)]
  if (input.isWorking) return [stBold(stFg(theme.success)(input.spinner + " "))]
  if (chat.active) return [stFg(theme.textMuted)("● ")]
  return [pinned ? stFg(theme.warning)("★ ") : stFg(theme.textMuted)("  ")]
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

function deletePrompt(name: string, width: number): string {
  const room = width - displayWidth(DELETE_PROMPT)
  const first = name.slice(0, nextGraphemeBoundary(name, 0))
  const compact = displayWidth(name) > room && displayWidth(first + TITLE_ELLIPSIS) > room
  return titleToWidth((compact ? "ctrl+d delete " : DELETE_PROMPT) + name, width)
}

export function SessionPickerRow(props: SessionPickerRowProps): JSX.Element {
  const lines = createMemo(() => buildSessionRowLines(props))
  const backgroundColor = createMemo(() => {
    if (props.confirming) return props.theme.error
    return props.selected && !props.measured.chat ? props.theme.backgroundDrawerSelected : undefined
  })
  const height = createMemo(() => props.measured.lines)
  let firstLine: TextRenderable | undefined

  // The row always takes the lines its kind states, so the list can place
  // rows by line before they render.
  return (
    <box selectable={false} width={props.measured.layout.rowWidth} height={height()} flexDirection="column" backgroundColor={backgroundColor()}
      onMouseDown={(event) => {
        const { row, heading } = props.measured
        const content = heading ? firstLine?.plainText ?? "" : ""
        if (row.kind === "new" && heading?.color && hitsLabel(event, firstLine, content, heading.color)) {
          row.color?.()
          return
        }
        if (row.kind === "new" && heading?.remove && hitsLabel(event, firstLine, content, heading.remove)) {
          row.remove?.()
          return
        }
        props.onRowClick(props.rowIndex, row.kind === "new" && hitsLabel(event, firstLine, content, NEW_SESSION_LABEL))
      }}>
      <For each={Array.from({ length: height() }, (_, line) => line)}>
        {(line) => <text ref={(el: TextRenderable) => {
          if (line === 0) firstLine = el
          createEffect(() => { el.content = new StyledText(lines()[line] ?? []) })
        }} overflow="hidden" wrapMode="none" />}
      </For>
    </box>
  )
}

/** What the search found in a chat, with the matches marked and where the chat stands, or what the chat stopped with. */
function detailLines({ theme }: BuildSessionRowChunksInput, row: PickerChatRow, detail: string | undefined): TextChunk[][] {
  const indent = stFg(theme.textMuted)(TITLE_INDENT)
  if (row.kind === "found") {
    const snippet = snippetParts(row.found.snippet.replace(/\s+/g, " ")).map((part) => part.match ? stBold(stFg(theme.accent)(part.text)) : stFg(theme.textMuted)(part.text))
    return [[indent, ...snippet], ...(detail ? [[indent, stFg(theme.textMuted)(detail)]] : [])]
  }
  return row.stopped === undefined || detail === undefined ? [] : [[indent, stFg(row.stopped.ending.kind === "completed" ? theme.textMuted : theme.error)(detail)]]
}

/** A row that Enter runs. It has no status, so its words start at the cursor. */
function commandRowChunks(input: BuildSessionRowChunksInput, row: PickerCommandRow): TextChunk[] {
  const { theme } = input
  const parts = commandRowParts(row)
  const neutral = input.selected ? theme.selectedListItemText : theme.textMuted
  const text = truncateToWidth(parts.map((part) => part.label).join(""), Math.max(0, input.measured.layout.rowWidth - 2), TITLE_ELLIPSIS)
  const chunks = rowPrefix(input)
  let start = 0
  for (const { label, colorSlot } of parts) {
    if (start >= text.length) break
    chunks.push(stFg(projectColor(theme, colorSlot) ?? neutral)(text.slice(start, start + label.length)))
    start += label.length
  }
  return chunks
}

function corruptRowChunks(input: BuildSessionRowChunksInput, row: PickerCorruptRow): TextChunk[] {
  const { theme } = input
  const title = input.deleting ? "Deleting…" : row.sessionId
  const leftChunks: TextChunk[] = [...rowPrefix(input), stFg(theme.error)("! ")]
  const rightChunks: TextChunk[] = [stFg(theme.textMuted)("  "), stFg(theme.error)("unreadable")]
  const titleWidth = Math.max(0, input.measured.layout.rowWidth - chunksWidth(leftChunks) - chunksWidth(rightChunks))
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
