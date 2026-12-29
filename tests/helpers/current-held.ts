import { hold, IDLE, READING, type Held } from "../../src/protocol/client/runtime/reading/reading.js"

/** `value` as the answer for the scope that is wanted, or a scope that has not answered when it is undefined. */
export function currentHeld<Value>(value: Value | undefined): Held<Value> {
  return hold<Value>(IDLE, "wanted", value === undefined ? READING : { kind: "ready", value })
}
