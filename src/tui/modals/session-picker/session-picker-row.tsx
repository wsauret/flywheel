/** @jsxImportSource @opentui/solid */

import { StyledText, bg as stBg, bold as stBold, fg as stFg, type MouseEvent, type RGBA, type TextChunk, type TextRenderable } from "@opentui/core"
import { projectColor } from "@tui/context/theme/project-color.js"
import { blendToward } from "@tui/context/theme/color-contrast.js"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { chunksWidth, displayWidth, fitChunks, nextGraphemeBoundary, truncateToWidth, wrapToWidth } from "@tui/terminal/text.js"
import { createEffect, createMemo, createSignal, For, mergeProps, type JSX } from "solid-js"
import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { formatTimeAgo } from "../../../protocol/client/format.js"
import { excerptRepeatsSnippet, snippetParts } from "../../../protocol/transcript/search-snippet.js"
import { chatName, commandRowParts, commandRowText, pickerRowMark, projectNameToWidth } from "./picker-helpers.js"
import { hitsLabel } from "../../terminal/content-hit.js"
import { MARK_GLYPHS, markColor } from "../../components/notices/chat-marks.js"
import { ROW_MARK_GLYPHS, showsUnread, stopWords, type RowMark } from "../../../protocol/client/session/row-marks.js"
import type { HeadingMark, PickerChatRow, PickerCommandRow, PickerRow, SelectablePickerRow } from "./picker-types.js"

/** The columns before and after the text of the list: the search field, a heading, a mark, and the footer start and end here. */
export const LIST_MARGIN = 2
/** The mark and a space. */
const MARK_COLUMNS = 2
/** The columns that a row's text has beside its margins and its mark. */
const BESIDE_TEXT = 2 * LIST_MARGIN + MARK_COLUMNS
const NEW_LABEL = "+"
const REMOVE_LABEL = "×"
const GAP = "  "
/** Leave room for unread and the widest time of each kind. */
const TIME_COLUMNS = " • 14h".length
const DATE_COLUMNS = " • Dec 31".length
const DELETE_PROMPT = "Press ctrl+d again to delete "
const TITLE_ELLIPSIS = "…"
const MORE = "›"
/** Stands beside the first line of a chat that has a tab, so the bars of rows with more lines do not join (PI-INTERACTION-296). */
const TAB_BAR = "▎"

/** The shade of the chat in front and of the search field: halfway to the highlight, which so stays the strongest. */
export const quietBlock = (theme: TuiTheme): RGBA => blendToward(theme.backgroundDrawer, theme.backgroundDrawerSelected, 0.5)

export interface PickerRowLayout {
  readonly rowWidth: number
  readonly dated?: boolean
}

export interface MeasuredPickerRow<Row extends PickerRow = PickerRow> {
  readonly row: Row
  readonly layout: PickerRowLayout
  readonly lines: number
  readonly heading?: { readonly name: string; readonly state: string; readonly below: readonly string[] }
  readonly below?: readonly string[]
  readonly chat?: MeasuredChat
}

interface MeasuredChat {
  readonly name: string
  readonly titleRoom: number
  readonly title: readonly string[]
  readonly mark: RowMark | undefined
  readonly project: string | undefined
  /** The question, or what the chat stopped with. */
  readonly words: string | undefined
  readonly excerpt: string | undefined
}

interface BuildSessionRowChunksInput {
  measured: MeasuredPickerRow<SelectablePickerRow>
  theme: TuiTheme
  selected: boolean
  /** Whether the chat is in front. */
  front?: boolean
  /** Whether the chat has a tab. */
  inTab?: boolean
  now: number
  spinner: string
  /** Whether the pointer is on the project name, which a press recolors. */
  hovered?: boolean
  confirming?: boolean
  deleting?: boolean
}

interface SessionPickerRowProps extends Omit<BuildSessionRowChunksInput, "hovered"> {
  rowIndex: number
  onRowClick: (rowIndex: number, mark?: HeadingMark) => void
}

