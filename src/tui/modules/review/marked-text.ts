import { createMemo, createSignal, type Accessor } from "solid-js"
import type { Column, LineItem } from "./layout.js"

/** One character of a code line. */
export interface TextPoint { readonly key: string; readonly offset: number }

/** The code that the person drags over. It is kept as places in the lines, not as cells of the screen, so a copy holds
 *  the code itself, also from lines that scrolled away. */
export function createMarkedText(column: Accessor<Column>) {
  const [ends, setEnds] = createSignal<readonly [from: TextPoint, to: TextPoint]>()
  const marked = createMemo(() => {
    const [a, b] = ends() ?? []
    const rowA = a && column().get(a.key)?.row
    const rowB = b && column().get(b.key)?.row
    if (!a || !b || rowA === undefined || rowB === undefined) return undefined
    if (rowA === rowB && a.offset === b.offset) return undefined
    const [first, last] = rowA < rowB || (rowA === rowB && a.offset < b.offset)
      ? [{ ...a, row: rowA }, { ...b, row: rowB }]
      : [{ ...b, row: rowB }, { ...a, row: rowA }]
    return { first, last }
  })
  /** The marked part of a line. A line that is marked to its end answers its whole length. */
  const partOf = (item: LineItem): readonly [start: number, end: number] | undefined => {
    const found = marked()
    const row = found && column().get(item.key)?.row
    if (!found || row === undefined || row < found.first.row || row > found.last.row) return undefined
    return [row === found.first.row ? found.first.offset : 0, row === found.last.row ? found.last.offset : item.entry.row.text.length]
  }
  const text = (): string => {
    const found = marked()
    const lines: string[] = []
    for (const { item, row } of found ? column().walk(found.first.row, 1) : []) {
      if (row > (found?.last.row ?? 0)) break
      const part = item.kind === "line" ? partOf(item) : undefined
      if (item.kind === "line" && part) lines.push(item.entry.row.text.slice(...part))
    }
    return lines.join("\n")
  }
  return { marked, partOf, text, mark: (from: TextPoint, to: TextPoint) => setEnds([from, to]), clear: () => setEnds(undefined) }
}
