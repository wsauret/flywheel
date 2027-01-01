import type { DiffRow } from "../../../../protocol/git/diff/patch.js"
import { wordChanges, type Marks } from "../../../../protocol/git/diff/word-diff.js"
import { change, isChanged, type Entry } from "../file-rows.js"

/** A longer run of changed lines is a rewrite, where marks on words say nothing. */
const RUN_LINES_MAX = 50

interface Run { readonly start: number; marks?: ReadonlyMap<number, Marks> }

const runsByFile = new WeakMap<readonly Entry[], ReadonlyMap<number, Run>>()

/** The runs that can have marks, by the index of each of their lines: removed lines directly before added ones. */
function runsOf(entries: readonly Entry[]): ReadonlyMap<number, Run> {
  const runs = new Map<number, Run>()
  for (let at = 0; at < entries.length;) {
    const start = at
    while (change(entries[at]) === "remove") at++
    const added = at
    while (change(entries[at]) === "add") at++
    if (added > start && at > added && added - start <= RUN_LINES_MAX && at - added <= RUN_LINES_MAX) {
      const run: Run = { start }
      for (let index = start; index < at; index++) runs.set(index, run)
    }
    if (at === start) at++
  }
  return runs
}

const withoutSpaces = (text: string): string => text.replaceAll(/\s+/g, "")

function marksOf(entries: readonly Entry[], start: number): ReadonlyMap<number, Marks> {
  const rows: DiffRow[] = []
  for (let index = start; isChanged(entries[index]); index++) {
    const entry = entries[index]
    if (entry?.kind === "line") rows.push(entry.row)
  }
  const marks = new Map<number, Marks>()
  const removed = rows.findIndex((row) => row.kind === "line" && row.change === "add")
  const text = (index: number) => { const row = rows[index]; return row?.kind === "line" ? withoutSpaces(row.text) : "" }
  for (const [index, found] of wordChanges(rows)) {
    const pair = index < removed ? index + removed : index - removed
    // Lines that differ only in their spaces are the same words.
    if (text(index) !== text(pair)) marks.set(start + index, found)
  }
  return marks
}

/** The changed words of the line at `index`. A run is compared when the first of its lines comes on screen. */
export function wordMarks(entries: readonly Entry[], index: number): Marks {
  let runs = runsByFile.get(entries)
  if (!runs) runsByFile.set(entries, runs = runsOf(entries))
  const run = runs.get(index)
  if (!run) return []
  run.marks ??= marksOf(entries, run.start)
  return run.marks.get(index) ?? []
}
