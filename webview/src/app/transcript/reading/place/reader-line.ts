/** The sizes that a row had in one layout. */
export interface RowLayout {
  /** The width of the pane, whose steps give each row more or less room above its text. */
  readonly pane: number
  readonly width: number
  readonly height: number
}

/** A character of a row's text, which names the line that holds it in every
 *  layout of the row. */
interface TextPlace {
  readonly node: Node
  readonly at: number
}

/** The box of the characters from `start` to `end` of a text node. */
function textBox(node: Node, start: number, end: number): DOMRect | undefined {
  const range = node.ownerDocument?.createRange()
  range?.setStart(node, start)
  range?.setEnd(node, end)
  return range?.getBoundingClientRect()
}

/** The first character under `parent` whose line reaches below `edge`. A part
 *  that ends above it is skipped whole, and hidden text has no height. */
function firstTextBelow(parent: Node, edge: number): TextPlace | undefined {
  for (const node of parent.childNodes) {
    if (node.nodeType !== 3) {
      const box = node instanceof Element ? node.getBoundingClientRect() : undefined
      const found = box === undefined || (box.height > 0 && box.bottom <= edge) ? undefined : firstTextBelow(node, edge)
      if (found) return found
      continue
    }
    const reaches = (end: number) => {
      const box = textBox(node, 0, end)
      return box !== undefined && box.height > 0 && box.bottom > edge
    }
    let end = node.textContent?.length ?? 0
    if (end === 0 || !reaches(end)) continue
    for (let above = 0; end - above > 1;) {
      const middle = Math.floor((above + end) / 2)
      if (reaches(middle)) end = middle
      else above = middle
    }
    return { node, at: end - 1 }
  }
  return undefined
}

/** Runs `read` while `row` has the layout of an earlier `width`. */
function atWidth<Result>(row: HTMLElement, width: number, read: () => Result): Result {
  row.style.setProperty("width", `${width}px`)
  row.style.setProperty("max-width", "none")
  try { return read() } finally {
    row.style.removeProperty("width")
    row.style.removeProperty("max-width")
  }
}

/** Keeps the line at the reader's top edge through changes of the pane's width,
 *  which wrap the text of a row again.
 *
 *  A scroll event and a delta measure no text. The width change itself finds
 *  the line, in the row's earlier layout. The place then holds the same
 *  character until the reader moves, so a pane that a person drags narrow and
 *  wide again does not lose a part of a line at each step. An edge is how far
 *  the reader's top edge is below the top of the row. */
export function createReaderLine() {
  let held: (TextPlace & { readonly row: HTMLElement; readonly below: number; edge: number }) | undefined
  const lineTop = (row: HTMLElement, { node, at }: TextPlace): number | undefined => {
    if (!row.contains(node) || at >= (node.textContent?.length ?? 0)) return undefined
    const box = textBox(node, at, at + 1)
    return box === undefined || box.height === 0 ? undefined : box.top - row.getBoundingClientRect().top
  }
  const find = (row: HTMLElement, laid: RowLayout, edge: number) => atWidth(row, laid.width, () => {
    const { top, height } = row.getBoundingClientRect()
    // The pane has its new width here, so what the row's height still differs by is the room above the text.
    const earlier = edge + height - laid.height
    const place = firstTextBelow(row, top + earlier)
    const line = place && lineTop(row, place)
    return place === undefined || line === undefined ? undefined : { ...place, row, edge, below: line - earlier }
  })
  return {
    /** The reader is at `edge` of `row`. Another place than the held one drops its line. The browser rounds an offset. */
    at(row: HTMLElement, edge: number) { if (held && (held.row !== row || Math.abs(held.edge - edge) > 1)) held = undefined },
    /** How far the line at `edge` moved in `row` since the layout `laid`. Nothing for a row that starts below
     *  the edge, or that has no text there. */
    rewrapped(row: HTMLElement, laid: RowLayout, edge: number): number | undefined {
      if (edge <= 0) return undefined
      let top = held && lineTop(row, held)
      if (top === undefined) {
        held = find(row, laid, edge)
        top = held && lineTop(row, held)
      }
      if (held === undefined || top === undefined) return undefined
      held.edge = top - held.below
      return held.edge - edge
    },
    reset() { held = undefined },
  }
}
