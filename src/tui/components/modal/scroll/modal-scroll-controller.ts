import type { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { createSignal, type Accessor } from "solid-js"
import { patchScrollBoxLayoutHooks } from "./scrollbox-layout-hooks.js"

export interface ModalScrollController {
  readonly hasAbove: Accessor<boolean>
  readonly hasBelow: Accessor<boolean>
  readonly hasOverflow: Accessor<boolean>
  attach: (renderable: ScrollBoxRenderable) => void
  detach: () => void
  scrollBy: (rows: number) => void
  pageBy: (direction: -1 | 1) => void
  scrollTo: (row: number) => void
  /** Reveal one descendant of the scrollbox whose row offset is not known,
   *  because the rows above it have variable height. One that is taller than
   *  the viewport shows from its start, where its name is. With `preferTop`, the
   *  content's first row also stays in view whenever the descendant fits
   *  below it, so a heading above a focused row is not scrolled away. With
   *  `heading`, that element above the descendant shows too when both fit. The
   *  reveal applies again when the viewport changes size, until a scroll
   *  through this controller replaces it. */
  scrollIntoView: (element: Renderable, options?: { readonly preferTop?: boolean; readonly row?: number; readonly heading?: Renderable | undefined }) => void
  /** Whether a screen row lies inside the scrollbox viewport. */
  showsScreenRow: (screenY: number) => boolean
  /** Keep one mounted descendant at its current screen row across the next
   *  layout. `inView` names a descendant whose first row then still shows
   *  when it showed before, such as the selected row in a viewport that shrinks. */
  preserveAnchor: (element: Renderable, inView?: Renderable) => void
  /** An explicit destination replaces any pending reader-position correction. */
  releaseAnchor: () => void
  /** Find the first supplied descendant whose header intersects the viewport. */
  firstVisible: (elements: readonly Renderable[]) => Renderable | undefined
  reset: () => void
}

type ScrollTarget =
  | { readonly kind: "row"; readonly row: number }
  | { readonly kind: "element"; readonly element: Renderable; readonly preferTop: boolean; readonly row: number | undefined; readonly heading: Renderable | undefined; pending: boolean }

/** The scroll that brings one span into a viewport along one axis, with
 *  positions relative to the viewport's start. It moves the least, but a span
 *  that does not fit shows its start. OpenTUI's scrollChildIntoView shows the
 *  end of such a span or leaves it where it is, which hides the name of a
 *  tall row. */
function nearestDelta(start: number, end: number, viewportSize: number): number {
  // Before its first layout an element has no place (NaN), which fails every comparison and scrolls nothing.
  if (start < 0 || end - start >= viewportSize) return start
  return end > viewportSize ? end - viewportSize : 0
}

/** Scrolls by a number of rows and stops at the first one. OpenTUI keeps a
 *  relative scroll past the top as a debt until the next frame that lays out,
 *  and takes it off the scroll that follows, such as the reveal of a row. */
function scrollRows(scroll: ScrollBoxRenderable, rows: number): void {
  scroll.scrollBy(Math.max(rows, -scroll.scrollTop))
}

/** Where `element` starts, relative to the viewport of `scroll`, or undefined
 *  when it is not in the box. Native local layouts are current before paint,
 *  but descendant screen coordinates are not published until that
 *  descendant's own layout hook. */
function placeOf(scroll: ScrollBoxRenderable, element: Renderable): { readonly top: number; readonly left: number } | undefined {
  let top = -scroll.scrollTop
  let left = -scroll.scrollLeft
  let descendant: Renderable | null = element
  while (descendant !== scroll) {
    if (!descendant) return undefined
    const layout = descendant.getLayout()
    top += layout.top + descendant.translateY
    left += layout.left + descendant.translateX
    descendant = descendant.parent
  }
  return { top, left }
}

/** Owns a modal scrollbox across lazy mounting, layout, and viewport changes. */
export function createModalScrollController(): ModalScrollController {
  const [hasAbove, setHasAbove] = createSignal(false)
  const [hasBelow, setHasBelow] = createSignal(false)
  const [hasOverflow, setHasOverflow] = createSignal(false)
  let renderable: ScrollBoxRenderable | undefined
  let resetPending = true
  let target: ScrollTarget | undefined
  let restoreHooks: (() => void) | undefined
  let anchor: { readonly element: Renderable; readonly inView: Renderable | undefined; screenY: number; frames: number } | undefined
  let appliedViewport = { width: 0, height: 0 }

  const sync = (): void => {
    if (!renderable) {
      setHasAbove(false)
      setHasBelow(false)
      setHasOverflow(false)
      return
    }
    const maxTop = Math.max(0, renderable.scrollHeight - renderable.viewport.height)
    setHasOverflow(maxTop > 0)
    setHasAbove(renderable.scrollTop > 0)
    setHasBelow(renderable.scrollTop < maxTop)
  }
  // Element targets survive their first paint to realign after viewport
  // resizing. Row destinations apply once against the first painted layout,
  // so a jump to the end does not become follow-on scrolling.
  const applyTarget = (scroll: ScrollBoxRenderable): void => {
    appliedViewport = { width: scroll.viewport.width, height: scroll.viewport.height }
    if (target?.kind === "row") scroll.scrollTo(target.row)
    else if (target?.kind === "element") {
      const element = target.element
      // The row can leave between the reveal and the layout that settles it.
      if (element.isDestroyed) { target = undefined; return }
      const place = placeOf(scroll, element)
      if (!place) return
      const { left } = place
      // A row target reveals one row of the element, such as an editor's caret line.
      const start = place.top + (target.row ?? 0)
      const bottom = start + (target.row === undefined ? element.getLayout().height : 1)
      const heading = target.heading && !target.heading.isDestroyed ? placeOf(scroll, target.heading) : undefined
      const top = heading && bottom - heading.top <= scroll.viewport.height ? heading.top : start
      if (target.preferTop && bottom + scroll.scrollTop <= scroll.viewport.height) {
        scroll.scrollTo({ x: scroll.scrollLeft, y: 0 })
        return
      }
      const x = nearestDelta(left, left + element.getLayout().width, scroll.viewport.width)
      const y = nearestDelta(top, bottom, scroll.viewport.height)
      if (x !== 0 || y !== 0) scroll.scrollBy({ x, y })
    }
  }
  /** Gives up the anchor when holding it would hide the first row of what must stay in view. */
  const keepInView = (scroll: ScrollBoxRenderable): void => {
    const place = anchor?.inView && !anchor.inView.isDestroyed ? placeOf(scroll, anchor.inView) : undefined
    const delta = place ? nearestDelta(place.top, place.top + 1, scroll.viewport.height) : 0
    if (delta === 0) return
    anchor = undefined
    scroll.scrollBy(delta)
    sync()
  }
  const afterLayout = (scroll: ScrollBoxRenderable): void => {
    const update = (): void => {
      if (renderable !== scroll || scroll.isDestroyed) return
      applyTarget(scroll)
      sync()
    }
    queueMicrotask(update)
    setTimeout(update, 0)
  }
  const seek = (next: ScrollTarget): void => {
    anchor = undefined
    target = next
    if (!renderable) return
    applyTarget(renderable)
    sync()
    afterLayout(renderable)
  }

  const showsScreenRow = (screenY: number): boolean =>
    renderable !== undefined && screenY >= renderable.viewport.screenY && screenY < renderable.viewport.screenY + renderable.viewport.height

  return {
    hasAbove,
    hasBelow,
    hasOverflow,
    attach: (scroll) => {
      restoreHooks?.()
      renderable = scroll
      const restoreAnchor = (): void => {
        if (renderable !== scroll || !anchor) return
        const delta = anchor.element.screenY - anchor.screenY
        if (delta !== 0) {
          scroll.scrollBy(delta)
          anchor.screenY = anchor.element.screenY
        }
        sync()
      }
      restoreHooks = patchScrollBoxLayoutHooks(scroll, {
        onFrame: () => {
          const due = target
          if (due && (due.kind === "row" || due.pending || scroll.viewport.width !== appliedViewport.width || scroll.viewport.height !== appliedViewport.height)) {
            applyTarget(scroll)
            if (due.kind === "row") target = undefined
            else due.pending = false
            sync()
          }
          restoreAnchor()
          keepInView(scroll)
          if (anchor && --anchor.frames <= 0) anchor = undefined
        },
        onResize: () => { if (anchor) restoreAnchor(); else sync() },
      })
      if (resetPending) {
        scroll.scrollTo(0)
        resetPending = false
      }
      applyTarget(scroll)
      sync()
      afterLayout(scroll)
    },
    detach: () => {
      restoreHooks?.()
      restoreHooks = undefined
      anchor = undefined
      renderable = undefined
      sync()
    },
    scrollBy: (rows) => {
      target = undefined
      anchor = undefined
      if (!renderable) return
      scrollRows(renderable, rows)
      sync()
      afterLayout(renderable)
    },
    pageBy: (direction) => {
      target = undefined
      anchor = undefined
      if (!renderable) return
      scrollRows(renderable, direction * renderable.viewport.height)
      sync()
      afterLayout(renderable)
    },
    scrollTo: (row) => seek({ kind: "row", row }),
    scrollIntoView: (element, options) => seek({ kind: "element", element, preferTop: options?.preferTop ?? false, row: options?.row, heading: options?.heading, pending: true }),
    showsScreenRow,
    preserveAnchor: (element, inView) => {
      target = undefined
      const scroll = renderable
      if (!scroll) return
      anchor = { element, inView: inView && showsScreenRow(inView.screenY) ? inView : undefined, screenY: element.screenY, frames: 2 }
      const restore = (): void => {
        if (renderable !== scroll || scroll.isDestroyed || anchor?.element !== element) return
        const delta = element.screenY - anchor.screenY
        if (delta !== 0) {
          scroll.scrollBy(delta)
          anchor.screenY = element.screenY
        }
        sync()
      }
      queueMicrotask(restore)
    },
    releaseAnchor: () => { anchor = undefined },
    firstVisible: (elements) => {
      if (!renderable) return
      const top = renderable.viewport.screenY
      const bottom = top + renderable.viewport.height
      return elements.find(element => element.screenY < bottom && element.screenY + element.height > top)
    },
    reset: () => {
      target = undefined
      anchor = undefined
      resetPending = true
      if (renderable) {
        renderable.scrollTo(0)
        resetPending = false
      }
      sync()
    },
  }
}
