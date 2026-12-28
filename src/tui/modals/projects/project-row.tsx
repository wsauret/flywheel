/** @jsxImportSource @opentui/solid */

import { StyledText, fg as stFg, type TextChunk, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { chunksWidth, displayWidth, truncateToWidth } from "@tui/terminal/text.js"
import { createEffect, createMemo, type JSX } from "solid-js"
import type { AccountProjectRow } from "../../../protocol/rpc/account-projects.js"
import { projectNameToWidth } from "../session-picker/picker-helpers.js"
import { projectNumbers, projectStateWord } from "./project-words.js"

/** The columns of the numbers. Each has room for its widest number, so a
 *  number that arrives moves nothing (PI-INTERACTION-062). */
const NUMBERS = [
  { key: "chats", title: "Sessions", width: 9 },
  { key: "size", title: "Size", width: 11 },
  { key: "used", title: "Used", width: 6 },
] as const
const CURSOR_WIDTH = 2
const nameRoom = (width: number): number => Math.max(0, width - CURSOR_WIDTH - NUMBERS.reduce((sum, column) => sum + column.width, 0))
const padEnd = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - displayWidth(text)))

/** The names of the columns, over their numbers. */
export function ProjectColumns(props: { readonly width: number }): JSX.Element {
  const { theme } = useTheme()
  const text = () => padEnd("  Project", CURSOR_WIDTH + nameRoom(props.width)) + NUMBERS.map(({ title, width }) => title.padStart(width)).join("")
  return <text height={1} flexShrink={0} fg={theme.textMuted} attributes={BOLD} overflow="hidden" wrapMode="none">{text()}</text>
}

interface ProjectRowProps {
  readonly row: AccountProjectRow
  /** The end of the path that tells the project from another of its name. */
  readonly path: string | undefined
  readonly selected: boolean
  readonly deleting: boolean
  readonly now: number
  readonly width: number
  readonly onSelect: () => void
}

/** One project in one line: its name, its state, and its numbers. */
export function ProjectRow(props: ProjectRowProps): JSX.Element {
  const { theme } = useTheme()
  const chunks = createMemo(() => rowChunks(props, theme))
  return (
    <box selectable={false} width={props.width} height={1} backgroundColor={props.selected ? theme.backgroundElement : undefined} onMouseDown={() => props.onSelect()}>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = new StyledText(chunks()) }) }} overflow="hidden" wrapMode="none" />
    </box>
  )
}

/** The state keeps its whole width, because it says why the project may not
 *  open. The path has the name as its end, so it alone stays where only one of
 *  both fits. */
function rowChunks({ row, path, selected, deleting, now, width }: ProjectRowProps, theme: TuiTheme): TextChunk[] {
  const nameColor = selected ? theme.selectedListItemText : theme.text
  const word = projectStateWord(row, deleting)
  const state = word === undefined ? [] : [stFg(theme[word.tone])(`  ${word.text}`)]
  const room = Math.max(0, nameRoom(width) - chunksWidth(state))
  const both = path !== undefined && displayWidth(row.label) + 2 + displayWidth(path) <= room
  const name = both || path === undefined
    ? [stFg(nameColor)(projectNameToWidth(truncateToWidth(row.label, 200, "…"), room)), ...(both ? [stFg(theme.textMuted)(`  ${path}`)] : [])]
    : [stFg(nameColor)(projectNameToWidth(path, room))]
  const left = [stFg(selected ? theme.primary : theme.textMuted)(selected ? "> " : "  "), ...name, ...state]
  const numbers = projectNumbers(row, now)
  const gap = " ".repeat(Math.max(0, CURSOR_WIDTH + nameRoom(width) - chunksWidth(left)))
  return [...left, stFg(theme.textMuted)(gap + NUMBERS.map((column) => numbers[column.key].padStart(column.width)).join(""))]
}