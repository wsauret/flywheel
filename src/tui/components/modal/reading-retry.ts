import { newerOf, type Held } from "../../../protocol/client/runtime/reading/reading.js"

/** The key that reads a failed value again, in a modal whose letters type into a field. */
export const READING_RETRY_HOTKEY = "ctrl+r"

/** Whether a modal offers to read `held` again: its first read failed, or the reread behind its value did. */
export function offersRetry(held: Held<unknown>): boolean {
  return (held.kind === "ready" ? newerOf(held) : held)?.kind === "failed"
}

/** Whether `event` asks to read `held` again. The key acts only while the modal offers Retry. */
export function asksRetry(event: { readonly name: string; readonly ctrl?: boolean | undefined }, held: Held<unknown>): boolean {
  return offersRetry(held) && event.ctrl === true && event.name.toLowerCase() === "r"
}
