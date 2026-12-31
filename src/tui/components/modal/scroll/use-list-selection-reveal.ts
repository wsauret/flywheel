import type { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, on, onCleanup, untrack, type Accessor } from "solid-js"
import { createModalScrollController, type ModalScrollController } from "./modal-scroll-controller.js"

/** A list whose rows are elements of any height. */
interface ElementList {
  readonly elements: (viewport: ScrollBoxRenderable) => readonly Renderable[]
  /** The element that names the selected row. It shows whole, or from its start when it is taller than the viewport. */
  readonly selected: (viewport: ScrollBoxRenderable) => Renderable | undefined
  /** The heading right above the selected row. It shows with the row when both fit. */
  readonly heading?: (viewport: ScrollBoxRenderable) => Renderable | undefined
}

/** A list that knows its lines and scrolls to them itself. */
interface LineList {
  /** One key for each line. */
  readonly fixedKeys: Accessor<readonly string[]>
  /** The fixed key of the selected line. A list at its top stays at its top
   *  while the selected line stays in view, so lines that a data change adds
   *  above the selection show, such as a chat that moves into the first
   *  group. Otherwise, when a data change moves the selected line while it
   *  is in view, it keeps its screen line, so the selection never leaves the
   *  screen; else the top line keeps its place. When the selected line leaves
   *  while it is in view, the line that takes the selection comes into view. */
  readonly selectedKey: Accessor<string | undefined>
  /** Scrolls to the selected line, and answers whether there is one. */
  readonly reveal: (viewport: ScrollBoxRenderable) => boolean
}

/** Attachment and explicit navigation authorize reveal. Publications and layout
 *  can finish a pending request, but otherwise preserve the reader's anchor. */
export function useListSelectionReveal(deps: {
  /** Share the attached controller with manual scrolling commands. */
  controller?: ModalScrollController
  viewport: Accessor<ScrollBoxRenderable | undefined>
  revision: Accessor<number>
  layout: Accessor<unknown>
} & (ElementList | LineList)): void {
  const renderer = useRenderer()
  const scroll = deps.controller ?? createModalScrollController()
  let pending = true
  let completion: (() => void) | undefined
  let anchorCompletion: (() => void) | undefined
  let previousKeys: readonly string[] = []
  let previousSelected: string | undefined
  const selectedKey = (): string | undefined => "reveal" in deps ? deps.selectedKey() : undefined
  const cancel = (): void => {
    if (completion) renderer.off("frame", completion)
    completion = undefined
  }
  const releaseAnchor = (): void => {
    scroll.releaseAnchor()
    if (anchorCompletion) renderer.off("frame", anchorCompletion)
    anchorCompletion = undefined
  }
  const reveal = (viewport: ScrollBoxRenderable): boolean => {
    if ("reveal" in deps) return deps.reveal(viewport)
    const element = deps.selected(viewport)
    if (element) scroll.scrollIntoView(element, { heading: deps.heading?.(viewport) })
    return element !== undefined
  }
  const complete = (): void => untrack(() => {
    const viewport = deps.viewport()
    if (!pending || !viewport || !reveal(viewport)) return
    cancel()
    completion = () => {
      completion = undefined
      if (deps.viewport() === viewport) {
        reveal(viewport)
        pending = false
      }
    }
    renderer.once("frame", completion)
  })
  createEffect(on(deps.viewport, (viewport) => {
    if (viewport) scroll.attach(viewport)
    onCleanup(scroll.detach)
  }))
  createEffect(on([deps.viewport, deps.revision], () => {
    previousSelected = untrack(selectedKey)
    cancel()
    releaseAnchor()
    pending = true
    complete()
  }))
  createEffect(on(deps.layout, () => {
    releaseAnchor()
    const keys = "reveal" in deps ? deps.fixedKeys() : undefined
    const oldKeys = previousKeys
    const oldSelected = previousSelected
    const selected = untrack(selectedKey)
    if (keys) previousKeys = keys
    previousSelected = selected
    if (pending) { complete(); return }
    untrack(() => {
      const viewport = deps.viewport()
      if (!viewport) return
      if (keys) {
        const top = viewport.scrollTop
        const line = Math.floor(top)
        const selectedLine = oldSelected === undefined ? -1 : oldKeys.indexOf(oldSelected)
        // The height the reader saw decides what was in view. The height
        // after this layout is known only on the next frame, so the restore
        // reads it again there and keeps a selection that was in view inside
        // a viewport that shrank.
        const inView = selectedLine >= line && selectedLine < line + viewport.viewport.height && keys.includes(selected ?? "")
        if (line === 0 && !inView) return
        const selectedIndex = keys.indexOf(selected ?? "")
        const anchorLine = inView && selected === oldSelected ? selectedLine : line
        const key = oldKeys[anchorLine]
        const index = key === undefined ? -1 : keys.indexOf(key)
        if (index >= 0 || inView) {
          const restore = () => {
            const height = viewport.viewport.height
            const kept = line === 0 && selectedIndex < height ? 0 : index < 0 ? top : Math.max(0, index - (anchorLine - line)) + top - line
            viewport.scrollTo(inView ? Math.min(Math.max(kept, selectedIndex - height + 1), selectedIndex) : kept)
          }
          restore()
          anchorCompletion = restore
          renderer.once("frame", restore)
        }
        return
      }
      if ("reveal" in deps) return
      const anchor = scroll.firstVisible(deps.elements(viewport))
      if (anchor) scroll.preserveAnchor(anchor, deps.selected(viewport))
    })
  }))
  onCleanup(cancel)
  onCleanup(releaseAnchor)
}
