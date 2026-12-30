import { diffArrays } from "diff"
import { patchNode } from "../../../controls/markdown-dom.js"

const isRemoved = (line: Element) => line.getAttribute("class")?.split(" ").includes("diff-del") === true
/** The text of a line is its last cell; the number and marker cells stand before it. */
const lineText = (line: Element) => (line.lastChild ?? line).textContent ?? ""
/** What makes two rows the same line. A proposal can call a line added that the landed diff shows as context, and only
 *  the landed diff knows its numbers, so neither is part of the identity. */
const lineIdentity = (line: Element) => `${isRemoved(line) ? "-" : "+"}${lineText(line)}`
/** Whether `next` is `line` after more of its text streamed in. */
const grows = (line: Element, next: Element) => isRemoved(line) === isRemoved(next) && lineText(next).startsWith(lineText(line))

/** Patches a line from its end, because number cells come and go before the text that a person can select. */
function patchLine(line: Element, next: Element): void {
  while (line.childNodes.length > next.childNodes.length) line.childNodes[0]?.remove()
  while (line.childNodes.length < next.childNodes.length) line.childNodes[0]?.before(line.ownerDocument.createElement("span"))
  patchNode(line, next)
}

/** Pairs each line of `next` that `shown` also holds, in order, with its line there. The search for the pairs is slow
 *  over lines that differ, so it leaves out each line that only one side has. */
function heldLines(shown: readonly Element[], next: readonly Element[]): Map<Element, Element> {
  const before = new Set(shown.map(lineIdentity))
  const after = new Set(next.map(lineIdentity))
  const from = shown.filter(line => after.has(lineIdentity(line)))
  const to = next.filter(line => before.has(lineIdentity(line)))
  const held = new Map<Element, Element>()
  let left = 0
  let right = 0
  for (const { added, removed, count } of diffArrays(from.map(lineIdentity), to.map(lineIdentity))) {
    if (!added && !removed) for (let index = 0; index < count; index += 1) held.set(to[right + index]!, from[left + index]!)
    if (!added) left += count
    if (!removed) right += count
  }
  return held
}

/** Replaces the lines of a diff by those of `content`. A line that both hold stays the same node, wherever other lines
 *  come or go around it, so its selection stays and the reader can be held on it. */
export function patchDiffLines(diff: Element, content: Pick<DocumentFragment, "children">): void {
  const shown = [...diff.children]
  const next = [...content.children]
  const held = heldLines(shown, next)
  const kept = new Set(held.values())
  /** The lines on screen before this place are done. */
  let place = 0
  for (const line of next) {
    const same = held.get(line)
    if (same) while (shown[place] !== same) shown[place++]?.remove()
    const current = shown[place]
    if (current && (same || (!kept.has(current) && grows(current, line)))) {
      patchLine(current, line)
      place += 1
    } else if (current) current.before(line)
    else diff.append(line)
  }
  for (const line of shown.slice(place)) line.remove()
}
