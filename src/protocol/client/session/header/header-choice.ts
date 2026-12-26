import { headerReadingIds } from "./header-composition.js"
import type { KernelHeaderReadingId } from "./session-readings.js"

/** The readings that a project's header shows until the person changes that project's choice (PI-INTERACTION-232). */
export const DEFAULT_HEADER: readonly KernelHeaderReadingId[] = ["project", "context", "money-spent", "subscription-value", "time", "token-speed"]

/** How many whole tabs the terminal header always shows in a project until the person changes it there (PI-INTERACTION-235). */
export const DEFAULT_HEADER_TABS = 1

/** One edit of the chosen readings. It names what the person did, not the list
 *  that results, so an edit that waits for an earlier one keeps both. */
export type HeaderChange =
  /** Shows a reading after every chosen one. */
  | { readonly kind: "add"; readonly id: string }
  | { readonly kind: "remove"; readonly id: string }
  /** Moves a chosen reading in front of `before`, or to the end for null. */
  | { readonly kind: "move"; readonly id: string; readonly before: string | null }
  /** Shows the default readings, and keeps the ids that this build does not know after them. */
  | { readonly kind: "reset" }

/** The stored list after `change`: `choice` itself when the edit changes
 *  nothing, such as a move of a reading that another client removed. Every
 *  edit keeps an id that this build does not know, and only a reset moves it. */
export function changeHeaderChoice(choice: readonly string[], change: HeaderChange): readonly string[] {
  const next = changed(choice, change)
  return next.length === choice.length && next.every((id, index) => id === choice[index]) ? choice : next
}

function changed(choice: readonly string[], change: HeaderChange): readonly string[] {
  if (change.kind === "reset") {
    const known = headerReadingIds()
    return [...DEFAULT_HEADER, ...choice.filter((id) => !known.includes(id))]
  }
  const { id } = change
  if (change.kind === "add") return choice.includes(id) ? choice : [...choice, id]
  const rest = choice.filter((candidate) => candidate !== id)
  if (change.kind === "remove") return rest
  const at = change.before === null ? rest.length : rest.indexOf(change.before)
  return choice.includes(id) && at !== -1 ? rest.toSpliced(at, 0, id) : choice
}
