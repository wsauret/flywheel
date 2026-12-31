import type { BorderCharacters, TextChunk } from "@opentui/core"
import type { Token, Tokens } from "marked"
import { displayWidth } from "@tui/terminal/text.js"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { renderMarkdownToken, plainOf } from "./format-token.js"
import type { MarkdownStyles } from "./markdown-styles.js"
import type {
  ColumnSpec,
  TableCell,
  TableCellAlign,
  TableColumnAlign,
  TableModel,
} from "./markdown-table-types.js"

const MIN_COLUMN_WIDTH = 3
const CARDVIEW_LINE_THRESHOLD = 4
const COLUMN_MIN_CONTENT_CAP = 12
export type TableRuleKind = "top" | "middle" | "bottom"
export type TableRulePosition = number | "rightEdge"

const TABLE_BORDER_CHARS: BorderCharacters = {
  topLeft: "┌",
  topRight: "┐",
  bottomLeft: "└",
  bottomRight: "┘",
  horizontal: "─",
  vertical: "│",
  topT: "┬",
  bottomT: "┴",
  leftT: "├",
  rightT: "┤",
  cross: "┼",
}

export const vbar: BorderCharacters = {
  ...TABLE_BORDER_CHARS,
  topLeft: "",
  topRight: "",
  bottomLeft: "",
  bottomRight: "",
  topT: "",
  bottomT: "",
  leftT: "",
  rightT: "",
  cross: "",
}

export function ruleChars(kind: TableRuleKind, position: TableRulePosition): BorderCharacters {
  return {
    ...TABLE_BORDER_CHARS,
    topLeft: ruleCorner(kind, position),
  }
}

function ruleCorner(kind: TableRuleKind, position: TableRulePosition): string {
  if (kind === "top") {
    if (position === "rightEdge") return "┐"
    return position === 0 ? "┌" : "┬"
  }
  if (kind === "middle") {
    if (position === "rightEdge") return "┤"
    return position === 0 ? "├" : "┼"
  }
  if (position === "rightEdge") return "┘"
  return position === 0 ? "└" : "┴"
}

export function buildTableModel(token: Tokens.Table, styles: MarkdownStyles): TableModel {
  const columnCount = token.header.length
  const header = Array.from({ length: columnCount }, (_, col) =>
    buildCell(token.header[col], styles, BOLD, "center"),
  )
  const rows = token.rows.map((row) =>
    Array.from({ length: columnCount }, (_, col) =>
      buildCell(row[col], styles, 0, bodyAlign(columnAlign(token, col))),
    ),
  )
  // SAFETY: every row is built above via Array.from({ length: columnCount }),
  // so each row has exactly columnCount cells; col ranges over header's
  // columnCount entries, keeping row[col] in bounds.
  const columns = header.map((headerCell, col) => columnSpec(token, col, [headerCell, ...rows.map((row) => row[col]!)]))

  return {
    columnCount,
    columns,
    header,
    rows,
    cardLabels: header.map((cell, col) => cell.plain.trim().length > 0 ? cell.plain : `Column ${col + 1}`),
  }
}

/** The text width of each grid column in a pane of `paneWidth` columns, or undefined when the table shows as cards: its
 *  columns cannot shrink into the pane, or a row would wrap too tall. The widths and the borders never exceed the pane,
 *  so the grid takes them as they are and no column is cut off. */
export function gridColumnWidths(model: TableModel, paneWidth: number): readonly number[] | undefined {
  // Each column draws its left border, and the last border closes the row.
  const space = Math.floor(paneWidth) - model.columnCount - 1
  const spare = space - model.columns.reduce((sum, column) => sum + column.minWidth, 0)
  if (spare < 0) return undefined

  const wanted = model.columns.reduce((sum, column) => sum + column.maxWidth - column.minWidth, 0)
  let wantedSoFar = 0
  // Rounding the running total, not each share, hands out every spare cell.
  const grownTo = (total: number) => wanted <= spare ? total : Math.floor((total * spare) / wanted)
  const widths = model.columns.map(({ minWidth, maxWidth }) => {
    const before = grownTo(wantedSoFar)
    wantedSoFar += maxWidth - minWidth
    return minWidth + grownTo(wantedSoFar) - before
  })

  const tooTall = [model.header, ...model.rows].some((row) =>
    row.some((cell, col) => projectedLineCount(cell.plain, widths[col] ?? MIN_COLUMN_WIDTH) > CARDVIEW_LINE_THRESHOLD))
  return tooTall ? undefined : widths
}

function buildCell(
  cell: Tokens.TableCell | undefined,
  styles: MarkdownStyles,
  attributes: number,
  align: TableCellAlign,
): TableCell {
  const chunks = renderCell(cell?.tokens, styles, attributes)
  return { chunks, plain: plainOf(chunks), align }
}

function renderCell(tokens: Token[] | undefined, styles: MarkdownStyles, attributes: number): TextChunk[] {
  const chunks = tokens?.flatMap((token) => renderMarkdownToken(token, styles)) ?? []
  if (attributes === 0) return chunks
  return chunks.map((c) => ({ ...c, attributes: (c.attributes ?? 0) | attributes }))
}

function columnSpec(token: Tokens.Table, col: number, cells: TableCell[]): ColumnSpec {
  const maxWidth = cells.reduce((max, cell) => Math.max(max, displayWidth(cell.plain)), MIN_COLUMN_WIDTH)
  return { minWidth: Math.min(maxWidth, COLUMN_MIN_CONTENT_CAP), maxWidth, align: columnAlign(token, col) }
}

function columnAlign(token: Tokens.Table, col: number): TableColumnAlign {
  return token.align[col] ?? null
}

function bodyAlign(align: TableColumnAlign): TableCellAlign {
  return align ?? "left"
}

/** An estimate: a line wraps to at least its width divided by the column's, and word wrapping can add to that. */
function projectedLineCount(text: string, columnWidth: number): number {
  return text.split("\n").reduce((sum, line) => {
    const lineWidth = displayWidth(line)
    return sum + Math.max(1, Math.ceil(lineWidth / columnWidth))
  }, 0)
}
