import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { containsSecret } from "../../../../infra/redact-secrets.js"
import type { ToolStateChanges, ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { toJson } from "./tool-argument.js"

// Adapted from upstream codemode prelude-source.ts:42-43,373-435 at 8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2
// (MIT, THIRD-PARTY-NOTICES.md). The exact slices are in the script tests. Adaptation ledger:
// - Typed tuples replace the JSON bridge. The caller binds store and load through Psychoscript Host.fn, and a value converts as a tool argument does, except that a function is refused.
// - Check decoded keys and strings for secrets. Errors show no input data and suggest no image helper.
// - Bound the pending writes as well as the live values, including deletes of missing keys.
const MAX_STORE_VALUE_CHARS = 256 * 1024
/** The most characters that one branch keeps: the keys and JSON of store(), and the saved variables in what is left. */
export const MAX_STORE_TOTAL_CHARS = 1024 * 1024
/** The keys of the tool state that hold the saved variables, which store() and load() refuse. */
export const VARIABLES_PREFIX = "flywheel:variables/"
const STORE_HINT = "store() is for small state such as IDs or summaries. Keep large data in variables, or write it to a file with a tool."

const size = (key: string, json: string | undefined): number => json === undefined ? 0 : key.length + json.length

export function storedSize(stored: ReadonlyMap<string, string>): number {
  let chars = 0
  for (const [key, value] of stored) chars += size(key, value)
  return chars
}

// The interpreter passes a program function as a marker, which toJson would leave out of the saved value.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the script supplies the value through the interpreter
function holdsFunction(value: unknown): boolean {
  if (value === Host.functionMarker) return true
  if (typeof value !== "object" || value === null) return false
  return (value instanceof Map || value instanceof Set ? [...value] : Object.values(value)).some(holdsFunction)
}

function checkSecret(text: string): void {
  if (containsSecret(text)) throw new TypeError("Cannot store a recognized secret.")
}

function checkKey(name: string, key: unknown): asserts key is string {
  if (typeof key !== "string") throw new TypeError(name + "() key must be a string")
  if (key.startsWith(VARIABLES_PREFIX)) throw new TypeError(`${name}() keys that start with "${VARIABLES_PREFIX}" are reserved.`)
  checkSecret(key)
}

/** Make synchronous globals for one execution. The snapshot holds JSON text, without the saved variables, which give
 *  way to store() data. Collect the writes only of a program that returned or threw.
 *  Bad keys, secrets or functions throw TypeError in the script. A quota violation throws RangeError without changing the store. */
export function makeScriptStorage(snapshot: Iterable<ToolStateSnapshot[number]>) {
  const stored = new Map(snapshot)
  const writes = new Map<string, string | undefined>()
  let storedChars = storedSize(stored)
  let pendingChars = 0

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the script supplies both arguments through the interpreter
  function store(key: unknown, value: unknown): void {
    checkKey("store", key)
    const data = toJson(value)
    if (holdsFunction(value)) throw new TypeError("store() cannot save a function. Declare it at the top level of a script instead: later scripts can call it.")
    const json = data === undefined ? undefined : JSON.stringify(data, (name, item) => {
      checkSecret(name)
      if (typeof item === "string") checkSecret(item)
      return item
    })
    if (json !== undefined && json.length > MAX_STORE_VALUE_CHARS) {
      throw new RangeError(`store() value has ${json.length} characters of JSON, more than the limit of ${MAX_STORE_VALUE_CHARS}. ${STORE_HINT}`)
    }
    const next = storedChars - size(key, stored.get(key)) + size(key, json)
    if (next > MAX_STORE_TOTAL_CHARS) {
      throw new RangeError(`store is full: stored values would exceed ${MAX_STORE_TOTAL_CHARS} characters of JSON. Delete keys with store(key, undefined). ${STORE_HINT}`)
    }
    // Count a key once, plus one unit per operation so even a delete has a cost.
    const previous = writes.has(key) ? key.length + 1 + (writes.get(key)?.length ?? 0) : 0
    const pending = pendingChars - previous + key.length + 1 + (json?.length ?? 0)
    if (pending > 2 * MAX_STORE_TOTAL_CHARS) throw new RangeError("Too many pending store() changes. Split the changes across scripts.")
    if (json === undefined) stored.delete(key)
    else stored.set(key, json)
    storedChars = next
    pendingChars = pending
    writes.set(key, json)
  }

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the script supplies the key through the interpreter
  function load(key: unknown): Json | undefined {
    checkKey("load", key)
    const json = stored.get(key)
    return json === undefined ? undefined : JSON.parse(json)
  }

  return {
    store,
    load,
    /** Repeats the writes of this script from before it was suspended. */
    restore(earlier: ToolStateChanges): void {
      for (const [key, json] of earlier) {
        if (json === undefined) stored.delete(key)
        else stored.set(key, json)
        writes.set(key, json)
        pendingChars += key.length + 1 + (json?.length ?? 0)
      }
      storedChars = storedSize(stored)
    },
    /** The characters that the live values take. */
    size: (): number => storedChars,
    writes(): ToolStateChanges {
      const entries: ToolStateChanges[number][] = []
      for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json])
      return entries
    },
  }
}