/** Where the parts of a chat stand. The title is never cut (PI-INTERACTION-282). */
function measureChat(row: PickerChatRow, layout: PickerRowLayout, before: MeasuredChat | undefined): MeasuredChat {
  const room = Math.max(1, layout.rowWidth - BESIDE_TEXT)
  const name = chatName(row.chat)
  const titleRoom = Math.max(1, room - (layout.dated ? DATE_COLUMNS : TIME_COLUMNS))
  const title = before?.name === name && before.titleRoom === titleRoom ? before.title : wrapToWidth(name, titleRoom)
  const project = row.projectName === undefined ? undefined : projectNameToWidth(row.projectName, room)
  const detail = row.kind === "session" ? row.chat.question?.line ?? (row.stopped && stopWords(row.stopped)) : undefined
  const free = room - (project ? displayWidth(project) + GAP.length : 0)
  const words = detail && free > 0 ? truncateToWidth(detail, free, TITLE_ELLIPSIS) : undefined
  const excerptText = row.kind === "found" ? row.found.excerpt?.text.replace(/\s+/g, " ").trim() : undefined
  const excerpt = row.kind === "found" && excerptText && !excerptRepeatsSnippet(row.found.snippet, excerptText, line => displayWidth(line) <= room) ? excerptText : undefined
  return { name, titleRoom, title, mark: pickerRowMark(row), project, words, excerpt }
}

export function measurePickerRow<Row extends PickerRow>(row: Row, layout: PickerRowLayout, before?: MeasuredPickerRow): MeasuredPickerRow<Row>
export function measurePickerRow(row: PickerRow, layout: PickerRowLayout, before?: MeasuredPickerRow): MeasuredPickerRow {
  if (before?.row === row && before.layout === layout) return before
  if (row.kind === "offer" || (row.kind === "note" && row.whole)) {
    const detail = row.kind === "note" ? row.text : row.problem ?? row.row.detail
    const room = Math.max(1, layout.rowWidth - (row.kind === "note" ? 2 * LIST_MARGIN : BESIDE_TEXT))
    const below = detail ? wrapToWidth(detail, room) : []
    return { row, layout, lines: below.length + (row.kind === "offer" ? 1 : 0), below }
  }
  if (row.kind === "new") {
    const room = Math.max(1, layout.rowWidth - 2 * LIST_MARGIN - GAP.length - NEW_LABEL.length - (row.remove ? GAP.length + REMOVE_LABEL.length : 0))
    const name = projectNameToWidth(commandRowText(row), room)
    const state = row.state ? row.state.charAt(0).toUpperCase() + row.state.slice(1) : ""
    const beside = displayWidth(name + GAP + state) <= room
    const below = state && !beside ? wrapToWidth(state, Math.max(1, layout.rowWidth - 2 * LIST_MARGIN)) : []
    return { row, layout, lines: 1 + below.length, heading: { name, state: beside ? state : "", below } }
  }
  if (row.kind !== "session" && row.kind !== "found") return { row, layout, lines: 1 }
  const chat = measureChat(row, layout, before?.chat)
  const lines = chat.title.length + (chat.project || chat.words ? 1 : 0) + (row.kind === "found" ? 1 : 0) + (chat.excerpt ? 1 : 0)
  return { row, layout, lines, chat }
}

type Line = TextChunk[]

function buildSessionRowLines(input: BuildSessionRowChunksInput): Line[] {
  const { theme, selected, front, confirming, measured: { layout } } = input
  const width = layout.rowWidth
  if (width === 0) return []
  const ground = confirming ? theme.error : selected ? theme.backgroundDrawerSelected : front ? quietBlock(theme) : undefined
  return rowLines(input).map((content, index) => {
    const card = padChunks(fitChunks([stFg(theme.primary)(input.inTab && index === 0 ? TAB_BAR : " "), ...content], Math.max(0, width - 3)), theme, width - 2)
      .map((chunk) => ground && !chunk.bg ? stBg(ground)(confirming ? { ...chunk, fg: theme.background } : chunk) : chunk)
    const cursor = stFg(theme.primary)(selected && index === 0 ? ">" : " ")
    return fitChunks([cursor, ...card, stFg(theme.text)(" ")], width)
  })
}

