/** Whether `value` is one of the listed `values`, for a value of a wider type than theirs. `Array.includes` takes only
 *  the element type, so call it directly when the value already has that type. */
export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  const candidates: readonly unknown[] = values
  return candidates.includes(value)
}
