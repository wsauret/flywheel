import { untrack } from "solid-js"

import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { rowHolding, rowIndex, type TranscriptViewRow } from "../../../../client/session/residents/tool-runs.js"
import { captureReaderAnchor, readerGroupOffset, type RenderedRow } from "../../transcript-scroll.js"
import type { HeldViewport } from "./held-viewport.js"
import { createReaderLine, type RowLayout } from "./reader-line.js"
import type { ClientViewState } from "../../../../client/session/view-state.js"

/** The window the transcript shows: its blocks, the absolute index of the
 *  first, and whether older history exists before it. */
export type PresentedWindow = Pick<ClientViewState, "blocks" | "hasBefore"> & { readonly start: number | null }

/** Tracks the reader's target in the presented window. A selection holds the
 *  line in view, but the row still supplies the saved block index. */
export function createReaderTargets(viewport: HeldViewport, shown: () => PresentedWindow, rows: () => readonly TranscriptViewRow[]) {
  let selectedLine: HTMLElement | undefined
  const readerLine = createReaderLine()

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
    const { top } = scroller.getBoundingClientRect()
    const groupOffset = readerGroupOffset(control.element, top)
    let edge = top - control.top + (readerTop === undefined ? 0 : readerTop - viewport.scrollTop)
    readerLine.at(control.element, edge)
    let laid: RowLayout | undefined
    let offset = 0
    let rewrapped = 0
    // Another width of the pane or the row lays out the text of the row again,
    // and the line at the reader's edge then holds the position. A hidden row
    // has no width.
    const offsetIn = (row: HTMLElement | undefined, next: RowLayout) => {
      const before = offset
      offset = groupOffset() + rewrapped
      if (next.width === 0) return offset
      const moved = row === control.element && laid !== undefined && (next.pane !== laid.pane || next.width !== laid.width)
        ? readerLine.rewrapped(row, laid, edge) : undefined
      laid = next
      if (moved === undefined) return offset
      rewrapped += before + moved - offset
      edge += moved
      offset = before + moved
      return offset
    }
    return captureReaderAnchor(viewport, {
      get isConnected() { return holder()?.isConnected ?? false },
      getBoundingClientRect(pane: Pick<DOMRect, "top" | "width">) {
        const row = holder() ?? undefined
        const box = row?.getBoundingClientRect()
        return { top: (box ?? control).top + offsetIn(row, { pane: pane.width, width: box?.width ?? 0, height: box?.height ?? 0 }) }
      },
    }, readerTop)
  }

  return { watchSelection, onScroll, indexOfRow, capture, reset() { selectedLine = undefined; readerLine.reset() } }
}
