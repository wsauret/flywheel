import { countThatFit } from "../../../protocol/client/session/header/header-composition.js"

/** The rows of the terminal header: a blank row, the text, and the rule. */
export const HEADER_ROWS = 3

export const TAB_GAP = 1
/** Every tab has this width, whatever the count of tabs and the free room, so
 *  a value that changes in the readings never resizes a tab. */
export const TAB_WIDTH = 20
export const ARROW_WIDTH = 1
export const NEW_TAB_WIDTH = 3
/** One arrow of the switcher that replaces the tabs. */
export const SWITCH_WIDTH = 3

/** The line between the tabs and the readings. */
export const LINE_WIDTH = 1
/** The blank column on each side of a reading's text. */
export const READING_PADDING = 1
/** The dot before each reading but the first. It belongs to that reading's
 *  block, so the blocks touch and leave no dead column (PI-INTERACTION-232). */
export const READING_DOT = "·"

/** The columns of the switcher's place text, such as `1/4`, at any place. */
export function switchPlaceColumns(open: number): number {
  return 2 * String(open).length + 1
}

/** The columns that `count` whole tabs of `open` take with their controls. No
 *  whole tab leaves the switcher (PI-INTERACTION-235). */
function tabColumns(count: number, open: number): number {
  if (open === 0) return TAB_GAP + NEW_TAB_WIDTH
  if (count === 0) return 2 * SWITCH_WIDTH + switchPlaceColumns(open) + NEW_TAB_WIDTH
  const arrows = count < open ? 2 * (TAB_GAP + ARROW_WIDTH) : 0
  return count * (TAB_WIDTH + TAB_GAP) - TAB_GAP + arrows + TAB_GAP + NEW_TAB_WIDTH
}

/** How many whole tabs of `open` show in `columns` with their controls. */
export function wholeTabs(columns: number, open: number): number {
  if (tabColumns(open, open) <= columns) return open
  const forTabs = columns - 2 * (TAB_GAP + ARROW_WIDTH) - TAB_GAP - NEW_TAB_WIDTH
  return Math.max(0, Math.floor((forTabs + TAB_GAP) / (TAB_WIDTH + TAB_GAP)))
}

export interface HeaderLayout {
  /** Whether a reading has text, which gives the row its line. */
  readonly line: boolean
  /** The columns left of the line, or all columns when no reading has text. */
  readonly tabsColumns: number
  readonly tabsShown: number
  /** How many readings show, from the first. */
  readonly readingsShown: number
}

/** Shares the header's row (PI-INTERACTION-233, PI-INTERACTION-235). The tabs
 *  that the person keeps come first, or as many as the row holds, then the
 *  readings that fit, and the room that is left shows more whole tabs.
 *  A layout that kept `tabsShown` tabs instead would be the same layout, which
 *  is why a drag of the line can save the count on screen.
 *  `readings` is the columns of each block that has text, in order. */
export function layoutHeader(input: { readonly columns: number; readonly open: number; readonly keep: number; readonly readings: readonly number[] }): HeaderLayout {
  const { open, readings } = input
  const line = readings.length > 0
  const columns = input.columns - (line ? LINE_WIDTH : 0)
  const kept = Math.min(input.keep, wholeTabs(columns, open))
  const readingsShown = countThatFit(readings, columns - tabColumns(kept, open))
  const tabsColumns = Math.max(0, columns - readings.slice(0, readingsShown).reduce((sum, width) => sum + width, 0))
  return { line, tabsColumns, tabsShown: wholeTabs(tabsColumns, open), readingsShown }
}
