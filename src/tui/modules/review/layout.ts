import { displayWidth, graphemeBoundaryAtOrBefore, graphemes, wrapToWidth } from "../../terminal/text.js"
import type { ReviewComment } from "../../../protocol/modules/review/index.js"
import type { Entry, GapEntry, LineEntry } from "./file-rows.js"

/** The left frame, cursor, two numbers with a space between them, and the sign with its padding. */
export const gutterColumns = (digits: number): number => digits * 2 + 6

/** One block of the diff's column. Its height is known before it is drawn, so the view mounts only what is on screen.
 *  A key names the same block for as long as the file shows it. */
type Block =
  | { readonly kind: "file" }
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "space" }
  | { readonly kind: "hunk"; readonly text: string }
  | { readonly kind: "gap"; readonly gap: GapEntry; readonly text: string }
  | { readonly kind: "line"; readonly entry: LineEntry; readonly index: number }
  | { readonly kind: "comment"; readonly comment: ReviewComment; readonly lines: readonly string[]; readonly outdated: boolean }
  | { readonly kind: "editor"; readonly inputLines: number; readonly heading: string }

export type Item = Block & { readonly key: string; readonly height: number }
export type LineItem = Extract<Item, { kind: "line" }>

/** A block and the row where it starts. */
export interface Placed<Kind extends Item = Item> { readonly item: Kind; readonly row: number }

/** The most characters of one code line that the view draws. A minified file can hold its whole text in one line. */
const LINE_TEXT_LIMIT = 2_000
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/

interface ShownLine {
  readonly text: string
  /** Says how much of a very long line is not drawn. */
  readonly cut: string
}

/** A code line as drawn: without carriage returns, and with the rest of a very long line replaced by its size. */
export function shownLine(raw: string): ShownLine {
  const text = raw.replaceAll("\r", "")
  if (text.length <= LINE_TEXT_LIMIT) return { text, cut: "" }
  const end = graphemeBoundaryAtOrBefore(text.slice(0, LINE_TEXT_LIMIT + 1), LINE_TEXT_LIMIT)
  return { text: text.slice(0, end), cut: ` ... ${(text.length - end).toLocaleString("en-US")} more characters` }
}

const TAB = "  "
/** The renderer gives a tab a width of its own, so the view draws spaces, which it can measure. */
export const withoutTabs = (text: string): string => text.replaceAll("\t", TAB)

/** The offsets at which `text` continues on another row of `width` columns: after the last space of a row, or inside a
 *  word that takes more than half of it. */
export function rowBreaks(text: string, width: number): number[] {
  const breaks: number[] = []
  const least = Math.floor(width / 2)
  if (PRINTABLE_ASCII.test(text)) {
    for (let at = 0; text.length - at > width;) {
      const space = text.lastIndexOf(" ", at + width - 1) + 1
      breaks.push(at = space - at > least ? space : at + width)
    }
    return breaks
  }
  let used = 0
  let space: { readonly index: number; readonly used: number } | undefined
  for (const { segment, index } of graphemes(text)) {
    const columns = displayWidth(segment)
    if (used + columns > width && used > 0) {
      breaks.push(space?.index ?? index)
      used -= space?.used ?? used
      space = undefined
    }
    used += columns
    if (segment === " " && used > least) space = { index: index + 1, used }
  }
  return breaks
}

const drawnText = (raw: string): string => { const { text, cut } = shownLine(raw); return withoutTabs(text) + cut }

/** The rows that a code line takes in `width` columns. */
function lineHeight(raw: string, width: number): number {
  // Most lines fit, and a full read of each one would make a large file slow to open.
  if (raw.length * TAB.length <= width && PRINTABLE_ASCII.test(raw)) return 1
  return rowBreaks(drawnText(raw), width).length + 1
}

/** The offset in a code line of the character that is drawn at `column` of its row `row`. */
export function offsetAt(raw: string, width: number, row: number, column: number): number {
  const { text } = shownLine(raw)
  const drawn = withoutTabs(text)
  const start = row === 0 ? 0 : rowBreaks(drawnText(raw), width)[row - 1] ?? drawn.length
  let used = 0
  let target = drawn.length
  for (const { segment, index } of graphemes(drawn.slice(start))) {
    used += displayWidth(segment)
    if (used > column) { target = start + index; break }
  }
  let passed = 0
  for (let offset = 0; offset < text.length; offset++) {
    passed += text[offset] === "\t" ? TAB.length : 1
    if (passed > target) return offset
  }
  return text.length
}

/** Prose in lines of at most `width` columns. Each line of the person keeps its indent. */
export function proseLines(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => {
    const clean = withoutTabs(line)
    const indent = clean.slice(0, Math.min(clean.length - clean.trimStart().length, Math.floor(width / 2)))
    return wrapToWidth(clean, width - indent.length).map((part) => indent + part)
  })
}

/** The path cut at its start, so that the name of the file stays. */
export function pathEnd(path: string, width: number): string {
  if (displayWidth(path) <= width) return path
  let room = width - 1
  let start = path.length
  for (const { segment, index } of graphemes(path).toReversed()) {
    room -= displayWidth(segment)
    if (room < 0) break
    start = index
  }
  return `…${path.slice(start)}`
}

