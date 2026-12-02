/** Binary min-heap over a dense array: `heap[0]` is the least item under
 *  `compare`. A caller that needs a max-heap passes the reversed comparator.
 *  `compare` must be a total order; equal items may leave in any order. */
type Compare<T> = (a: T, b: T) => number

/** Inserts `item`. */
export function heapPush<T>(heap: T[], item: T, compare: Compare<T>): void {
  let index = heap.length
  heap.push(item)
  while (index > 0) {
    const parentIndex = (index - 1) >> 1
    // SAFETY: parentIndex is inside the dense heap below index.
    const parent = heap[parentIndex]!
    if (compare(item, parent) >= 0) break
    heap[index] = parent
    index = parentIndex
  }
  heap[index] = item
}

/** Removes and returns the least item of a non-empty heap. */
export function heapPop<T>(heap: T[], compare: Compare<T>): T {
  // SAFETY: callers pop only a non-empty heap.
  const top = heap[0]!
  // SAFETY: the heap held top, so pop removes an item.
  const last = heap.pop()!
  if (heap.length > 0) heapReplaceTop(heap, last, compare)
  return top
}

/** Replaces the least item of a non-empty heap with `item` and moves it
 *  down to its place. */
export function heapReplaceTop<T>(heap: T[], item: T, compare: Compare<T>): void {
  let index = 0
  while (index * 2 + 1 < heap.length) {
    let childIndex = index * 2 + 1
    // SAFETY: the loop bounds the left child within the dense heap.
    let child = heap[childIndex]!
    if (childIndex + 1 < heap.length) {
      // SAFETY: the branch bounds the right child within the dense heap.
      const right = heap[childIndex + 1]!
      if (compare(right, child) < 0) {
        childIndex += 1
        child = right
      }
    }
    if (compare(item, child) <= 0) break
    heap[index] = child
    index = childIndex
  }
  heap[index] = item
}
