import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import { getFiletype } from "../../../../infra/substrate/output/tools/filetype.js"
import { createHighlighter, MAX_HIGHLIGHT_LINE_LENGTH } from "../../../adapters/syntax-highlight.js"
import type { SyntaxColors } from "../../../context/theme/syntax-colors.js"
import type { Entry, LineRow } from "../file-rows.js"
import type { ReviewFile } from "../source.js"

export interface Piece { readonly text: string; readonly color?: RGBA }

/** A line on or near the screen, by its file and its place in the file's entries. */
export interface NearLine { readonly file: ReviewFile; readonly entries: readonly Entry[]; readonly index: number }

/** The most lines that are colored at once. Reading keys wait for one such step at most. */
const STEP_LINES = 200

const linesByFile = new WeakMap<readonly Entry[], readonly number[]>()

/** The starts of the parts of a file that are colored as one text: the lines between two gaps, cut at an empty line when
 *  they are many, so that a comment or a string that opens on one line still colors the lines after it. */
function partStarts(entries: readonly Entry[]): readonly number[] {
  const known = linesByFile.get(entries)
  if (known) return known
  const starts: number[] = []
  let blank: number | undefined
  for (const [index, entry] of entries.entries()) {
    const start = starts.at(-1)
    if (start === undefined || entry.kind === "gap" || entries[index - 1]?.kind === "gap") { starts.push(index); blank = undefined; continue }
    if (index - start >= STEP_LINES) { starts.push(blank ?? index); blank = undefined }
    if (entry.row.text.trim() === "") blank = index
  }
  linesByFile.set(entries, starts)
  return starts
}

function partOf(entries: readonly Entry[], index: number): readonly LineRow[] {
  const starts = partStarts(entries)
  const at = starts.findLastIndex((start) => start <= index)
  return entries.slice(starts[at], starts[at + 1]).flatMap((entry) => entry.kind === "line" ? [entry.row] : [])
}

/** Colors the code near the screen, the nearest part first, in short steps, so the size of a file sets no limit. `near` lists the lines from the nearest on.
 *  `afterPaint` runs a step after the next frame, so that plain text never waits for its colors. */
export function createSyntax(near: Accessor<readonly NearLine[]>, colors: Accessor<SyntaxColors | undefined>, afterPaint: (run: () => void) => void) {
  const [version, setVersion] = createSignal(0)
  let known = new WeakMap<LineRow, readonly Piece[]>()
  let painted = colors()
  let waiting: readonly NearLine[] = []
  let scheduled = false
  let disposed = false

  const paintSide = (rows: readonly LineRow[], language: string | undefined, palette: SyntaxColors) => {
    const lines = createHighlighter(palette, true)(rows.map(({ text }) => text.length > MAX_HIGHLIGHT_LINE_LENGTH ? "" : text).join("\n"), language)
    for (const [index, row] of rows.entries()) known.set(row, lines[index] ?? [])
  }
  const rowAt = ({ entries, index }: NearLine) => { const entry = entries[index]; return entry?.kind === "line" ? entry.row : undefined }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    afterPaint(step)
  }
  const step = () => {
    scheduled = false
    if (disposed) return
    const line = waiting.find((candidate) => { const row = rowAt(candidate); return row !== undefined && !known.has(row) })
    if (!line || !painted) return
    const rows = partOf(line.entries, line.index)
    const language = getFiletype(line.file.rawPath)
    const removed = rows.filter(({ change }) => change === "remove")
    if (removed.length > 0) paintSide(rows.filter((row) => row.old !== undefined), language, painted)
    paintSide(rows.filter((row) => row.new !== undefined), language, painted)
    setVersion((count) => count + 1)
    schedule()
  }
  createEffect(() => {
    const palette = colors()
    if (palette !== painted) { known = new WeakMap(); painted = palette }
    waiting = near()
    if (palette && waiting.length > 0) schedule()
  })
  onCleanup(() => { disposed = true })

  /** The colored pieces of a line, or its plain text until they are known. */
  return (row: LineRow): readonly Piece[] | undefined => {
    version()
    return known.get(row)
  }
}
