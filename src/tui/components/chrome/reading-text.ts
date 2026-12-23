import { StyledText, fg as stFg, link, type RGBA, type TextChunk } from "@opentui/core"
import { countThatFit, type HeaderRow } from "../../../protocol/client/session/header/header-composition.js"
import type { HeaderReadingPart } from "../../../protocol/protocol-module.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { displayWidth } from "../../terminal/text.js"

type ReadingColors = Pick<TuiTheme, "text" | "textMuted" | "success" | "error">

const SEPARATOR = " · "

/** The columns that a reading's text takes. */
export function readingColumns(row: HeaderRow): number {
  return displayWidth(row.parts.map(({ text }) => text).join(" "))
}

/** A reading as the terminal draws it: neutral text with colored marks
 *  (PI-INTERACTION-129), or a dimmed placeholder. `dragged` replaces every
 *  color but a mark's. A reading that opens a page is also a terminal link.
 *  It has no underline, because the header is chrome and not text to read. */
export function readingChunks(row: HeaderRow, theme: ReadingColors, dragged?: RGBA): TextChunk[] {
  const { action } = row
  const color = (tone: HeaderReadingPart["tone"]) =>
    tone === "success" || tone === "error" ? theme[tone] : dragged ?? (tone === "muted" ? theme.textMuted : theme.text)
  return row.parts.map(({ text, tone }, index) => {
    const chunk = stFg(color(tone))(index === 0 ? text : ` ${text}`)
    return action?.kind === "link" ? link(action.url)(chunk) : chunk
  })
}

/** The readings of `rows` that fit in `columns`, on one line of text. */
export function readingsLine(rows: readonly HeaderRow[], columns: number, theme: ReadingColors): StyledText {
  const drawn = rows.filter((row) => row.parts.length > 0)
  const count = countThatFit(drawn.map((row, index) => readingColumns(row) + (index === 0 ? 0 : SEPARATOR.length)), columns)
  return new StyledText(drawn.slice(0, count).flatMap((row, index) => [...(index === 0 ? [] : [stFg(theme.text)(SEPARATOR)]), ...readingChunks(row, theme)]))
}
