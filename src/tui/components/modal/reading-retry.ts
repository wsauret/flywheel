import { offersRetry, type Held } from "../../../protocol/runtime/reading.js"

/** The key that reads a failed value again, in a modal whose letters type into a field. */
export const READING_RETRY_HOTKEY = "ctrl+r"

/** Whether `event` asks to read `held` again. The key acts only while the modal offers Retry. */
export function asksRetry(event: { readonly name: string; readonly ctrl?: boolean | undefined }, held: Held<unknown>): boolean {
  return offersRetry(held) && event.ctrl === true && event.name.toLowerCase() === "r"
}
