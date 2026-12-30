import type { Held, Unanswered } from "../../../protocol/runtime/reading.js"

/** The key that reads a failed value again, in a modal whose letters type into a field. */
export const READING_RETRY_HOTKEY = "ctrl+r"

/** What the newest read of the wanted scope came to: the reread behind a value, else the first read. It is undefined once
 *  that read answered, and while nothing is chosen. */
export function newestAttempt(held: Held<unknown>): Unanswered | undefined {
  if (held.kind === "idle") return undefined
  return held.kind === "ready" ? held.newer : held
}

/** Whether a read of the wanted scope runs now. A second one would take its place, so a repeated key and a timer wait. */
export function isReading(held: Held<unknown>): boolean {
  return newestAttempt(held)?.kind === "reading"
}

/** Whether a modal offers to read `held` again: its first read failed, or the reread behind its value did. */
export function offersRetry(held: Held<unknown>): boolean {
  return newestAttempt(held)?.kind === "failed"
}

/** Whether `event` asks to read `held` again. The key acts only while the modal offers Retry. */
export function asksRetry(event: { readonly name: string; readonly ctrl?: boolean | undefined }, held: Held<unknown>): boolean {
  return offersRetry(held) && event.ctrl === true && event.name.toLowerCase() === "r"
}
