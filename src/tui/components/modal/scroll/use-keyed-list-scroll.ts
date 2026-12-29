import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, onCleanup, type Accessor } from "solid-js"

/** Holds the reader's place in a list whose lines have keys (PI-INTERACTION-098). The box scrolls to the cursor when
 *  the cursor goes to another key or the person navigates, and keeps a cursor that was in view in view. A
 *  publication otherwise holds the top line, and a list at its top stays at its top. */
export function useKeyedListScroll(deps: {
  scrollbox: Accessor<ScrollBoxRenderable | undefined>
  /** One key for each line of the list. */
  keys: Accessor<readonly string[]>
  /** The last line of the selected row. */
  cursor: Accessor<number>
  /** The first line to show with the selected row, such as its heading. */
  anchor: Accessor<number>
  height: Accessor<number>
  /** Changes on each navigation by the person, such as a query edit, which can leave the cursor on the same key. */
  navigationRevision?: Accessor<number | undefined>
}): void {
  let previousKeys: readonly string[] = []
  let previousSelection: string | undefined
  let previousHeight = 0
  let previousRevision: number | undefined
  let previousBox: ScrollBoxRenderable | undefined
  // The offset requested for the next layout and not applied yet. It is an
  // offset into previousKeys, so a second change before that layout keeps
  // the same top row.
  let plannedTop: number | undefined
  // The box whose next layout applies plannedTop.
  let planned: ScrollBoxRenderable | undefined
  onCleanup(() => { plannedTop = undefined })
  createEffect(() => {
    const keys = deps.keys()
    const cursor = deps.cursor()
    const anchor = deps.anchor()
    const height = deps.height()
    const revision = deps.navigationRevision?.()
    const scrollbox = deps.scrollbox()
    const selection = keys[cursor]
    const top = plannedTop ?? scrollbox?.scrollTop ?? 0
    const topKey = previousKeys[Math.floor(top)]
    const rowsChanged = keys.length !== previousKeys.length || keys.some((key, index) => key !== previousKeys[index])
    const nextTop = !rowsChanged ? Math.floor(top) : topKey === undefined ? -1 : keys.indexOf(topKey)
    const retainedTop = (rowsChanged || selection === previousSelection) && nextTop >= 0 ? nextTop + top - Math.floor(top) : undefined
    const previousLine = previousSelection === undefined ? -1 : previousKeys.indexOf(previousSelection)
    const wasInView = previousLine >= top && previousLine < top + previousHeight
    const navigated = revision !== previousRevision
    const follows = wasInView || selection !== previousSelection || navigated || scrollbox !== previousBox
    previousKeys = keys
    previousSelection = selection
    previousHeight = height
    previousRevision = revision
    previousBox = scrollbox
    if (!scrollbox || height <= 0 || keys.length === 0) {
      plannedTop = undefined
      return
    }
    let target = top === 0 && (cursor < height || !wasInView) ? 0 : retainedTop ?? top
    if (follows) {
      const firstVisible = navigated || retainedTop === undefined ? anchor : cursor
      if (firstVisible < target) target = firstVisible
      else if (cursor > target + height - 1) target = Math.max(0, cursor - height + 1)
    }
    plannedTop = target
    // Scroll only after the frame lays out the new rows, before it paints.
    // OpenTUI keeps a box that scrolls to a position at or past its laid-out
    // content height pinned to the end, so a scroll made before the rows
    // that replace a shorter list exist leaves the box at the bottom.
    // That layout can also change the height, which runs this effect again,
    // so the one callback applies the last target in the same frame.
    if (planned === scrollbox) return
    planned = scrollbox
    scrollbox.afterLayout(() => {
      if (planned !== scrollbox) return
      const lastTop = plannedTop
      planned = undefined
      plannedTop = undefined
      if (lastTop !== undefined) scrollbox.scrollTo(lastTop)
    })
  })
}
