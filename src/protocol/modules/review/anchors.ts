// Where review comments show in a file's diff. Adapted from the source that THIRD-PARTY-NOTICES.md credits for this path:
// comments have no replies, and a comment needs all of its quoted lines, not only the last one, also at its own number.

import type { DiffRow } from "../../git/diff/patch.js"

/** The side of a diff: the old text (removed and kept lines) or the new one (added and kept lines). */
export type Side = "old" | "new"

/** The most lines that a comment quotes. */
export const QUOTE_LINES_MAX = 50

/** Where a comment is: lines `line` to `endLine` (1-based, both included) of one side of a file, and the text of the
 *  lines that the diff showed there, which finds the comment again after the lines move. */
export interface ReviewAnchor {
  readonly path: string
  readonly side: Side
  readonly line: number
  readonly endLine: number
  readonly quote: readonly string[]
}

/** The comments under each row, by the row's index, and those outside the visible rows. Only the frame can prove a quote is gone. */
export interface PlacedComments<C> {
  readonly at: ReadonlyMap<number, readonly C[]>
  readonly outside: readonly C[]
}

/** Only a checked, absent quote is outdated. A loading or filtered diff is not evidence. */
export function isOutdated(frame: { readonly outdated?: readonly string[] } | null, comment: { readonly id: string }) {
  return frame?.outdated?.includes(comment.id) === true
}

type FileAnchor = Omit<ReviewAnchor, "path">

/** Places a file's `comments` among the `rows` of its diff, each under the last line of its span. */
export function placeComments<C extends { readonly anchor: FileAnchor }>(rows: readonly DiffRow[], comments: readonly C[]): PlacedComments<C> {
  const at = new Map<number, C[]>()
  const outside: C[] = []
  for (const comment of comments) {
    const row = lastRowOf(rows, comment.anchor)
    if (row === undefined) {
      outside.push(comment)
      continue
    }
    const placed = at.get(row)
    if (placed) placed.push(comment)
    else at.set(row, [comment])
  }
  return { at, outside }
}

/** The row of the span's last line where the quoted lines stand together closest to their old number. */
function lastRowOf(rows: readonly DiffRow[], { side, line, endLine, quote }: FileAnchor): number | undefined {
  if (!quote.length || quote.length > QUOTE_LINES_MAX || quote.length !== endLine - line + 1) return undefined
  const onSide = rows.flatMap((row, index) => {
    const number = row.kind === "line" ? row[side] : undefined
    return row.kind === "line" && number !== undefined ? [{ index, number, text: row.text }] : []
  })
  let found: { readonly row: number; readonly distance: number } | undefined
  for (const [start, first] of onSide.entries()) {
    const moved = first.number - line
    if (found !== undefined && Math.abs(moved) >= found.distance) continue
    if (!quote.every((text, offset) => {
      const row = onSide[start + offset]
      return row?.number === first.number + offset && row.text === text
    })) continue
    const last = onSide[start + quote.length - 1]
    if (last) found = { row: last.index, distance: Math.abs(moved) }
  }
  return found?.row
}
