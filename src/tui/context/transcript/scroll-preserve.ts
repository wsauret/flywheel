import type { Renderable } from "@opentui/core"
import { createContext, useContext } from "solid-js"

/** How a row keeps the reader's place in the view that shows it. */
export interface ScrollPreserveChannel {
  /** Runs a change that the reader asked for, such as a toggle, with the top of the view kept in place. */
  readonly preserveScroll: (mutate: () => void) => void
  /** The source line at the top of a detached reader's view, if it belongs to this text. */
  readonly readingLine: (text: Renderable) => number | undefined
  /** Moves that anchor when the same line has a different number in the replacement text. */
  readonly moveReadingLine: (text: Renderable, line: number) => void
  /** Keeps a laid-out `row` where it is on screen through its next layout, for
   *  a reader away from the tail who has it in view. */
  readonly holdRow: (row: Renderable) => void
  /** Gives a laid-out `row` above the view the top of the view if the next
   *  layout takes away the row that a reader away from the tail has there,
   *  because `row` now stands for it. */
  readonly standIn: (row: Renderable, covers: (text: Renderable) => boolean) => void
}

/** The channel of a view that keeps no place. */
export const plainScroll: ScrollPreserveChannel = { preserveScroll: (mutate) => mutate(), readingLine: () => undefined, moveReadingLine: () => {}, holdRow: () => {}, standIn: () => {} }

const ScrollPreserveContext = createContext(plainScroll)

export const ScrollPreserveProvider = ScrollPreserveContext.Provider

export function useScrollPreserve(): ScrollPreserveChannel {
  return useContext(ScrollPreserveContext)
}