/** The lines of a row between its margins. */
function rowLines(input: BuildSessionRowChunksInput): Line[] {
  const { row, chat, heading, layout } = input.measured
  const { theme } = input
  const width = layout.rowWidth - 2 * LIST_MARGIN
  const muted = (text: string) => stFg(theme.textMuted)(text)
  if (heading && row.kind === "new") {
    const name = stBold(stFg(projectColor(theme, row.project.colorSlot) ?? theme.text)(heading.name))
    const right = [...(heading.state ? [muted(heading.state + GAP)] : []), ...(row.remove ? [muted(REMOVE_LABEL + GAP)] : []), stBold(stFg(theme.text)(NEW_LABEL))]
    return [spread([row.color && input.hovered ? stBg(quietBlock(theme))(name) : name], right, width, theme), ...heading.below.map((line) => [muted(line)])]
  }
  if (row.kind === "offer") {
    const { offer, end } = row.row
    const time = offer.lastActiveAt === undefined ? "" : formatTimeAgo(offer.lastActiveAt, input.now)
    const right = row.opening ? ADD_PROJECT_COPY.opening : end ?? time
    const room = Math.max(1, width - MARK_COLUMNS - displayWidth(right) - 1)
    const label = truncateToWidth(commandRowText(row), room, TITLE_ELLIPSIS)
    const title = stFg(row.waits ? theme.textMuted : input.selected ? theme.selectedListItemText : theme.text)(label)
    const detail = stFg(row.problem ? theme.error : theme.textMuted)
    return [
      spread([statusMark(input, row.opening ? "working" : undefined), title], [muted(right)], width, theme),
      ...(input.measured.below ?? []).map((line) => [detail("  " + line)]),
    ]
  }
  if (row.kind === "corrupt") {
    const right = [stFg(theme.error)("unreadable")]
    const title = input.confirming ? deletePrompt(row.sessionId, width) : input.deleting ? "Deleting…" : truncateToWidth(row.sessionId, Math.max(1, width - 14), TITLE_ELLIPSIS)
    return [input.confirming ? [stFg(theme.text)(title)] : spread([stFg(theme.error)("! "), stFg(row.waits ? theme.textMuted : theme.text)(title)], right, width, theme)]
  }
  if (row.kind !== "session" && row.kind !== "found") return [commandLine(input, row, width)]
  // SAFETY: measurePickerRow measures the chat for both kinds of chat row.
  return chatLines(input, row, chat!, width)
}

/** `left` and `right` at the two ends of `width` columns. */
function spread(left: Line, right: Line, width: number, theme: TuiTheme): Line {
  const gap = width - chunksWidth(left) - chunksWidth(right)
  return [...left, stFg(theme.text)(" ".repeat(Math.max(0, gap))), ...right]
}

function chatLines(input: BuildSessionRowChunksInput, row: PickerChatRow, chat: MeasuredChat, width: number): Line[] {
  const { theme, selected, front } = input
  const indent = stFg(theme.text)(" ".repeat(MARK_COLUMNS))
  const paint = (text: string) => row.waits ? stFg(theme.textMuted)(text) : front ? stBold(stFg(theme.text)(text)) : stFg(selected ? theme.selectedListItemText : theme.text)(text)
  const muted = (text: string) => stFg(theme.textMuted)(text)
  const { mark } = chat
  const dot = showsUnread(row.chat.unread, mark) ? [stFg(markColor(theme, "unread"))(MARK_GLYPHS.unread), muted(" ")] : []
  const lines: Line[] = chat.title.map((text, index) => {
    if (index > 0) return input.confirming || input.deleting ? [] : [indent, paint(text)]
    if (input.confirming) return [stFg(theme.text)(deletePrompt(chat.name, width))]
    return spread([statusMark(input, mark), paint(input.deleting ? "Deleting…" : text)], [...dot, muted(formatTimeAgo(row.lastActiveAt, input.now))], width, theme)
  })
  if (chat.project || chat.words) {
    const details = [indent]
    if (chat.project) details.push(stFg(projectColor(theme, row.project.colorSlot) ?? theme.textMuted)(chat.project))
    if (chat.words) details.push(muted((chat.project ? GAP : "") + chat.words))
    lines.push(details)
  }
  if (row.kind === "found") lines.push([indent, ...snippetParts(row.found.snippet.replace(/\s+/g, " ")).map((part) => part.match ? stBold(stFg(theme.accent)(part.text)) : muted(part.text))])
  if (chat.excerpt) lines.push([indent, muted(truncateToWidth(chat.excerpt, width - MARK_COLUMNS, TITLE_ELLIPSIS))])
  return lines
}

