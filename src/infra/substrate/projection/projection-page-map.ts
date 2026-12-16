import { serialize } from "bun:jsc"
import type { PageWriter } from "./projection-page-store.js"

/** A leaf holds at most this many entries. A branch splits on one hex digit
 *  of the key's SHA-256 digest, so a lookup reads one branch per digit, and a
 *  common key prefix never makes a path longer. Neighbouring digits share one
 *  leaf while it has room, so a leaf is about half full or more at every
 *  size, not 1/16 full after each split. */
const LEAF_ENTRIES = 16
const DIGEST_DIGITS = 64
/** A value whose encoding passes this many bytes is a block of its own, which
 *  its leaf names, so a lookup of another key of the leaf never reads it. */
const SEPARATE_VALUE_BYTES = 1024

/** `ordinal` is the insertion order, which the digest layout does not keep.
 *  A stored entry names a large value by its block until a read needs it. */
type Entry<V> = { readonly key: string; readonly ordinal: number } & ({ readonly value: V } | { readonly valueHash: string })
type Node<V> = { readonly entries: readonly Entry<V>[] } | { readonly children: ReadonlyMap<string, Ref<V>> }
type StoredNode<V> = { readonly entries: readonly Entry<V>[] } | { readonly children: ReadonlyMap<string, string> }
interface ValueBlock<V> { readonly value: V }

// Values read from their own block, and the blocks written for large values,
// per immutable entry, so neither is read or written twice.
const readValues = new WeakMap<Entry<unknown>, unknown>()
const writtenValues = new WeakMap<Entry<unknown>, { readonly hash: string; readonly writer: PageWriter }>()

function valueOf<V>(entry: Entry<V>, read: ReadBlock): V {
  if ("value" in entry) return entry.value
  // SAFETY: a value read from this entry's block has the map's value type.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the memo erases the value type that the entry's map reads
  if (readValues.has(entry)) return readValues.get(entry) as V
  const { value } = read<ValueBlock<V>>(entry.valueHash)
  readValues.set(entry, value)
  return value
}

/** The entry as its leaf stores it, and the hash of a value block it names. */
interface StoredEntry<V> { readonly stored: Entry<V>; readonly link?: string }

/** The entry as its leaf stores it: a large value as the hash of its block.
 *  @returns the stored entry and the hash of a block it names. */
function storedEntry<V>(entry: Entry<V>, writer: PageWriter): StoredEntry<V> {
  if (!("value" in entry)) return { stored: entry, link: entry.valueHash }
  const written = writtenValues.get(entry)
  if (written && (written.writer === writer || written.writer.committed)) return { stored: { key: entry.key, ordinal: entry.ordinal, valueHash: written.hash }, link: written.hash }
  if (serialize(entry.value).byteLength <= SEPARATE_VALUE_BYTES) return { stored: entry }
  const block: ValueBlock<V> = { value: entry.value }
  const hash = writer.put(block, [])
  writtenValues.set(entry, { hash, writer })
  return { stored: { key: entry.key, ordinal: entry.ordinal, valueHash: hash }, link: hash }
}
/** A node in memory, a stored block, or both. `node` and `hash` describe
 *  immutable content: only the memo fields change after a ref exists. */
interface Ref<V> {
  node?: Node<V>
  hash?: string
  /** The save that wrote `hash`. Its block is reusable only once that save published. */
  writer?: PageWriter
}

/** What a stored root keeps for one collection. */
export interface MapRoot { readonly size: number; readonly next: number; readonly hash?: string }
type ReadBlock = <T>(hash: string) => T
/** A record whose properties are the entries of a PageMap. */
export interface PageRecord<V> { [key: string]: V }

function digest(key: string): string {
  return Bun.SHA256.hash(Buffer.from(key, "utf16le"), "hex")
}

