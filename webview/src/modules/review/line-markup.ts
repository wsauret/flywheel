import { decodeHTMLStrict } from "entities/decode"

import type { ParsedPatch } from "../../../../src/protocol/git/diff/patch.js"
import { wordChanges, type Marks } from "../../../../src/protocol/git/diff/word-diff.js"
import { renderCode } from "../../app/transcript/blocks/text/markdown.js"

/** A run of a line's text in one syntax colour. */
interface Piece { readonly text: string; readonly classes: string }

/** The markup of every row's code, by row index: syntax colours with the changed words marked. Each side is coloured
 *  as one text, so a comment or a string that opens on one line colours the lines after it. */
export function rowMarkup(patch: ParsedPatch, language: string | undefined): readonly string[] {
  const old = pieceLines(renderCode(patch.old.join("\n"), language))
  const now = pieceLines(renderCode(patch.new.join("\n"), language))
  const marks = wordChanges(patch.rows)
  return patch.rows.map((row, index) => {
    if (row.kind === "hunk") return ""
    const pieces = row.newIndex === undefined ? old[row.oldIndex ?? -1] : now[row.newIndex]
    return pieceMarkup(pieces ?? [{ text: row.text, classes: "" }], marks.get(index) ?? [])
  })
}

/** Cuts highlighted markup at its line ends, where a colour can span several lines. */
function pieceLines(html: string): Piece[][] {
  let line: Piece[] = []
  const lines = [line]
  const open: string[] = []
  for (const [token, opened, text] of html.matchAll(/<span class="([^"]*)">|<\/span>|([^<]+)/g)) {
    if (opened !== undefined) open.push(opened)
    else if (text === undefined) open.pop()
    else for (const [index, part] of decodeHTMLStrict(token).split("\n").entries()) {
      if (index > 0) lines.push(line = [])
      if (part !== "") line.push({ text: part, classes: open.join(" ") })
    }
  }
  return lines
}

function pieceMarkup(pieces: readonly Piece[], marks: Marks): string {
  let html = ""
  let at = 0
  for (const { text, classes } of pieces) {
    const end = at + text.length
    let inner = ""
    let from = at
    for (const [start, stop] of marks) {
      if (stop <= from || start >= end) continue
      const begin = Math.max(start, from)
      const close = Math.min(stop, end)
      inner += `${renderCode(text.slice(from - at, begin - at))}<mark>${renderCode(text.slice(begin - at, close - at))}</mark>`
      from = close
    }
    inner += renderCode(text.slice(from - at))
    html += classes === "" ? inner : `<span class="${classes}">${inner}</span>`
    at = end
  }
  return html
}
