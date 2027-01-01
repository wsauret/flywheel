import { StyledText, bg as stBg, fg as stFg, type RGBA, type TextChunk } from "@opentui/core"
import type { Marks } from "../../../../protocol/git/diff/word-diff.js"
import { BOLD } from "../../../terminal/text-attributes.js"
import type { LineRow } from "../file-rows.js"
import { gutterColumns, rowBreaks, shownLine, withoutTabs } from "../layout.js"
import type { ReviewPalette, RowState } from "./palette.js"
import type { Piece } from "./syntax.js"

const SIGNS = { add: "+", remove: "-", same: " " } as const satisfies { readonly [Kind in LineRow["change"]]: string }

interface LineLook {
  readonly row: LineRow
  readonly digits: number
  /** The columns of the code. */
  readonly width: number
  readonly state: RowState
  /** The pointer is on the number, where a press starts a comment. */
  readonly offersComment: boolean
  readonly pieces: readonly Piece[] | undefined
  readonly marks: Marks
  /** The part that the person drags over. */
  readonly marked: readonly [start: number, end: number] | undefined
  readonly palette: ReviewPalette
  readonly markedColors: { readonly fg: RGBA; readonly bg: RGBA }
}

const holds = (ranges: Marks, at: number): boolean => ranges.some(([start, end]) => at >= start && at < end)

/** Splits the pieces wherever a changed word or the marked part starts or ends. */
function cutPieces(pieces: readonly Piece[], edges: readonly number[]): (Piece & { readonly at: number })[] {
  const parts: (Piece & { at: number })[] = []
  let offset = 0
  for (const piece of pieces) {
    const end = offset + piece.text.length
    let at = offset
    for (const edge of [...edges, end]) {
      const stop = Math.min(edge, end)
      if (stop > at) parts.push({ ...piece, text: piece.text.slice(at - offset, stop - offset), at })
      at = Math.max(at, stop)
    }
    offset = end
  }
  return parts
}

/** Continues a line on the next rows, under its code and not under its number. */
function wrapped(chunks: readonly TextChunk[], width: number, indent: readonly TextChunk[]): TextChunk[] {
  const breaks = rowBreaks(chunks.map(({ text }) => text).join(""), width)
  if (breaks.length === 0) return [...chunks]
  const result: TextChunk[] = []
  let offset = 0
  let next = 0
  for (const chunk of chunks) {
    const end = offset + chunk.text.length
    let at = offset
    for (; next < breaks.length && (breaks[next] ?? end) < end; next++) {
      const stop = breaks[next] ?? end
      if (stop > at) result.push({ ...chunk, text: chunk.text.slice(at - offset, stop - offset) })
      // A chunk of its own, so that the fill of a changed word does not run into the indent.
      result.push(...indent)
      at = stop
    }
    result.push({ ...chunk, text: chunk.text.slice(at - offset) })
    offset = end
  }
  return result
}

/** One code line as the view draws it, over as many rows as it needs. */
export function lineText(look: LineLook): StyledText {
  const { row, digits, width, state, palette, marks, marked } = look
  const { change } = row
  const active = state !== "plain"
  const number = (line: number | undefined) => String(line ?? "").padStart(digits)
  const { text, cut } = shownLine(row.text)
  // The highlighter leaves out a line that is too long, and a drawn line can be shorter than the code.
  const colored = look.pieces?.reduce((length, piece) => length + piece.text.length, 0) === text.length ? look.pieces : undefined
  const edges = [...marks.flat(), ...(marked ?? [])].toSorted((a, b) => a - b)
  const code = cutPieces(colored ?? [{ text }], edges).map((part): TextChunk => {
    const isMarked = marked !== undefined && part.at >= marked[0] && part.at < marked[1]
    const isWord = holds(marks, part.at)
    const chunk = stFg(isMarked ? look.markedColors.fg : part.color ?? palette.text[change])(withoutTabs(part.text))
    const fill = isMarked ? look.markedColors.bg : isWord ? palette.word[change] : undefined
    if (fill) return stBg(fill)(chunk)
    return isWord ? { ...chunk, attributes: BOLD } : chunk
  })
  if (cut) code.push(stFg(palette.cut)(cut))
  const bar = look.offersComment ? "+" : active ? "▌" : " "
  const gutter = palette.gutter[change]
  const band = (chunk: TextChunk) => gutter ? stBg(gutter)(chunk) : chunk
  const numbers = stFg(active || change !== "same" ? palette.numberActive : palette.number)(`${number(row.old)} ${number(row.new)}`)
  return new StyledText([
    band(stFg(palette.bar)(bar)), band(numbers),
    stFg(palette.sign[change])(` ${SIGNS[change]} `),
    ...wrapped(code, width, [band(stFg(palette.bar)(`\n${bar.padEnd(gutterColumns(digits) - 4)}`)), stFg(palette.number)("   ")]),
  ])
}