/** The blocks of one file. */
export interface Section {
  /** Every key of the section starts with it. */
  readonly id: string
  readonly items: readonly Item[]
  /** The first row of each block, and the row after the last one, counted from the start of the section. */
  readonly offsets: readonly number[]
  readonly places: ReadonlyMap<string, number>
}

export function sectionOf(id: string, items: readonly Item[]): Section {
  const offsets = [0]
  const places = new Map<string, number>()
  let end = 0
  for (const [index, { key, height }] of items.entries()) {
    offsets.push(end += height)
    places.set(key, index)
  }
  return { id, items, offsets, places }
}

/** The entries of an open file as blocks, for code `width` columns wide. `under` answers the blocks that stand under an
 *  entry, by its index. */
export function entryItems(id: string, entries: readonly Entry[], width: number, under: (index: number) => readonly Item[]): Item[] {
  const items: Item[] = []
  for (const [index, entry] of entries.entries()) {
    const key = id + entry.key
    if (entry.kind === "gap") {
      items.push({ kind: "gap", key, gap: entry, text: hunkRange(entries, index + 1), height: 1 })
    } else {
      if (index === 0) items.push({ kind: "hunk", key: id + "hunk", text: hunkRange(entries, index), height: 1 })
      items.push({ kind: "line", key, entry, index, height: lineHeight(entry.row.text, width) })
    }
    items.push(...under(index))
  }
  return items
}

/** Count the visible lines, not the original patch: opening a gap changes both ranges. */
function hunkRange(entries: readonly Entry[], start: number): string {
  let oldStart = 0
  let newStart = 0
  let oldCount = 0
  let newCount = 0
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index]
    if (entry?.kind !== "line") break
    const { old, new: next } = entry.row
    if (old !== undefined) { oldStart ||= old; oldCount++ }
    if (next !== undefined) { newStart ||= next; newCount++ }
  }
  return oldCount || newCount ? `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@` : ""
}

/** The last place in sorted `offsets` that starts at or before `row`. The final offset is an end, not a place. */
function placeAt(offsets: readonly number[], row: number): number {
  let low = 0
  let high = offsets.length - 2
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((offsets[middle] ?? 0) <= row) low = middle
    else high = middle - 1
  }
  return Math.max(0, low)
}

/** All sections in one column. A change of one section costs only that section and the starts of the ones after it. */
export class Column {
  readonly #starts: readonly number[]
  readonly #byId: ReadonlyMap<string, number>

  constructor(private readonly sections: readonly Section[]) {
    const starts = [0]
    let end = 0
    for (const { offsets } of sections) starts.push(end += offsets.at(-1) ?? 0)
    this.#starts = starts
    this.#byId = new Map(sections.map(({ id }, index) => [id, index]))
  }

  get rows(): number { return this.#starts.at(-1) ?? 0 }

  /** The section that a key belongs to, whether or not it still holds the block. */
  #sectionIndex(key: string): number | undefined {
    return this.#byId.get(key.slice(0, key.indexOf("\0") + 1))
  }

  itemsFor(key: string): readonly Item[] {
    const index = this.#sectionIndex(key)
    return index === undefined ? [] : this.sections[index]?.items ?? []
  }

  get(key: string): Placed | undefined {
    const section = this.#sectionIndex(key)
    const index = section === undefined ? undefined : this.sections[section]?.places.get(key)
    return section === undefined || index === undefined ? undefined : this.#placed(section, index)
  }

  /** The block that holds `row`, or the nearest one. */
  at(row: number): Placed | undefined {
    const section = placeAt(this.#starts, row)
    const found = this.sections[section]
    return found && this.#placed(section, placeAt(found.offsets, row - (this.#starts[section] ?? 0)))
  }

  // The blocks from the one at `row` on, in the given direction.
  *walk(row: number, by: 1 | -1): Generator<Placed> {
    let section = placeAt(this.#starts, row)
    let index = placeAt(this.sections[section]?.offsets ?? [], row - (this.#starts[section] ?? 0))
    while (this.sections[section]) {
      const placed = this.#placed(section, index)
      if (placed) { yield placed; index += by; continue }
      section += by
      index = by === 1 ? 0 : (this.sections[section]?.items.length ?? 0) - 1
    }
  }

  #placed(section: number, index: number): Placed | undefined {
    const item = this.sections[section]?.items[index]
    return item && { item, row: (this.#starts[section] ?? 0) + (this.sections[section]?.offsets[index] ?? 0) }
  }
}

/** Both states have the same width so the right-aligned checkbox keeps its hit area. */
export const viewedLabel = (viewed: boolean) => viewed ? " [x] Viewed " : " [ ] Viewed "

/** The columns that the diff keeps before the file list may stand beside it. */
const DIFF_LEAST = 80

export interface ReviewGeometry {
  /** The rows between the header and the footer. */
  readonly height: number
  /** The file list stands beside the diff. On a narrower terminal it opens over the diff. */
  readonly beside: boolean
  readonly listWidth: number
  readonly diffWidth: number
}

export function reviewGeometry(width: number, height: number): ReviewGeometry {
  const listWidth = Math.max(30, Math.min(42, Math.floor(width / 4)))
  const beside = width - listWidth - 1 >= DIFF_LEAST
  return { height: Math.max(1, height - 2), beside, listWidth: beside ? listWidth : width, diffWidth: beside ? width - listWidth - 1 : width }
}
