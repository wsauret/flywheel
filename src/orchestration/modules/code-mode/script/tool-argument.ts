// Copied from opencode packages/codemode/src/codemode/tool-runtime.ts:1035-1084 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e
// (MIT, THIRD-PARTY-NOTICES.md). The exact slice is in the script tests. Edits: the two imports, the export, the
// lint suppression, and an index signature in place of `Record`.
import { HostFailure, type Json } from "psychoscript/effect"

/**
 * A tool argument as JSON, as `JSON.stringify` would give it, with a few departures so a mistake is not a silent `{}`:
 * an Error gives its name, message, and own fields, a Set its items, a URLSearchParams its query string, and
 * binary values ask to be encoded first. A `__proto__` key is dropped.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a value that model-written Code Mode code passes to a host function
export const toJson = (value: unknown): Json | undefined => {
  if (value === undefined || typeof value === "function") return undefined
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value !== "object") return undefined
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (value instanceof URL) return value.href
  if (value instanceof URLSearchParams) return value.toString()
  if (value instanceof Headers) return Object.fromEntries(value)
  if (value instanceof ArrayBuffer) {
    throw new HostFailure(
      "InvalidDataValue",
      "An ArrayBuffer cannot cross to a tool; pass text instead, e.g. `new TextDecoder().decode(buffer)` or `new Uint8Array(buffer).toBase64()`.",
    )
  }
  if (value instanceof Uint8Array) {
    throw new HostFailure(
      "InvalidDataValue",
      "A Uint8Array cannot cross to a tool; pass text instead, e.g. `new TextDecoder().decode(bytes)` or `bytes.toBase64()`.",
    )
  }
  if (ArrayBuffer.isView(value)) {
    const kind = value.constructor.name || "TypedArray"
    const article = /^[AEIO]/.test(kind) ? "An" : "A"
    throw new HostFailure(
      "InvalidDataValue",
      `${article} ${kind} cannot cross to a tool; pass plain values instead, e.g. \`Array.from(values)\`.`,
    )
  }
  const items = Array.isArray(value) ? value : value instanceof Set ? [...value] : undefined
  if (items !== undefined) return Array.from(items, (item) => toJson(item) ?? null)
  const out: { [key: string]: Json } = {}
  const fields: Array<readonly [string, unknown]> =
    value instanceof Error
      ? [["name", value.name], ["message", value.message], ...Object.entries(value)]
      : value instanceof Map || value instanceof RegExp
        ? []
        : Object.entries(value)
  for (const [key, item] of fields) {
    if (key === "__proto__") continue
    const json = toJson(item)
    if (json !== undefined) out[key] = json
  }
  return out
}
