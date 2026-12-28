/** @jsxImportSource @opentui/solid */
import type { TextChunk } from "@opentui/core"
import { bold as stBold, fg as stFg } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMemo } from "solid-js"
import type { TuiTheme } from "../../../context/theme/tui-theme.js"
import { commandColumns, type CommandOption } from "../../../commands/command-catalog.js"
import type { SlashSuggestionsHook } from "./create-slash-suggestions.js"
import { ComposerPopupList } from "./composer-popup-list.js"

const TOKEN_COLUMN_GAP = 2
const MIN_TOKEN_COLUMN = 12

interface SlashSuggestionsProps {
  suggestions: SlashSuggestionsHook
  /** Content width available for rows (inside the frame's borders and padding). */
  width: () => number
  onActivate: (index: number) => void
}

function rowChunks(
  option: CommandOption,
  isSelected: boolean,
  tokenColumn: number,
  contentWidth: number,
  theme: TuiTheme,
): TextChunk[] {
  const { token, detail } = commandColumns(option, tokenColumn, contentWidth)
  const tokenChunk = stFg(isSelected ? theme.primary : theme.text)(token)
  const chunks: TextChunk[] = [isSelected ? stBold(tokenChunk) : tokenChunk]

  if (detail) {
    chunks.push(stFg(isSelected ? theme.primary : theme.textMuted)(`${" ".repeat(TOKEN_COLUMN_GAP)}${detail}`))
  }
  return chunks
}

/** Slash-command suggestion rows rendered inside the prompt frame's popup
 *  section. Two-column rows (padded command tokens, muted description);
 *  the selected row is colored with the accent instead of
 *  a background highlight. Window, scrollbar, wheel, and drag mechanics come
 *  from ComposerPopupList. */
export function SlashSuggestions(props: SlashSuggestionsProps) {
  const { theme } = useTheme()

  const tokenColumn = createMemo(() => {
    const widest = props.suggestions.matches().reduce((max, option) => Math.max(max, option.value.length), 0)
    return Math.max(MIN_TOKEN_COLUMN, widest)
  })

  return (
    <ComposerPopupList
      count={() => props.suggestions.matches().length}
      selectedIndex={props.suggestions.selectedIndex}
      moveSelection={props.suggestions.moveSelection}
      select={props.suggestions.select}
      width={props.width}
      onActivate={props.onActivate}
      rowChunks={(index, isSelected, rowWidth) => {
        const option = props.suggestions.matches()[index]
        // SAFETY: ComposerPopupList only requests indices below count(), which
        // is this same matches() array's length.
        return rowChunks(option!, isSelected, tokenColumn(), rowWidth, theme)
      }}
    />
  )
}
