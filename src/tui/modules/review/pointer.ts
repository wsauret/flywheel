import { createMemo, createSignal } from "solid-js"
import { headerKey, pathOf } from "./files.js"
import { gutterColumns, offsetAt, viewedLabel, type LineItem, type Placed } from "./layout.js"
import type { TextPoint } from "./marked-text.js"
import type { ReviewState } from "./state.js"

const WHEEL_ROWS = 3

/** What the mouse does in the diff: a drag on the numbers comments, and a drag on the code copies. All places are columns
 *  and rows of the diff on screen. */
export function createPointer(review: ReviewState) {
  const { column, place, marked } = review
  /** The row of the pointer while it is on the numbers. */
  const [hoverRow, setHoverRow] = createSignal<number>()
  let press: { readonly on: "numbers" | "code"; readonly from: TextPoint } | undefined

  const lineAt = (y: number): Placed<LineItem> | undefined => {
    const found = column.column().at(place.top() + Math.max(0, Math.min(y, review.geometry().height - 1)))
    return found?.item.kind === "line" ? { item: found.item, row: found.row } : undefined
  }
  const pointAt = (x: number, y: number): TextPoint | undefined => {
    const line = lineAt(y)
    if (!line) return undefined
    const across = Math.max(0, x - gutterColumns(column.digits()))
    return { key: line.item.key, offset: offsetAt(line.item.entry.row.text, column.codeWidth(), place.top() + y - line.row, across) }
  }
  const hovered = createMemo(() => { const y = hoverRow(); return y === undefined ? undefined : lineAt(y)?.item.key })
  const onNumbers = (x: number) => x < gutterColumns(column.digits()) - 2
  /** A press on column `x` of screen row `y` of the diff. */
  const pointerDown = (x: number, y: number, extend: boolean) => {
    review.clearNotice()
    review.forgetRemove()
    setHoverRow(undefined)
    marked.clear()
    const top = review.pinned()
    const found = y === 0 && top !== undefined ? column.column().get(headerKey(top)) : column.column().at(place.top() + y)
    if (!found || place.top() + y >= column.column().rows) return
    const from = pointAt(x, y)
    if (review.target()) {
      // A stray press never costs the person their text. The code can still be marked and copied.
      if (from && !onNumbers(x)) press = { on: "code", from }
      else review.say("Save or close the comment first")
      return
    }
    review.list.focus(false)
    const { item } = found
    if (item.kind === "file") {
      if (y === found.row - place.top() && item.height > 1) return
      const path = pathOf(item.key)
      const right = review.geometry().diffWidth - 1
      if (x >= right - viewedLabel(false).length && x < right) review.toggleViewed(path)
      else review.toggleFile(path)
    }
    else if (item.kind === "gap") { place.goTo(found); void review.openGap({ item, row: found.row }) }
    else if (item.kind === "comment") { if (place.cursorKey() === item.key) review.editComment(item.comment); else place.goTo(found) }
    else if (item.kind === "line" && from) {
      if (extend) { place.extend(found.row < (place.cursor()?.row ?? 0) ? -1 : 1, found.row); return }
      if (onNumbers(x)) {
        const row = item.entry.row
        const side = row.new === undefined || (x < column.digits() + 2 && row.old !== undefined) ? "old" : "new"
        place.goTo(found, { side })
      }
      press = { on: onNumbers(x) ? "numbers" : "code", from }
    }
  }
  /** A drag above or under the diff brings one more row with each move. */
  const pointerDrag = (x: number, y: number) => {
    if (!press) return
    const { height } = review.geometry()
    if (y < 1) place.scrollBy(-1, false)
    else if (y >= height) place.scrollBy(1, false)
    const row = Math.max(1, Math.min(y, height - 1))
    if (press.on === "numbers") {
      const at = place.top() + row
      const cursor = place.cursor()
      if (cursor && (at < cursor.row || at >= cursor.row + cursor.item.height)) place.extend(at < cursor.row ? -1 : 1, at)
      return
    }
    const to = pointAt(x, row)
    if (to) marked.mark(press.from, to)
  }
  const pointerUp = () => {
    const ended = press
    press = undefined
    if (!ended) return
    if (ended.on === "numbers") review.comment()
    else if (marked.marked()) void review.host.copy(marked.text()).then(review.say)
    else if (!review.target()) place.goTo(column.column().get(ended.from.key))
  }

  return {
    hovered, pointerDown, pointerDrag, pointerUp,
    hover: (x: number, y: number) => setHoverRow(!review.target() && onNumbers(x) ? y : undefined),
    leave: () => setHoverRow(undefined),
    scrollBy: (by: 1 | -1) => place.scrollBy(by * WHEEL_ROWS, !review.target() && place.place().anchor === undefined),
  }
}
