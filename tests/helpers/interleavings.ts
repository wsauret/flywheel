/** Yield every merge of two short sequences in each sequence's original order. */
export function* interleavings<const L, const R>(left: readonly L[], right: readonly R[]): Generator<(L | R)[]> {
  if (!left.length || !right.length) {
    yield [...left, ...right]
    return
  }
  for (const rest of interleavings(left.slice(1), right)) yield [left[0]!, ...rest]
  for (const rest of interleavings(left, right.slice(1))) yield [right[0]!, ...rest]
}
