import type { ToolStateChanges, ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"

// The executor loads this file at every start, so nothing here may import the interpreter, which only a Code
// Mode Worker loads.

/** The most characters of keys and JSON that one branch keeps. */
export const MAX_STORE_TOTAL_CHARS = 1024 * 1024

export function size(key: string, json: string | undefined): number {
  return json === undefined ? 0 : key.length + json.length
}

export function storedSize(stored: ReadonlyMap<string, string>): number {
  let chars = 0
  for (const [key, json] of stored) chars += key.length + json.length
  return chars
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
