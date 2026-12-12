import type { Json } from "psychoscript/effect"
import { containsSecret } from "../../../../infra/redact-secrets.js"
import type { ToolStateChanges, ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"

// Adapted from upstream codemode prelude-source.ts:42-43,373-435 at 8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2
// (MIT, THIRD-PARTY-NOTICES.md). The exact slices are in the script tests. Adaptation ledger:
// - Typed tuples replace the JSON bridge. The caller binds store and load through Psychoscript Host.fn, which rejects non-data arguments.
// - Check decoded keys and strings for secrets. Errors show no input data and suggest no image helper.
// - Bound the pending writes as well as the live values, including deletes of missing keys.
const MAX_STORE_VALUE_CHARS = 256 * 1024
const MAX_STORE_TOTAL_CHARS = 1024 * 1024
const STORE_HINT = "store() is for small state such as IDs or summaries. Keep large data in variables, or write it to a file with a tool."

function checkSecret(text: string): void {
  if (containsSecret(text)) throw new TypeError("Cannot store a recognized secret.")
}

function checkKey(name: string, key: unknown): asserts key is string {
  if (typeof key !== "string") throw new TypeError(name + "() key must be a string")
  checkSecret(key)
}

function size(key: string, json: string | undefined): number {
  return json === undefined ? 0 : key.length + json.length
}

function storedSize(stored: ReadonlyMap<string, string>): number {
  let chars = 0
  for (const [key, json] of stored) chars += key.length + json.length
  return chars
}

/** Make synchronous globals for one execution. The snapshot holds JSON text. Only collect writes after success.
 *  Bad keys or secrets throw TypeError in the script. A quota violation throws RangeError without changing the store. */
export function makeScriptStorage(snapshot: Iterable<ToolStateSnapshot[number]>) {
  const stored = new Map(snapshot)
  const writes = new Map<string, string | undefined>()
  let storedChars = storedSize(stored)
  let pendingChars = 0

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the script supplies both arguments through the interpreter
  function store(key: unknown, value: unknown): void {
    checkKey("store", key)
    const json = value === undefined ? undefined : JSON.stringify(value, (name, item) => {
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
    writes(): ToolStateChanges {
      const entries: ToolStateChanges[number][] = []
      for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json])
      return entries
    },
  }
}

/** Make one reservation function per batch, from the snapshot all scripts read. Call in completion order
 *  with each successful script's final writes. False refuses the entire save and reserves nothing. */
export function makeStorageReservation(snapshot: Iterable<ToolStateSnapshot[number]>) {
  const base = new Map(snapshot)
  const peaks = new Map<string, number>()
  let reserved = storedSize(base)

  return (writes: ToolStateChanges): boolean => {
    if (writes.every(([, json]) => json === undefined)) return true

    // Recovery can include any subset of the completed scripts, in call order. For each key, allow the
    // largest sibling write or the base value. Only this script's own writes can rule out the base value
    // when checking subsets that include it. Never release that space for a later script.
    let required = reserved
    let next = reserved
    for (const [key, json] of writes) {
      const peak = peaks.get(key) ?? 0
      const before = Math.max(peak, size(key, base.get(key)))
      const after = Math.max(peak, size(key, json))
      required += after - before
      next += Math.max(0, after - before)
    }
    if (required > MAX_STORE_TOTAL_CHARS) return false

    for (const [key, json] of writes) {
      if (json !== undefined) peaks.set(key, Math.max(peaks.get(key) ?? 0, size(key, json)))
    }
    reserved = next
    return true
  }
}
