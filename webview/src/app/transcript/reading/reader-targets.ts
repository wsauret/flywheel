import { untrack } from "solid-js"

import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { rowHolding, rowIndex, type TranscriptViewRow } from "../../../client/session/residents/tool-runs.js"
import { captureReaderAnchor, readerGroupOffset, type RenderedRow } from "../transcript-scroll.js"
import type { HeldViewport } from "./held-viewport.js"
import type { ClientViewState } from "../../../client/session/view-state.js"

/** The window the transcript shows: its blocks, the absolute index of the
 *  first, and whether older history exists before it. */
export type PresentedWindow = Pick<ClientViewState, "blocks" | "hasBefore"> & { readonly start: number | null }

/** Tracks the reader's target in the presented window. A selection holds the
 *  line in view, but the row still supplies the saved block index. */
export function createReaderTargets(viewport: HeldViewport, shown: () => PresentedWindow, rows: () => readonly TranscriptViewRow[]) {
  let selectedLine: HTMLElement | undefined

  // Resolve the selection when it changes, not on every token.
  const watchSelection = (target: HTMLElement, changed: () => void) => {
    const selectionChanged = () => {
      const selection = target.ownerDocument.getSelection()
      const focus = selection?.isCollapsed ? null : selection?.focusNode
      const line = focus && target.contains(focus)
        ? focus.parentElement?.closest<HTMLElement>(".diff-line, .diff-file-header") ?? undefined : undefined
      if (line === selectedLine) return
      selectedLine = line
      changed()
    }
    target.ownerDocument.addEventListener("selectionchange", selectionChanged)
    return () => target.ownerDocument.removeEventListener("selectionchange", selectionChanged)
  }

  const onScroll = (scroller: HTMLElement) => {
    if (!selectedLine) return
    const bounds = selectedLine.getBoundingClientRect()
    const screen = scroller.getBoundingClientRect()
    if (bounds.bottom <= screen.top || bounds.top >= screen.bottom) selectedLine = undefined
  }

  const indexOfRow = (control: RenderedRow): number | undefined => {
    const window = untrack(shown)
    return rowIndex(untrack(rows), window.blocks, window.start, control.id)
  }

  /** Keeps the selection or the row at `index` in place through the next layout
   *  change. `readerTop` is the offset the reader is at, when the viewport
   *  cannot reach it yet. */
  const capture = (scroller: HTMLElement, control: RenderedRow | undefined, index: number | undefined, readerTop?: number) => {
    if (selectedLine?.isConnected) return captureReaderAnchor(viewport, selectedLine)
    if (!control) return undefined
    const window = untrack(shown)
    const block = index === undefined || window.start === null ? undefined : window.blocks[index - window.start]
    const blockId = block === undefined ? undefined : blockIdentity(block)
    // Settling replaces hidden work with its fold line. Keep the same
    // block's new holder at the reader's previous position.
    const holder = () => {
      if (control.element.isConnected || blockId === undefined) return control.element
      const id = rowHolding(untrack(rows), blockId)
      return id === undefined ? undefined : scroller.querySelector<HTMLElement>(`.row[data-block="${CSS.escape(id)}"]`)
    }
    // A group that closes takes its rows away, and its heading then holds the
    // reader's position. The group and its rows rise as they enter the page, so
    // the part's place is its layout offset, which carries no animation.
    const groupOffset = readerGroupOffset(control.element, scroller.getBoundingClientRect().top)
    return captureReaderAnchor(viewport, {
      get isConnected() { return holder()?.isConnected ?? false },
      getBoundingClientRect: () => ({ top: (holder()?.getBoundingClientRect() ?? control).top + groupOffset() }),
    }, readerTop)
  }

  return { watchSelection, onScroll, indexOfRow, capture, reset() { selectedLine = undefined } }
}
