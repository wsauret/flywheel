import type { BaseRenderable, ScrollBoxRenderable } from "@opentui/core"

/** The selection drag's hold on the transcript: whether a press started in
 *  it, the pointer as a drag moves past an edge, and the drag's end. */
export interface TranscriptSelectionAutoScroll {
  readonly contains: (target: BaseRenderable | null) => boolean
  readonly update: (x: number, y: number) => void
  readonly stop: () => void
}

/** A selection drag past the transcript's edge. OpenTUI scrolls the box
 *  toward the pointer; the selection focus follows the pointer clamped into
 *  the viewport, so the selection grows with every scrolled row. `active` and
 *  `focus` let the scroll controller adopt that scroll as explicit input. */
export function createSelectionAutoScroll(
  element: () => ScrollBoxRenderable | undefined,
  updateSelection: (current: ScrollBoxRenderable, x: number, y: number) => void,
) {
  let pointer: { readonly x: number; readonly y: number } | undefined

  function focus(e: ScrollBoxRenderable): void {
    if (!pointer) return
    const right = e.viewport.x + Math.max(0, e.viewport.width - 1)
    const bottom = e.viewport.y + Math.max(0, e.viewport.height - 1)
    const x = Math.max(e.viewport.x, Math.min(pointer.x, right))
    const y = Math.max(e.viewport.y, Math.min(pointer.y, bottom))
    updateSelection(e, x, y)
  }

  function contains(target: BaseRenderable | null): boolean {
    const e = element()
    if (!e) return false
    for (let current = target; current; current = current.parent) if (current === e) return true
    return false
  }

  function update(x: number, y: number): void {
    const e = element()
    if (!e) return
    pointer = { x, y }
    e.updateAutoScroll(x, y)
    focus(e)
  }

  function stop(): void {
    pointer = undefined
    element()?.stopAutoScroll()
  }

  return { active: () => pointer !== undefined, focus, contains, update, stop }
}
