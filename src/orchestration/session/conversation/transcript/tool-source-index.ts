import { ProjectionPageError } from "../../../../infra/substrate/projection/projection-pages.js"

/** A failed lazy page read discards the index that read it. */
function guarded<R>(invalidate: () => void, read: () => R): R {
  try { return read() } catch (error) {
    if (error instanceof ProjectionPageError) invalidate()
    throw error
  }
}

/** Tool tables only insert and replace. A published revision retains the old
 * values of changed keys, not a copy of the table. Insertion order makes the
 * first `size` keys the exact key set of that revision. */
class Revision<T> implements ReadonlyMap<string, T> {
  readonly size: number
  readonly #before = new Map<string, T | undefined>()
  #next?: Revision<T>

  constructor(private readonly live: Map<string, T>, private readonly invalidate: () => void) {
    this.size = live.size
  }

  get(key: string): T | undefined {
    if (this.#before.has(key)) return this.#before.get(key)
    for (let revision = this.#next; revision; revision = revision.#next) {
      if (revision.#before.has(key)) return revision.#before.get(key)
    }
    return guarded(this.invalidate, () => this.live.get(key))
  }

  replace(key: string, value: T) {
    if (!this.#before.has(key)) this.#before.set(key, guarded(this.invalidate, () => this.live.get(key)))
    guarded(this.invalidate, () => this.live.set(key, value))
  }

  publish(): Revision<T> {
    if (!this.#before.size) return this
    this.#next = new Revision(this.live, this.invalidate)
    return this.#next
  }

  has(key: string): boolean { return this.get(key) !== undefined }

  *keys(): MapIterator<string> {
    if (!this.size) return
    let remaining = this.size
    for (const key of guarded(this.invalidate, () => [...this.live.keys()])) {
      yield key
      if (--remaining === 0) return
    }
  }

  *entries(): MapIterator<[string, T]> {
    // SAFETY: No table removes a key or stores undefined.
    for (const key of this.keys()) yield [key, this.get(key)!]
  }

  *values(): MapIterator<T> {
    for (const [, value] of this.entries()) yield value
  }

  [Symbol.iterator](): MapIterator<[string, T]> { return this.entries() }

  forEach(callback: (value: T, key: string, map: ReadonlyMap<string, T>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this)
  }
}

/** One mutable table over `collection` of persisted pages, or over a Map in
 * memory without one, and its immutable views. Only the table writes its
 * collection. A batch publishes synchronously. */
export function toolSourceTable<T>(collection: Map<string, T> | undefined, invalidate: () => void) {
  const live = collection ?? new Map<string, T>()
  let revision = new Revision(live, invalidate)
  return {
    /** The value now, also while a fold runs. */
    get: (key: string) => guarded(invalidate, () => live.get(key)),
    set: (key: string, value: T) => revision.replace(key, value),
    /** The last published revision. A fold in progress does not change it. */
    published: (): ReadonlyMap<string, T> => revision,
    publish(): ReadonlyMap<string, T> {
      revision = revision.publish()
      return revision
    },
  }
}

/** Ordered tool ids. A leaf names one call. An internal span summarizes a
 * bounded page, so selecting a visible row or a settled prefix descends only
 * its path. A late result changes the source, never this order. */
export interface ToolSpan {
  readonly id: string
  readonly last: number
  readonly count: number
  readonly visible: number
}

export type Branches = Pick<ReadonlyMap<string, readonly ToolSpan[]>, "get">
const WIDTH = 32

/** Insert after equal timestamps, splitting full pages on the path to the
 * root. A new span uses the placing fact's position and a local ordinal as key. */
export function insertTool(
  branches: Branches & { set(id: string, children: readonly ToolSpan[]): void },
  root: ToolSpan | undefined, call: ToolSpan, position: number,
): ToolSpan {
  let serial = 0
  function branch(children: readonly ToolSpan[], id = `${position}:${serial++}`): ToolSpan {
    branches.set(id, children)
    // SAFETY: A branch starts with two children and splits only when full.
    return { id, last: children.at(-1)!.last, count: children.reduce((n, child) => n + child.count, 0), visible: children.reduce((n, child) => n + child.visible, 0) }
  }
  function insert(node: ToolSpan): ToolSpan[] {
    if (node.count === 1) return call.last < node.last ? [call, node] : [node, call]
    // SAFETY: Every non-leaf owns a nonempty page.
    const children = branches.get(node.id)!
    // Searched from the end, so a call that arrives in order costs one
    // comparison for each level.
    const index = Math.min(children.findLastIndex((child) => child.last <= call.last) + 1, children.length - 1)
    // SAFETY: The selected index belongs to this nonempty page.
    const updated = children.toSpliced(index, 1, ...insert(children[index]!))
    return updated.length <= WIDTH ? [branch(updated, node.id)] : [branch(updated.slice(0, WIDTH / 2), node.id), branch(updated.slice(WIDTH / 2))]
  }
  if (!root) return call
  const result = insert(root)
  // SAFETY: Insertion always returns one or two spans.
  return result.length === 1 ? result[0]! : branch(result)
}

/** Counts only visible calls inside the first `limit` operations. */
export function visiblePrefix(branches: Branches, node: ToolSpan, limit: number): number {
  if (limit >= node.count) return node.visible
  if (limit <= 0) return 0
  let visible = 0
  let remaining = limit
  // SAFETY: A nonempty strict prefix belongs to a non-leaf.
  for (const child of branches.get(node.id)!) {
    if (child.count >= remaining) return visible + visiblePrefix(branches, child, remaining)
    remaining -= child.count
    visible += child.visible
  }
  return visible
}

/** Selects a child by its displayed rank, or by its raw rank for the full list. */
export function toolIdAt(branches: Branches, node: ToolSpan, index: number, rank: "count" | "visible"): string {
  if (node.count === 1) return node.id
  let offset = index
  // SAFETY: Every non-leaf owns a page.
  for (const child of branches.get(node.id)!) {
    if (offset < child[rank]) return toolIdAt(branches, child, offset, rank)
    offset -= child[rank]
  }
  throw new Error("Group child index is out of bounds")
}