// An edit packs the entries of a leaf again, so each entry keeps its digest.
const entryDigests = new WeakMap<Entry<unknown>, string>()
function entryDigest(entry: Entry<unknown>): string {
  const known = entryDigests.get(entry)
  if (known !== undefined) return known
  const computed = digest(entry.key)
  entryDigests.set(entry, computed)
  return computed
}

function loadNode<V>(ref: Ref<V>, read: ReadBlock): Node<V> {
  if (ref.node) return ref.node
  // SAFETY: a ref without a node is a stored child, which always has a hash.
  const stored = read<StoredNode<V>>(ref.hash!)
  if ("entries" in stored) {
    ref.node = stored
    return stored
  }
  // Digits that share a leaf share its ref, which an edit of the leaf finds.
  const shared = new Map<string, Ref<V>>()
  const children = new Map<string, Ref<V>>()
  for (const [digit, hash] of stored.children) {
    const child = shared.get(hash) ?? { hash }
    shared.set(hash, child)
    children.set(digit, child)
  }
  ref.node = { children }
  return ref.node
}

/** A background pack handles at most this many entries between two yields,
 *  about the work of one block write. */
const PACK_STEP_ENTRIES = 32

/** Runs `work` to its end. An edit packs synchronously what a save packs in steps. */
function finished<T>(work: Generator<void, T>): T {
  for (;;) {
    const step = work.next()
    if (step.done === true) return step.value
  }
}

/** One run of `work` that every caller advances in turn and whose result each
 *  caller then reads, so a save that stops early leaves its progress to the next. */
function resumable<T>(work: Generator<void, T>): () => Generator<void, T> {
  let result: { readonly value: T } | undefined
  return function* () {
    while (!result) {
      const step = work.next()
      if (step.done === true) result = { value: step.value }
      else yield
    }
    return result.value
  }
}

/** Adds the children of a branch at `depth` that hold `entries`: one leaf for
 *  each run of digits whose entries fit, in digit order, and a branch one
 *  digit deeper for a digit whose entries do not fit in a leaf.
 *  @yields {void} after each step of entries and each node. */
function* packChildren<V>(entries: readonly Entry<V>[], depth: number, children: Map<string, Ref<V>>): Generator<void, void> {
  const byDigit = new Map<string, Entry<V>[]>()
  for (const [at, entry] of entries.entries()) {
    const digit = entryDigest(entry).charAt(depth)
    const group = byDigit.get(digit)
    if (group) group.push(entry)
    else byDigit.set(digit, [entry])
    if (at % PACK_STEP_ENTRIES === PACK_STEP_ENTRIES - 1) yield
  }
  const groups = [...byDigit].toSorted(([a], [b]) => a.localeCompare(b))
  let digits: string[] = []
  let packed: Entry<V>[] = []
  const close = (): void => {
    const leaf: Ref<V> = { node: { entries: packed } }
    for (const digit of digits) children.set(digit, leaf)
    digits = []
    packed = []
  }
  for (const [digit, group] of groups) {
    if (group.length > LEAF_ENTRIES) {
      children.set(digit, yield* packNode(group, depth + 1))
      continue
    }
    if (packed.length + group.length > LEAF_ENTRIES) close()
    digits.push(digit)
    packed.push(...group)
  }
  if (packed.length > 0) close()
}

/** The node for a nonempty set of entries whose digests share `depth` digits.
 *  @yields {void} after each step of entries and each node. */
function* packNode<V>(entries: readonly Entry<V>[], depth: number): Generator<void, Ref<V>> {
  if (entries.length <= LEAF_ENTRIES) return { node: { entries } }
  if (depth === DIGEST_DIGITS) throw new Error("projection page keys share a digest")
  const children = new Map<string, Ref<V>>()
  yield* packChildren(entries, depth, children)
  yield
  return { node: { children } }
}

/** The content of a map at one moment: its trie, size, and next ordinal. */
interface Content<V> { readonly root: Ref<V> | undefined; readonly size: number; readonly next: number }

/** The trie of a native Map's entries, with ordinals in its insertion order.
 *  @yields {void} after each step of entries and each node. */
