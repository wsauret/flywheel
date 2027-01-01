import { diffArrays } from "diff"

import { parsePatch, type DiffRow, type ParsedPatch } from "../../../../src/protocol/git/diff/patch.js"
import type { Side } from "../../../../src/protocol/modules/review/anchors.js"

/** The changed lines past which a refresh counts as another text: matching them all would hold up the page. */
const CARRIED_EDITS = 2000

/** One file's patch, where each row keeps its id for as long as its line is in the patch. A row index and a line
 *  number move when lines arrive above them, so what must follow a line refers to it by id. */
export interface PatchLines {
  readonly patch: ParsedPatch
  readonly ids: readonly number[]
  readonly indexOf: ReadonlyMap<number, number>
  /** The widest line in columns, with a tab as four. */
  readonly columns: number
}

let lastId = 0

/** What makes a row the same row after a refresh. An added line that a commit makes unchanged is still that line. */
const rowKey = (row: DiffRow) => row.kind === "hunk" ? `@${row.section}` : `${row.change === "remove" ? "-" : "+"}${row.text}`

export function readPatchLines(text: string, previous?: PatchLines): PatchLines {
  const patch = parsePatch(text)
  const parts = previous && diffArrays(previous.patch.rows.map(rowKey), patch.rows.map(rowKey), { maxEditLength: CARRIED_EDITS })
  const ids: number[] = []
  if (previous && parts) {
    let from = 0
    for (const part of parts) {
      if (part.added) for (let added = 0; added < part.count; added++) ids.push(++lastId)
      else {
        if (!part.removed) ids.push(...previous.ids.slice(from, from + part.count))
        from += part.count
      }
    }
  } else for (const _row of patch.rows) ids.push(++lastId)
  let columns = 0
  for (const row of patch.rows) if (row.kind === "line") columns = Math.max(columns, row.text.replaceAll("\t", "    ").length)
  return { patch, ids, indexOf: new Map(ids.map((id, index) => [id, index])), columns }
}

/** Only the screen pairs replacements. Anchors, highlights and line choices use the original patch indexes. */
export function displayRows(lines: PatchLines, split: boolean) {
  const { rows } = lines.patch
  const slots: { index: number; partner?: number }[] = []
  const position: number[] = []
  const ids: number[] = []
  const append = (index: number, partner?: number) => {
    position[index] = slots.length
    if (partner !== undefined) position[partner] = slots.length
    ids.push(lines.ids[index]!)
    slots.push(partner === undefined ? { index } : { index, partner })
  }
  const change = (i: number) => {
    const row = rows[i]
    return row?.kind === "line" ? row.change : undefined
  }
  for (let i = 0; i < rows.length;) {
    if (!split || change(i) !== "remove") {
      append(i++)
      continue
    }
    let right = i
    while (change(right) === "remove") right++
    const end = right
    while (i < end) append(i++, change(right) === "add" ? right++ : undefined)
    i = right
  }
  return { ids, slots, position }
}

/** Lines of one side, by the ids of their rows, in the order of the file. */
export interface LineSpan {
  readonly side: Side
  readonly ids: readonly number[]
}

/** Where a span stands in a patch: its rows by index, and its line numbers, all inclusive. */
export interface PlacedSpan {
  readonly side: Side
  readonly first: number
  readonly last: number
  readonly line: number
  readonly endLine: number
}

/** The span from row `origin` to row `to`, in either direction. It stops at the edge of the hunk that holds `origin`,
 *  because the lines between two hunks are hidden: a comment cannot quote them, and is found again only by lines that
 *  stand together. */
export function spanBetween(lines: PatchLines, side: Side, origin: number, to: number): LineSpan {
  const ids: number[] = []
  const by = to < origin ? -1 : 1
  for (let index = origin; index !== to + by; index += by) {
    const row = lines.patch.rows[index]
    const id = lines.ids[index]
    if (id === undefined || row?.kind !== "line") break
    if (row[side] !== undefined) ids.push(id)
  }
  return { side, ids: by === 1 ? ids : ids.toReversed() }
}

/** Where `span` stands now, or undefined when a line of it changed, left, or arrived inside it. */
export function placeSpan(lines: PatchLines, span: LineSpan): PlacedSpan | undefined {
  const first = lines.indexOf.get(span.ids[0] ?? 0)
  const last = lines.indexOf.get(span.ids.at(-1) ?? 0)
  if (first === undefined || last === undefined) return undefined
  const now = spanBetween(lines, span.side, first, last)
  if (now.ids.length !== span.ids.length || now.ids.some((id, index) => id !== span.ids[index])) return undefined
  const line = lineNumber(lines, first, span.side)
  const endLine = lineNumber(lines, last, span.side)
  return line === undefined || endLine === undefined ? undefined : { side: span.side, first, last, line, endLine }
}

function lineNumber(lines: PatchLines, index: number, side: Side): number | undefined {
  const row = lines.patch.rows[index]
  return row?.kind === "line" ? row[side] : undefined
}

/** The text of the span's lines, which finds a comment again after they move. */
export function spanText(lines: PatchLines, span: LineSpan): string[] {
  return span.ids.flatMap(id => {
    const row = lines.patch.rows[lines.indexOf.get(id) ?? -1]
    return row?.kind === "line" ? [row.text] : []
  })
}

/** How a person reads a span: `line 12`, or `lines 12 to 15`. The old side says so, because its numbers can repeat
 *  those of the new side. */
export function spanLabel(span: Pick<PlacedSpan, "side" | "line" | "endLine">): string {
  const lines = span.endLine > span.line ? `lines ${span.line} to ${span.endLine}` : `line ${span.line}`
  return span.side === "old" ? `${lines} before the change` : lines
}
