import type { ToolResult } from "../types.js"

/** A decoded JSON value as the data of a script call's result, where a value that JSON cannot hold reads as null. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a value that a JSON Schema of model-written code decoded
export function toScriptValue(value: unknown): NonNullable<ToolResult["scriptValue"]> | null {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (typeof value === "object" && value !== null)) return value
  return null
}
