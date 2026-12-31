import type { TextChunk } from "@opentui/core"

export type TableColumnAlign = "left" | "center" | "right" | null
export type TableCellAlign = "left" | "center" | "right"

export interface ColumnSpec {
  /** The narrowest and widest useful widths of the cell text, without borders. */
  minWidth: number
  maxWidth: number
  align: TableColumnAlign
}

export interface TableCell {
  chunks: TextChunk[]
  plain: string
  align: TableCellAlign
}

export interface TableModel {
  columnCount: number
  columns: ColumnSpec[]
  header: TableCell[]
  rows: TableCell[][]
  cardLabels: string[]
}
