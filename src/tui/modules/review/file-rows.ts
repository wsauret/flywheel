import type { DiffRow } from "../../../protocol/git/diff/patch.js"

export type LineRow = Extract<DiffRow, { kind: "line" }>

/** One line of code that shows. */
export interface LineEntry { readonly kind: "line"; readonly key: string; readonly row: LineRow }

/** Lines that did not change and do not show. */
export interface GapEntry {
  readonly kind: "gap"
  readonly key: string
  /** The hidden lines by their new number. The end of a file is unknown until the whole file was read. */
  readonly from: number
  readonly to: number | undefined
  /** The function or section that the lines after the gap are in, when Git names it. */
  readonly section: string
  /** Whether lines show before and after the gap. */
  readonly before: boolean
  readonly after: boolean
}

export type Entry = LineEntry | GapEntry

export const change = (entry: Entry | undefined) => entry?.kind === "line" ? entry.row.change : undefined
export const isChanged = (entry: Entry | undefined): boolean => { const kind = change(entry); return kind === "add" || kind === "remove" }

/** Git's own number of kept lines around a change. Fewer of them after the last change mean that the file ends there. */
const CONTEXT_LINES = 3
/** A gap of at most this many lines opens whole. */
const OPEN_WHOLE_MAX = 40
/** A larger gap opens this many lines from each end that touches lines that show. */
const OPEN_PART = 20

/** A line by its number: on the new side, or on the old side for a removed line. It stays the same when hidden lines
 *  open around it. */
export const lineKey = (row: Pick<LineRow, "old" | "new">): string => row.new === undefined ? `o${row.old}` : `n${row.new}`

const gap = (entry: Omit<GapEntry, "kind" | "key">): GapEntry => ({ kind: "gap", key: `g${entry.from}`, ...entry })

/** The rows of a patch, with a gap in place of each head of a hunk. `ends` is false for a file that has no hidden lines
 *  after its last change, such as an added one. */
export function patchEntries(rows: readonly DiffRow[], ends: boolean): Entry[] {
  const entries: Entry[] = []
  let next = 1
  let kept = 0
  for (const row of rows) {
    if (row.kind === "hunk") {
      if (row.newStart > next) entries.push(gap({ from: next, to: row.newStart - 1, section: row.section, before: entries.length > 0, after: true }))
      continue
    }
    entries.push({ kind: "line", key: lineKey(row), row })
    if (row.new !== undefined) next = row.new + 1
    kept = row.change === "same" ? kept + 1 : 0
  }
  if (ends && kept >= CONTEXT_LINES) entries.push(gap({ from: next, to: undefined, section: "", before: true, after: false }))
  return entries
}

/** The entries of a file whose every line is known. A kept line shows when `shows` holds its new number. */
export function wholeEntries(rows: readonly DiffRow[], shows: (line: number) => boolean, sectionAt: (line: number) => string): Entry[] {
  const entries: Entry[] = []
  let from: number | undefined
  let last = 0
  const close = (after: boolean): void => {
    if (from !== undefined) entries.push(gap({ from, to: last, section: after ? sectionAt(last + 1) : "", before: entries.length > 0, after }))
    from = undefined
  }
  for (const row of rows) {
    if (row.kind === "hunk") continue
    if (row.change === "same" && row.new !== undefined && !shows(row.new)) {
      from ??= row.new
      last = row.new
      continue
    }
    close(true)
    entries.push({ kind: "line", key: lineKey(row), row })
  }
  close(false)
  return entries
}

/** The lines that one press on a gap opens, by their new number. */
export function openedLines({ from, to, before, after }: { readonly from: number; readonly to: number; readonly before: boolean; readonly after: boolean }): readonly (readonly [from: number, to: number])[] {
  if (to - from < OPEN_WHOLE_MAX) return [[from, to]]
  return [...(before ? [[from, from + OPEN_PART - 1] as const] : []), ...(after ? [[to - OPEN_PART + 1, to] as const] : [])]
}

/** What a gap says. */
export function gapWords({ from, to, section }: GapEntry): string {
  if (to === undefined) return "⋯ the rest of the file"
  const count = to - from + 1
  return `⋯ ${count.toLocaleString("en-US")} unchanged line${count === 1 ? "" : "s"}${section ? `  ${section.trim()}` : ""}`
}
