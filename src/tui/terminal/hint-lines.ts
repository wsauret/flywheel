import { displayWidth } from "./text.js"

/** The separator that joins key hints on one line. */
export const HINT_SEPARATOR = " · "

/** Authored hint rows without ` · ` separate their hints by two or more spaces. */
const SPACED_SEPARATOR = / {2,}/
const SPACED_JOIN = "  "

/** Packs whole hints, in order, into lines no wider than `width` columns,
 *  joined by `separator`, so no hint is cut (PI-INTERACTION-192). A hint
 *  splits only when it is wider than a line by itself, such as a sentence:
 *  it then takes lines of its own, broken at its spaces. */
export function wrapHints(hints: readonly string[], width: number, separator = HINT_SEPARATOR): string[] {
  const lines: string[] = []
  let run: string[] = []
  for (const hint of hints) {
    if (displayWidth(hint) <= width) { run.push(hint); continue }
    lines.push(...pack(run, width, separator), ...pack(hint.split(" "), width, " "))
    run = []
  }
  return [...lines, ...pack(run, width, separator)]
}

/** Joins `parts` greedily into lines no wider than `width` columns. */
function pack(parts: readonly string[], width: number, separator: string): string[] {
  const lines: string[] = []
  for (const part of parts) {
    const joined = lines.length === 0 ? undefined : `${lines[lines.length - 1]}${separator}${part}`
    if (joined !== undefined && displayWidth(joined) <= width) lines[lines.length - 1] = joined
    else lines.push(part)
  }
  return lines
}

/** Wraps each authored hint row that does not fit in `width` columns at its
 *  own separators: ` · ` when the row has one, else runs of two or more
 *  spaces, which the packed lines keep. A row that fits, such as a blank row
 *  or a single hint, stays one line. */
export function wrapHintRows(rows: readonly string[], width: number): string[] {
  return rows.flatMap((row) => {
    if (displayWidth(row) <= width) return [row]
    return row.includes(HINT_SEPARATOR) ? wrapHints(row.split(HINT_SEPARATOR), width) : wrapHints(row.split(SPACED_SEPARATOR), width, SPACED_JOIN)
  })
}