function* packMap<V>(map: ReadonlyMap<string, V>): Generator<void, Content<V>> {
  const entries: Entry<V>[] = []
  for (const [key, value] of map) {
    const entry = { key, value, ordinal: entries.length }
    // The digest is the costly part of packing, so it belongs to this step.
    entryDigest(entry)
    entries.push(entry)
    if (entries.length % PACK_STEP_ENTRIES === 0) yield
  }
  return { root: entries.length > 0 ? yield* packNode(entries, 0) : undefined, size: entries.length, next: entries.length }
}

/** A change of one key since the base of an overlay: its value and whether
 *  it follows the base order, or null for a deleted base key. */
type Change<V> = { readonly value: V; readonly appended: boolean } | null

/** The native Map of a map that filled on a miss, frozen at its first
 *  snapshot, the one shared pack of it, and the changes since the freeze. */
interface Overlay<V> {
  readonly base: ReadonlyMap<string, V>
  readonly pack: () => Generator<void, Content<V>>
  readonly changes: PageMap<Change<V>>
}

/** Writes the blocks a published root does not already hold, children first.
 *  @yields {void} after each block it writes, so the save can end its transaction.
 *  @returns the hash of the node's block. */
function* writeNode<V>(ref: Ref<V>, writer: PageWriter): Generator<void, string> {
  if (ref.hash && (!ref.writer || ref.writer === writer || ref.writer.committed)) return ref.hash
  // SAFETY: a ref without a published hash was built in memory, so it holds its node.
  const node = ref.node!
  let hash: string
  if ("entries" in node) {
    const entries: Entry<V>[] = []
    const links: string[] = []
    for (const entry of node.entries) {
      const { stored, link } = storedEntry(entry, writer)
      entries.push(stored)
      if (link !== undefined) links.push(link)
      if (stored !== entry && "value" in entry) yield
    }
    hash = writer.put({ entries }, links)
  } else {
    const children = new Map<string, string>()
    for (const [digit, child] of node.children) children.set(digit, yield* writeNode(child, writer))
    hash = writer.put({ children }, [...new Set(children.values())])
  }
  ref.hash = hash
  ref.writer = writer
  yield
  return hash
}

/** @yields {void} after each block it writes.
 *  @returns the stored root of `content`. */
function* writeContent<V>({ root, size, next }: Content<V>, writer: PageWriter): Generator<void, MapRoot> {
  return root ? { size, next, hash: yield* writeNode(root, writer) } : { size, next }
}

/** A Map over a persistent digest trie. An edit copies one path, so a
 *  snapshot is O(1) and a save writes only the changed path. Stored nodes are
 *  read on first use and then kept. Enumeration visits every node.
 *
 *  A map that opens without a stored root fills a native Map, because a fold
 *  on a miss sets every entry and a digest for each one would cost more than
 *  the fold. Its first snapshot freezes that Map as the base of an overlay,
 *  in O(1): later edits go to a trie of changes, and the save packs the base
 *  in bounded steps beside the reads a person waits for. The first save that
 *  packs it adopts the packed trie and the changes, and from then on the map
 *  edits its trie as a map with a stored root does. */
export class PageMap<V> extends Map<string, V> {
  #root: Ref<V> | undefined
  #size: number
  #next: number
  readonly #read: ReadBlock
  /** The content until the first snapshot of a map without a stored root. */
  #native: Map<string, V> | undefined
  /** The content from that snapshot until a save adopts the packed base. */
  #overlay: Overlay<V> | undefined

  constructor(read: ReadBlock, stored?: MapRoot) {
    super()
    this.#read = read
    this.#size = stored?.size ?? 0
    this.#next = stored?.next ?? 0
    this.#root = stored?.hash ? { hash: stored.hash } : undefined
    if (!stored) this.#native = new Map()
  }

