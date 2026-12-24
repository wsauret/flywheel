import { Host } from "psychoscript/effect"
import type { RunContext } from "./run-context.js"

/** `store(key, value)`: saves a JSON value for later scripts, or deletes the key when the value is undefined. */
export const store = (run: RunContext) => Host.fn(([key, value]) => run.storage.store(key, value))

/** `load(key)`: a copy of the saved value, or undefined. */
export const load = (run: RunContext) => Host.fn(([key]) => run.storage.load(key))