function statusMark(input: BuildSessionRowChunksInput, mark: RowMark | undefined): TextChunk {
  const { theme } = input
  if (mark === undefined) return stFg(theme.text)(" ".repeat(MARK_COLUMNS))
  if (mark === "working") return stBold(stFg(theme.success)(input.spinner + " "))
  if (mark === "pinned") return stFg(theme.warning)(ROW_MARK_GLYPHS.pinned + " ")
  return stBold(stFg(markColor(theme, mark))(`${ROW_MARK_GLYPHS[mark]} `))
}

function deletePrompt(name: string, width: number): string {
  const room = width - displayWidth(DELETE_PROMPT)
  const first = name.slice(0, nextGraphemeBoundary(name, 0))
  const compact = displayWidth(name) > room && displayWidth(first + TITLE_ELLIPSIS) > room
  return truncateToWidth((compact ? "ctrl+d delete " : DELETE_PROMPT) + name, width, TITLE_ELLIPSIS)
}

/** A row that Enter runs. Its words start where a title starts. */
function commandLine({ theme, selected }: BuildSessionRowChunksInput, row: PickerCommandRow, width: number): Line {
  const parts: ReturnType<typeof commandRowParts> = [...commandRowParts(row), ...(row.kind === "more" ? [{ label: " " + MORE }] : [])]
  const neutral = selected ? theme.selectedListItemText : theme.textMuted
  const text = truncateToWidth(parts.map((part) => part.label).join(""), Math.max(0, width - MARK_COLUMNS), TITLE_ELLIPSIS)
  const chunks: Line = [stFg(neutral)(" ".repeat(MARK_COLUMNS))]
  let start = 0
  for (const { label, colorSlot } of parts) {
    if (start >= text.length) break
    chunks.push(stFg(projectColor(theme, colorSlot) ?? neutral)(text.slice(start, start + label.length)))
    start += label.length
  }
  return chunks
}

export function SessionPickerRow(props: SessionPickerRowProps): JSX.Element {
  const [hovered, setHovered] = createSignal(false)
  const lines = createMemo(() => buildSessionRowLines(mergeProps(props, { get hovered() { return hovered() } })))
  const height = createMemo(() => props.measured.lines)
  let firstLine: TextRenderable | undefined
  const onName = (event: MouseEvent): boolean => {
    const { row, heading } = props.measured
    return row.kind === "new" && row.color !== undefined && heading !== undefined && firstLine !== undefined
      && hitsLabel(event, firstLine, firstLine.plainText.slice(0, LIST_MARGIN + heading.name.length), heading.name)
  }
  return (
    <box selectable={false} width={props.measured.layout.rowWidth} height={height()} flexDirection="column"
      onMouseMove={(event) => { setHovered(onName(event)) }}
      onMouseOut={() => { setHovered(false) }}
      onMouseDown={(event) => {
        const { row, heading, layout } = props.measured
        if (row.kind === "new" && heading && event.y === firstLine?.screenY) {
          const fromEnd = layout.rowWidth - (event.x - firstLine.screenX)
          if (fromEnd <= 4) { props.onRowClick(props.rowIndex, "start"); return }
          if (row.remove && fromEnd <= 7) { props.onRowClick(props.rowIndex, "remove"); return }
          if (row.color && onName(event)) { props.onRowClick(props.rowIndex, "color"); return }
        }
        props.onRowClick(props.rowIndex)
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

function padChunks(chunks: readonly TextChunk[], theme: TuiTheme, width: number): TextChunk[] {
  const missing = width - chunksWidth(chunks)
  return missing > 0 ? [...chunks, stFg(theme.text)(" ".repeat(missing))] : [...chunks]
}