  /** A map that edits the trie of `content`, which only this process holds. */
  static #over<T>(read: ReadBlock, content: Content<T>): PageMap<T> {
    const map = new PageMap<T>(read, content)
    map.#root = content.root
    return map
  }

  #content(): Content<V> { return { root: this.#root, size: this.#size, next: this.#next } }

  /** The current content, writable later while this map keeps changing. */
  snapshot(): (writer: PageWriter) => Generator<void, MapRoot> {
    const native = this.#native
    if (native && native.size > 0) {
      this.#overlay = { base: native, pack: resumable(packMap(native)), changes: PageMap.#over<Change<V>>(this.#read, { root: undefined, size: 0, next: 0 }) }
      this.#size = native.size
      this.#native = undefined
    }
    const overlay = this.#overlay
    if (!overlay) {
      const content = this.#content()
      return (writer) => writeContent(content, writer)
    }
    const changes = overlay.changes.#content()
    return (writer) => this.#packed(overlay, changes, writer)
  }

  /** Packs the base of `overlay` and applies `changes`, adopts the packed
   *  trie when this map still overlays that base, and writes the result.
   *  @yields {void} after each step of packing and each block. */
  *#packed(overlay: Overlay<V>, changes: Content<Change<V>>, writer: PageWriter): Generator<void, MapRoot> {
    const base = yield* overlay.pack()
    const content = yield* this.#applied(base, changes)
    if (this.#overlay === overlay) {
      // Edits after the snapshot are in the live changes, which the adopted
      // trie applies to the base at once.
      const live = overlay.changes.#content()
      const adopted = live.root === changes.root ? content : finished(this.#applied(base, live))
      this.#root = adopted.root
      this.#size = adopted.size
      this.#next = adopted.next
      this.#overlay = undefined
    }
    return yield* writeContent(content, writer)
  }

  /** `base` after `changes`, in the order that the changes were made.
   *  @yields {void} after each change. */
  *#applied(base: Content<V>, changes: Content<Change<V>>): Generator<void, Content<V>> {
    const target = PageMap.#over(this.#read, base)
    for (const [key, change] of PageMap.#over(this.#read, changes)) {
      // A key that follows the base order takes the next ordinal, as a delete and a set give it.
      if (change?.appended !== false) target.#edit(key, undefined)
      if (change) target.#edit(key, { value: change.value })
      yield
    }
    return target.#content()
  }

  #find(key: string): Entry<V> | undefined {
    if (!this.#root) return undefined
    const path = digest(key)
    let ref: Ref<V> | undefined = this.#root
    for (let depth = 0; ref; depth += 1) {
      const node: Node<V> = loadNode(ref, this.#read)
      if ("entries" in node) return node.entries.find((entry) => entry.key === key)
      ref = node.children.get(path.charAt(depth))
    }
    return undefined
  }

  /** `entries` after the change of `key`, or undefined when nothing changes. */
  #changed(entries: readonly Entry<V>[], key: string, change: { readonly value: V } | undefined): Entry<V>[] | undefined {
    const next = [...entries]
    const index = next.findIndex((entry) => entry.key === key)
    const current = next[index]
    if (!change) {
      if (!current) return undefined
      next.splice(index, 1)
      this.#size -= 1
    } else if (current) {
      if ("value" in current && current.value === change.value) return undefined
      next[index] = { key: current.key, ordinal: current.ordinal, value: change.value }
    } else {
      next.push({ key, value: change.value, ordinal: this.#next })
      this.#next += 1
      this.#size += 1
    }
    return next
  }

  /** The leaf of the digit nearest to `digit` when it has room for one more
   *  entry: a new digit joins it instead of starting a leaf of its own. */
  #roomyNeighbour(children: ReadonlyMap<string, Ref<V>>, digit: string): { readonly ref: Ref<V>; readonly entries: readonly Entry<V>[] } | undefined {
    const at = Number.parseInt(digit, 16)
    const nearest = [...children.keys()].toSorted((a, b) => Math.abs(Number.parseInt(a, 16) - at) - Math.abs(Number.parseInt(b, 16) - at))[0]
    const ref = nearest === undefined ? undefined : children.get(nearest)
    const node = ref && loadNode(ref, this.#read)
    return ref && node && "entries" in node && node.entries.length < LEAF_ENTRIES ? { ref, entries: node.entries } : undefined
  }

  #edit(key: string, change: { readonly value: V } | undefined): boolean {
    const path = digest(key)
    let changed = false
    const edit = (ref: Ref<V> | undefined, depth: number): Ref<V> | undefined => {
      const node = ref && loadNode(ref, this.#read)
      if (!node || "entries" in node) {
        const entries = this.#changed(node?.entries ?? [], key, change)
        if (!entries) return ref
        changed = true
        return entries.length > 0 ? finished(packNode(entries, depth)) : undefined
      }
      const digit = path.charAt(depth)
      const child = node.children.get(digit)
      const childNode = child && loadNode(child, this.#read)
      if (childNode && "children" in childNode) {
        const next = edit(child, depth + 1)
        if (next === child) return ref
        const children = new Map(node.children)
        if (next) children.set(digit, next)
        else children.delete(digit)
        return children.size > 0 ? { node: { children } } : undefined
      }
      // The key's leaf, which may also hold the entries of other digits.
      const leaf = child && childNode ? { ref: child, entries: childNode.entries } : change ? this.#roomyNeighbour(node.children, digit) : undefined
      const entries = this.#changed(leaf?.entries ?? [], key, change)
      if (!entries) return ref
      changed = true
      const children = new Map(node.children)
      const digits = [digit]
      for (const [shared, sharing] of node.children) {
        if (sharing !== leaf?.ref) continue
        children.delete(shared)
        digits.push(shared)
      }
      if (entries.length > LEAF_ENTRIES) finished(packChildren(entries, depth, children))
      else if (entries.length > 0) {
        const merged: Ref<V> = { node: { entries } }
        for (const shared of digits) children.set(shared, merged)
      }
      return children.size > 0 ? { node: { children } } : undefined
    }
    this.#root = edit(this.#root, 0)
    return changed
  }

  #overlaySet({ base, changes }: Overlay<V>, key: string, value: V): void {
    const change = changes.get(key)
    if (change) {
      changes.set(key, { value, appended: change.appended })
      return
    }
    // A deleted key that is set again follows every other key, as in a Map.
    if (change === null) changes.delete(key)
    const appended = change === null || !base.has(key)
    changes.set(key, { value, appended })
    if (appended) this.#size += 1
  }

  #overlayDelete({ base, changes }: Overlay<V>, key: string): boolean {
    const change = changes.get(key)
    if (change === null || (change === undefined && !base.has(key))) return false
    if (base.has(key)) changes.set(key, null)
    else changes.delete(key)
    this.#size -= 1
    return true
  }

  override get size(): number { return this.#native?.size ?? this.#size }
  override has(key: string): boolean {
    if (this.#native) return this.#native.has(key)
    if (!this.#overlay) return this.#find(key) !== undefined
    const change = this.#overlay.changes.get(key)
    return change === undefined ? this.#overlay.base.has(key) : change !== null
  }
  override get(key: string): V | undefined {
    if (this.#native) return this.#native.get(key)
    if (this.#overlay) {
      const change = this.#overlay.changes.get(key)
      return change === undefined ? this.#overlay.base.get(key) : change?.value
    }
    const entry = this.#find(key)
    return entry && valueOf(entry, this.#read)
  }
  override set(key: string, value: V): this {
    if (this.#native) this.#native.set(key, value)
    else if (this.#overlay) this.#overlaySet(this.#overlay, key, value)
    else this.#edit(key, { value })
    return this
  }
  override delete(key: string): boolean {
    if (this.#native) return this.#native.delete(key)
    return this.#overlay ? this.#overlayDelete(this.#overlay, key) : this.#edit(key, undefined)
  }
  /** An empty map fills a native Map again until its next snapshot. */
  override clear(): void {
    this.#native = new Map()
    this.#overlay = undefined
    this.#root = undefined
    this.#size = 0
  }

  override *entries(): MapIterator<[string, V]> {
    if (this.#native) {
      yield* this.#native.entries()
      return
    }
    if (this.#overlay) {
      const changes = new Map(this.#overlay.changes)
      for (const [key, value] of this.#overlay.base) {
        const change = changes.get(key)
        if (change === undefined) yield [key, value]
        else if (change?.appended === false) yield [key, change.value]
      }
      for (const [key, change] of changes) if (change?.appended) yield [key, change.value]
      return
    }
    const entries: Entry<V>[] = []
    const visit = (ref: Ref<V>): void => {
      const node = loadNode(ref, this.#read)
      if ("entries" in node) entries.push(...node.entries)
      else for (const child of new Set(node.children.values())) visit(child)
    }
    if (this.#root) visit(this.#root)
    entries.sort((a, b) => a.ordinal - b.ordinal)
    for (const entry of entries) yield [entry.key, valueOf(entry, this.#read)]
  }
  override *keys(): MapIterator<string> { for (const [key] of this.entries()) yield key }
  override *values(): MapIterator<V> { for (const [, value] of this.entries()) yield value }
  override [Symbol.iterator](): MapIterator<[string, V]> { return this.entries() }
  override forEach(callback: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this)
  }
}

/** A Set of strings over the keys of a PageMap. */
export class PageSet extends Set<string> {
  readonly #map: PageMap<unknown>

  constructor(map: PageMap<unknown>) {
    super()
    this.#map = map
  }

  override get size(): number { return this.#map.size }
  override has(member: string): boolean { return this.#map.has(member) }
  override add(member: string): this {
    this.#map.set(member, true)
    return this
  }
  override delete(member: string): boolean { return this.#map.delete(member) }
  override clear(): void { this.#map.clear() }
  override *entries(): SetIterator<[string, string]> { for (const member of this.#map.keys()) yield [member, member] }
  override keys(): SetIterator<string> { return this.#map.keys() }
  override values(): SetIterator<string> { return this.#map.keys() }
  override [Symbol.iterator](): SetIterator<string> { return this.#map.keys() }
  override forEach(callback: (value: string, key: string, set: Set<string>) => void, thisArg?: unknown): void {
    for (const member of this.#map.keys()) callback.call(thisArg, member, member, this)
  }
}

/** A null-prototype record over a PageMap. A write through an object that
 *  inherits from the record, such as a draft from `Object.create(record)`,
 *  defines a property of that object and leaves the record unchanged, as it
 *  would for an ordinary record. Key order follows property order: integer
 *  keys first, then insertion order. */
export function pageRecord<V>(map: PageMap<V>): PageRecord<V> {
  const target: PageRecord<V> = Object.create(null)
  const record = new Proxy<PageRecord<V>>(target, {
    get: (_, key) => typeof key === "string" ? map.get(key) : undefined,
    has: (_, key) => typeof key === "string" && map.has(key),
    set(_, key, value: V, receiver) {
      if (typeof key !== "string") return false
      if (receiver !== record) return Reflect.defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true })
      map.set(key, value)
      return true
    },
    // A proxy that wraps the record without its own trap forwards its writes here.
    defineProperty(_, key, descriptor) {
      if (typeof key !== "string" || !("value" in descriptor) || descriptor.configurable === false) return false
      map.set(key, descriptor.value)
      return true
    },
    deleteProperty(_, key) {
      if (typeof key === "string") map.delete(key)
      return true
    },
    getOwnPropertyDescriptor(_, key) {
      if (typeof key !== "string" || !map.has(key)) return undefined
      return { value: map.get(key), writable: true, enumerable: true, configurable: true }
    },
    ownKeys: () => Object.keys(Object.fromEntries(map)),
  })
  return record
}
