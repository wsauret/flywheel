import { deserialize, serialize } from "bun:jsc"
import { HashMap, HashSet } from "effect"
import { errorMessage } from "../../diagnostics/error-message.js"
import type { AsyncEventReadSurface, FoldEvidence } from "../store/event-store-types.js"
import { Log } from "../../diagnostics/log.js"
import { durationMs } from "../../diagnostics/operation-log.js"
import { coalesceRepeats } from "../../diagnostics/repeat-coalescer.js"
import { embeddedEntrySpecifier, runsThroughBun } from "../../platform/cli-subprocess.js"
import { isSqliteBusyError } from "../../platform/files/sqlite-durability.js"
import { createBoundedWorkerSpawner } from "../../process/workers/bounded-worker-spawner.js"
import { hostedHere, hostedOnWorker, type HostedMethods } from "../../process/workers/worker-methods.js"
import { createFoldCacheFile, openFoldCacheReader, type CachedFold, type FoldCacheFile, type FoldCacheFileInit, type FoldCacheReader } from "./projection-fold-file.js"
import { createPageStore, type PageSlot } from "./projection-page-store.js"

/** The persisted fold cache (ARCH-SUBSTRATE-003, ARCH-SUBSTRATE-020,
 *  ARCH-SUBSTRATE-046): the folded state of a held projection, saved so that
 *  a later process can start from it instead of from position 0.
 *
 *  It is disposable. An entry records the code identity that folded it (or
 *  the format version that its owner states in place of it), the
 *  position it folded through, the rewrite generation of its scope, and an
 *  anchor fact; a projection adopts an entry only when the store proves all
 *  of them current, and anything else is a miss that rebuilds. A failure of
 *  the cache file itself is also a miss: no projection ever fails because of
 *  this cache. */

const log = Log.create({ service: "projection-fold-cache" })

/** A state that compresses to more bytes is refused, because the write of
 *  one entry grows with its bytes: a 20 MB replace takes about 100 ms. The
 *  encoding counts the bytes slice by slice, so a refusal stops at the
 *  slice that passes the cap. */
const MAX_FOLD_BYTES = 8 * 1024 * 1024
/** The values that one slice of an encoding walks and serializes on the
 *  folding thread before the save yields: about 5 ms on a fast core. */
const SLICE_VALUES = 12_000
/** The entries that one unit of a decoding puts in a container that spans
 *  slices: at most about 2 ms on a fast core, for a hash set. */
const BUILD_ENTRIES = 2_000
/** Folds that read this many facts since the last save, or spent this long
 *  reducing them, are worth saving so that the next process does not repeat
 *  them. The time counts reducing only, never the reads and yields between
 *  pages. */
const SAVE_AFTER_FACTS = 500
const SAVE_AFTER_FOLD_MS = 100
/** A slot saves once it has folded nothing for this long, so a busy
 *  aggregate never pays for an encoding per catch-up. */
const SAVE_QUIET_MS = 2_000

/** The fold of one held projection to persist. */
interface FoldToSave {
  readonly state: object
  readonly position: number
  readonly readPosition: number
  /** The scope's rewrite generation before the first fact that the fold read. */
  readonly generation: number
  /** What the store read at `readPosition`, after the last fold. */
  readonly evidence: FoldEvidence
  /** True once another task waits on the projection's read lane. The save
   *  holds that lane while it encodes, so that no fold changes the state
   *  between its slices, so it gives up rather than delay the waiting task. */
  readonly contended: () => boolean
  /** Called once the encoding ends and nothing reads the state again. The
   *  save then still waits for the file. A save that never encodes only settles. */
  readonly onEncoded?: () => void
}

/** The cache entry of one held projection in one placement. */
export interface FoldCacheSlot {
  /** The stored entry of this slot's code identity or version, or undefined. */
  load(): CachedFold | undefined
  /** Whether `evidence`, read at the entry's read position, proves the entry
   *  current. An entry that it does not prove is discarded. */
  proves(fold: CachedFold, evidence: FoldEvidence): boolean
  /** Decodes the stored state in bounded units, with a `yield` between two of
   *  them, and returns it, or undefined after it discards an entry that does
   *  not decode or fails the owner's additional proof. Only a state whose entry `proves` accepted may be used. */
  restore<S extends object>(fold: CachedFold, acceptsState?: (state: S) => boolean): Generator<void, S | undefined>
  /** Counts a fold of `facts` facts that spent `foldMs` reducing them. Once
   *  the folds since the last save are worth saving, it runs `save` after
   *  the slot has folded nothing for the quiet period. Closing the cache
   *  cancels it. Nothing waits for a save: a process that exits first keeps
   *  the fold it last saved. */
  folded(facts: number, foldMs: number, save: () => void): void
  /** False when no fold of this key can be written: the cache is closed or
   *  unavailable, or the key is recorded as uncacheable for this code
   *  identity. A save asks before it reads or encodes anything. */
  accepts(): boolean
  /** Encodes and writes the fold slice by slice, yielding to the event loop
   *  between slices, and resolves to whether it wrote it. It writes nothing
   *  when `accepts()` is false, when a rewrite in the scope overtook the
   *  fold, when the stored entry of this code identity folded further, or
   *  when the state cannot be cached. A state that holds a value the
   *  encoding cannot restore, or that compresses to too many bytes, records
   *  its key as uncacheable for this code identity, so no later process of
   *  this code encodes it again. A save that gives up because the fold is
   *  `contended` asks again after the next quiet period. */
  save(fold: FoldToSave): Promise<boolean>
}

export interface ProjectionFoldCache {
  /** The code identity that unversioned entries bind to, or null in a run
   *  without a stable build identity, which reuses only versioned entries. */
  readonly codeIdentity?: string | null
  /** The page tree of `key` in placement `role`, bound to the format
   *  `version` and to `scope` (see `openProjectionPages`). */
  pages?(role: string, key: string, version: number, scope: string): PageSlot
  /** The entry of `key` in placement `role`. Without `version`, an entry is
   *  bound to the code identity of the cache, so every new build misses it.
   *  With `version`, the entry is bound to that format version instead and
   *  survives a new build: its owner then states every change to what the
   *  state holds or how it is computed by a new version. Every other proof
   *  (position, rewrite generation, anchor) applies the same way. */
  slot(role: string, key: string, version?: number): FoldCacheSlot
  /** Stops admission and closes the file: every requested save is
   *  cancelled, a save already queued writes nothing, later loads miss, and
   *  later requests do nothing. Resolves once the file holds the writes made
   *  before and no pin of this cache, and is closed. Never rejects. */
  close(): Promise<void>
}

interface Attachment { readonly cache: ProjectionFoldCache; readonly role: string }
// Keyed by reader identity for the reason `heldProjection` keys by it: a held
// projection is held for one reader, and its placement's cache belongs to
// that reader's composition.
const attachments = new WeakMap<AsyncEventReadSurface, Attachment>()

/** Lets every projection held for these readers start from, and save to,
 *  `cache`. `role` names the placement: two placements may fold one key
 *  differently, so they never share an entry. */
export function attachProjectionFoldCache(readers: readonly AsyncEventReadSurface[], cache: ProjectionFoldCache, role: string): void {
  for (const reader of readers) attachments.set(reader, { cache, role })
}

/** The cache entry of the projection held for `key` over `reader`, bound to
 *  `version` when given (see `ProjectionFoldCache.slot`), in the reader's
 *  placement, or in `placement` for a state that is the same in every
 *  placement, or undefined when no cache is attached to the reader. */
export function foldCacheSlot(reader: AsyncEventReadSurface, key: string, version?: number, placement?: string): FoldCacheSlot | undefined {
  const attachment = attachments.get(reader)
  if (version === undefined && attachment?.cache.codeIdentity === null) return undefined
  return attachment?.cache.slot(placement ?? attachment.role, key, version)
}

/** The page tree of `key` over `reader` in the reader's placement, or in
 *  `placement` for a projection that folds the same in every placement, or
 *  undefined when no cache is attached to the reader. */
export function foldPageSlot(reader: AsyncEventReadSurface, key: string, version: number, scope: string, placement?: string): PageSlot | undefined {
  const attachment = attachments.get(reader)
  return attachment?.cache.pages?.(placement ?? attachment.role, key, version, scope)
}

/** One decision about one entry, recorded once and then counted. */
interface FoldDecision {
  readonly decision: "stale" | "not saved" | "not cached"
  readonly role: string
  readonly key: string
  readonly reason: string
}

/** When a slot saves. Tests replace it to save small folds without waiting. */
export interface FoldSavePolicy {
  readonly afterFacts?: number
  readonly quietMs?: number
  /** Called after a page tree of `key` is published. */
  readonly onPageSave?: (key: string) => void
  /** Called for each page block read or written, with its byte count. */
  readonly onPageIO?: (operation: "read" | "write", bytes: number) => void
}

/** Runs one write of the cache file, or answers undefined when the cache is
 *  closed or its file or thread fails the write. Never rejects. */
export type FoldFileWrite = <K extends keyof FoldCacheFile>(operation: K, ...args: Parameters<FoldCacheFile[K]>) => Promise<ReturnType<FoldCacheFile[K]> | undefined>

/** The thread that writes the file of one cache. */
type FoldFileHost = (path: string, owner: string) => HostedMethods<FoldCacheFile>

/** Writes the file on the thread that folds, which never waits there for another process's lock. */
function writesHere(path: string, owner: string): HostedMethods<FoldCacheFile> {
  return hostedHere(createFoldCacheFile({ path, owner, busyTimeoutMs: 0 }))
}

/** Writes the file on a Worker of its own, so that no write, lock, or sync of
 *  the file holds an event loop that a person waits on (ARCH-RUNTIME-011). */
export function writesOnWorker(path: string, owner: string): HostedMethods<FoldCacheFile> {
  return hostedOnWorker({
    name: "projection-fold-cache",
    specifier: runsThroughBun(process.execPath)
      ? new URL("projection-fold-worker.ts", import.meta.url).href
      : embeddedEntrySpecifier(import.meta.dir, "projection-fold-worker.js"),
    init: { path, owner, busyTimeoutMs: 5_000 } satisfies FoldCacheFileInit,
    spawn: createBoundedWorkerSpawner("projection-fold-cache"),
  })
}

/** A cache in the SQLite file at `path`, opened on its first use so that
 *  composing it costs nothing. `codeIdentity` names the code that folds:
 *  an entry of another identity is never read, and with null no unversioned
 *  entry is read or written. The thread that folds reads the file, and
 *  `host` decides the thread that writes it. */
export function openProjectionFoldCache(path: string, codeIdentity: string | null, policy: FoldSavePolicy = {}, host: FoldFileHost = writesHere): ProjectionFoldCache {
  const afterFacts = policy.afterFacts ?? SAVE_AFTER_FACTS
  const quietMs = policy.quietMs ?? SAVE_QUIET_MS
  const file = host(path, crypto.randomUUID())
  let reader: FoldCacheReader | undefined
  let opening: Promise<boolean> | undefined
  let unavailable = false
  const requestedSaves = new Set<ReturnType<typeof setTimeout>>()
  const failures = coalesceRepeats<string>({
    windowMs: 60_000,
    first: (operation, error) => log.warn("projection fold cache failed", { operation, error }),
    repeated: (operation, repeats) => log.warn("projection fold cache failures repeated", { operation, count: repeats.count, windowMs: repeats.windowMs }),
  })
  const decisions = coalesceRepeats<FoldDecision>({
    windowMs: 60_000,
    first: (_condition, { decision, role, key, reason }) => log.info(`projection fold ${decision}`, { key, role, reason }),
    repeated: (condition, repeats) => log.info("projection fold decisions repeated", { condition, count: repeats.count, windowMs: repeats.windowMs }),
  })
  // A reason of its own is a decision of its own, so a save that gives up
  // never hides behind a save that a rewrite overtook.
  const decide = (entry: FoldDecision): void => decisions.observe(`${entry.decision}:${entry.reason}:${entry.role}:${entry.key}`, entry)

  function openReader(): FoldCacheReader | undefined {
    if (unavailable) return undefined
    reader ??= openFoldCacheReader(path)
    return reader
  }
  // A failed cache operation is a miss: the file is disposable, and the
  // projection it would have sped up folds from the store instead.
  function read<T>(operation: string, from: (open: FoldCacheReader) => T): T | undefined {
    try {
      const open = openReader()
      return open && from(open)
    } catch (error) {
      failures.observe(operation, errorMessage(error))
      return undefined
    }
  }
  const write: FoldFileWrite = async (operation, ...args) => {
    if (unavailable) return undefined
    opening ??= file.call("open").then(() => true, (error: unknown) => {
      // A lock ends, so only the writes that wait on this open are lost, and
      // the next one opens the file again. No other failure repairs itself.
      if (isSqliteBusyError(error)) {
        opening = undefined
        failures.observe("open", errorMessage(error))
      } else {
        unavailable = true
        log.warn("projection fold cache unavailable", { path, error: errorMessage(error) })
      }
      return false
    })
    // A write admitted here reaches the file also when the cache closes during
    // this wait: `close` waits on `opening` after it, so it runs after it.
    if (!await opening) return undefined
    try {
      return await file.call(operation, ...args)
    } catch (error) {
      failures.observe(operation, errorMessage(error))
      return undefined
    }
  }

  function quietRequest() {
    let requested: ReturnType<typeof setTimeout> | undefined
    return (save: () => void): void => {
      if (unavailable) return
      if (requested) {
        clearTimeout(requested)
        requestedSaves.delete(requested)
      }
      const timer = setTimeout(() => {
        requestedSaves.delete(timer)
        requested = undefined
        save()
      }, quietMs)
      timer.unref?.()
      requested = timer
      requestedSaves.add(timer)
    }
  }

  const pages = createPageStore({
    reader: openReader,
    write,
    closed: () => unavailable,
    quietRequest,
    onPageSave: policy.onPageSave,
    onPageIO: policy.onPageIO,
    failure: (operation, error) => failures.observe(operation, errorMessage(error)),
    decide: (decision, role, key, reason) => decide({ decision, role, key, reason }),
  })

  function slot(role: string, key: string, version?: number): FoldCacheSlot {
    // A version is never a code identity, so an entry bound to one is never
    // read as an entry bound to the other.
    const identity = version === undefined ? codeIdentity : `version:${version}`
    const at = { role, key, code: identity ?? "" }
    const request = quietRequest()
    let requestedSave: (() => void) | undefined
    let unsavedFacts = 0
    let unsavedFoldMs = 0
    const discard = (readPosition: number): void => { void write("discardFold", at, readPosition) }
    const accepts = (): boolean => identity !== null && !unavailable && read("accepts", (open) => open.refused(at)) !== true
    return {
      load() {
        if (identity === null) return undefined
        const start = performance.now()
        const fold = read("load", (open) => open.fold(at))
        if (fold) log.debug("projection fold loaded", { key, role, bytes: fold.bytes.byteLength, durationMs: durationMs(start) })
        return fold
      },
      proves(fold, evidence) {
        const stale = staleReason(fold, evidence)
        if (!stale) return true
        decide({ decision: "stale", role, key, reason: stale })
        discard(fold.readPosition)
        return false
      },
      *restore<S extends object>(fold: CachedFold, acceptsState?: (state: S) => boolean): Generator<void, S | undefined> {
        const units = decodeFoldState(fold.bytes)
        // Other work can run between two units, so only the units count.
        let decodeMs = 0
        try {
          for (;;) {
            const start = performance.now()
            const unit = units.next()
            decodeMs += performance.now() - start
            if (unit.done) {
              // SAFETY: the role and key name one projection, whose own state
              // this entry encoded, and the code identity or the owner's format
              // version names how it was computed.
              // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: decoded bytes of a state this slot's projection saved
              const state = unit.value as S
              if (acceptsState && !acceptsState(state)) {
                decide({ decision: "stale", role, key, reason: "state proof" })
                discard(fold.readPosition)
                return undefined
              }
              log.debug("projection fold restored", { key, role, bytes: fold.bytes.byteLength, decodeMs: Math.round(decodeMs * 10) / 10, readPosition: fold.readPosition })
              return state
            }
            yield
          }
        } catch (error) {
          decide({ decision: "stale", role, key, reason: `undecodable: ${errorMessage(error)}` })
          discard(fold.readPosition)
          return undefined
        }
      },
      folded(facts, foldMs, save) {
        if (unavailable) return
        unsavedFacts += facts
        unsavedFoldMs += foldMs
        if (unsavedFacts < afterFacts && unsavedFoldMs < SAVE_AFTER_FOLD_MS) return
        requestedSave = save
        request(save)
      },
      accepts,
      async save(fold) {
        if (!accepts()) return false
        if (fold.evidence.generation !== fold.generation) {
          unsavedFacts = 0
          unsavedFoldMs = 0
          decide({ decision: "not saved", role, key, reason: "rewritten" })
          return false
        }
        const start = performance.now()
        const encoded = await encodeFoldState(fold, () => unavailable || fold.contended())
          .catch((error: unknown) => error instanceof Error ? error : new Error(errorMessage(error)))
        fold.onEncoded?.()
        if (encoded instanceof Error) {
          unsavedFacts = 0
          unsavedFoldMs = 0
          if (encoded instanceof UncacheableState) {
            decide({ decision: "not cached", role, key, reason: encoded.message })
            await write("refuseFold", at)
          } else failures.observe("encode", errorMessage(encoded))
          return false
        }
        // The folds since the last save still count, so a fold that moves
        // the state further asks again too.
        if (!encoded) {
          decide({ decision: "not saved", role, key, reason: unavailable ? "closed" : "contended" })
          if (requestedSave) request(requestedSave)
          return false
        }
        unsavedFacts = 0
        unsavedFoldMs = 0
        const encodeMs = durationMs(start)
        const writeStart = performance.now()
        const { bytes, slices } = encoded
        const written = await write("saveFold", at, {
          position: fold.position, readPosition: fold.readPosition, anchor: fold.evidence.anchor, generation: fold.generation, bytes,
        }) === true
        log.debug("projection fold written", { key, role, written, bytes: bytes.byteLength, slices, encodeMs, writeMs: durationMs(writeStart), readPosition: fold.readPosition })
        return written
      },
    }
  }

  return {
    codeIdentity,
    pages: pages.slot,
    slot,
    async close() {
      // The last write of the cache. A cache that never opened the file has no pin.
      const released = opening && write("releaseAllPages")
      unavailable = true
      for (const timer of requestedSaves) clearTimeout(timer)
      requestedSaves.clear()
      reader?.close()
      reader = undefined
      await released
      await file.close()
      failures.end()
      decisions.end()
    },
  }
}

/** Why `evidence` does not prove a fold current, or undefined when it does. */
export function staleReason(fold: Pick<CachedFold, "readPosition" | "generation" | "anchor">, evidence: FoldEvidence): string | undefined {
  if (evidence.head < fold.readPosition) return "store-behind"
  if (evidence.generation !== fold.generation) return "rewritten"
  if (evidence.anchor?.position !== fold.anchor?.position || evidence.anchor?.id !== fold.anchor?.id) return "anchor"
  return undefined
}

// The encoding. Structured clone restores plain objects, arrays, Map, Set,
// Date, and byte arrays exactly, but one clone of a large state pauses the
// folding thread for its whole length. So the encoding walks the state
// depth first and cuts it into slices of about SLICE_VALUES values, each
// cloned on its own and compressed off the thread while the event loop runs.
//
// A slice is the structured clone of `[values, ops]`, where `ops` holds pairs
// of a code and a count for a stack machine: PUSH puts the next `count`
// entries of `values` on the stack, and a build code replaces the top
// `count` entries (or `count` key and value pairs, key first) with one new
// container. A container whose whole subtree falls in one slice travels
// inline as one value; a container that spans slices, or that holds an
// Effect HashMap or HashSet, which a clone would flatten, is rebuilt by its
// build code, so decoding touches only those containers. The entry is the
// concatenation of the slices, each prefixed by its byte length as a
// little-endian u32 and compressed as its own zstd frame, which one
// decompression reads back as the concatenated slices.
//
// The accepted shapes are the ones that restore the same way whether they
// travel inline or rebuilt: a plain object whose own keys are all strings
// and enumerable data properties; an array whose own keys are exactly its
// indices and `length`, whose elements the walk reads as values; a Map, Set,
// or Date with no own keys; and a Uint8Array, which the walk reads as its
// bytes only, because the one check for its own keys lists every index
// (about 2 s for 9 MB) and no producer gives a byte array a property.
// Any other shape, class instance, function, or symbol refuses the state
// rather than restoring a different value. A clone keeps a reference, or a
// byte array's buffer, shared within one slice, but not across two, so a
// state that shares one across slices, or with a rebuilt container, is
// refused as well.
const PUSH = 0
const ARRAY = 1
const RECORD = 2
const MAP = 3
const SET = 4
const HASH_MAP = 5
const HASH_SET = 6
const KEYED: ReadonlySet<number> = new Set([RECORD, MAP, HASH_MAP])
/** Marks an object in `seen` that its build code rebuilds. */
const REBUILT = -1

/** A state that the encoding cannot restore exactly, or that it cannot store. */
class UncacheableState extends Error {}

/** How the walk reads the entries of one container. */
type Entries =
  | { readonly kind: typeof ARRAY; readonly items: readonly unknown[] }
  | { readonly kind: typeof RECORD; readonly keys: readonly string[] }
  | { readonly kind: typeof MAP | typeof HASH_MAP; readonly pairs: Iterator<readonly [unknown, unknown]> }
  | { readonly kind: typeof SET | typeof HASH_SET; readonly members: Iterator<unknown> }

interface Container {
  readonly value: object
  readonly entries: Entries
  /** The value of the keyed entry whose key the walk visited last. */
  held: unknown
  /** The next step: a keyed container yields a key, then its value. */
  step: number
  count: number
  /** The length of the pending values when the walk entered it. */
  readonly mark: number
  /** Rebuilt by its build code: it spans slices or holds such a container. */
  rebuilt: boolean
}

interface SliceEncoder {
  /** The next slice as length-prefixed clone bytes, or undefined after the
   *  last one. The state must not change between two calls. */
  next(): Uint8Array | undefined
  finished(): boolean
}

function sliceEncoder(fold: FoldToSave): SliceEncoder {
  const stack: Container[] = []
  const seen = new Map<object, number>()
  const revisited = new Set<object>()
  let pending: unknown[] = []
  let values: unknown[] = []
  let ops: number[] = []
  let slice = 0
  let walked = 0
  let started = false

  const path = (): string => ["state", ...stack.map(({ entries, step, count }) => entries.kind === RECORD ? entries.keys[(step - 1) >> 1] : `<${count - 1}>`)].join(".")
  const refusal = (reason: string): UncacheableState => new UncacheableState(`${reason} at ${path()}`)

  // A container's ancestors span what it spans, so they are rebuilt too.
  const rebuildOpen = (): void => {
    for (const container of stack.toReversed()) {
      if (container.rebuilt) return
      if (revisited.has(container.value)) throw refusal("reference shared with a rebuilt container")
      container.rebuilt = true
      seen.set(container.value, REBUILT)
    }
  }
  const flush = (): void => {
    if (pending.length === 0) return
    ops.push(PUSH, pending.length)
    for (const value of pending) values.push(value)
    pending = []
  }
  const close = (): Uint8Array => {
    const clone = new Uint8Array(serialize([values, ops]))
    values = []
    ops = []
    slice += 1
    const framed = new Uint8Array(4 + clone.byteLength)
    new DataView(framed.buffer).setUint32(0, clone.byteLength, true)
    framed.set(clone, 4)
    return framed
  }

  // A value counts toward the slice by what it costs: a long string or byte
  // array by its size, which the clone copies, and an array also by the
  // keys that its admission lists, about a fifth of a value each.
  const visit = (value: unknown): void => {
    walked += 1
    if (value === null || typeof value !== "object") {
      if (typeof value === "function" || typeof value === "symbol") throw refusal(typeof value)
      if (typeof value === "string") walked += value.length >> 10
      pending.push(value)
      return
    }
    const at = seen.get(value)
    if (at !== undefined) {
      if (at !== slice) throw refusal("reference shared across slices")
      revisited.add(value)
      pending.push(value)
      return
    }
    // A subclass of a built-in collection would come back as the built-in.
    const prototype: unknown = Object.getPrototypeOf(value)
    let entries: Entries
    if (prototype === Object.prototype) {
      const keys: string[] = []
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key === "symbol") throw refusal("symbol key")
        keys.push(key)
      }
      entries = { kind: RECORD, keys }
    } else if (prototype === Array.prototype && Array.isArray(value)) {
      // An extra, hidden, or symbol key, or a hole, changes the count. A
      // hole that an extra key hides is refused when the walk reaches it.
      if (Reflect.ownKeys(value).length !== value.length + 1) throw refusal("array with own keys other than its indices")
      walked += value.length >> 3
      entries = { kind: ARRAY, items: value }
    } else if (prototype === Uint8Array.prototype && value instanceof Uint8Array) {
      // Two views of one buffer restore sharing it only from one slice.
      const owner = seen.get(value.buffer)
      if (owner !== undefined && owner !== slice) throw refusal("buffer shared across slices")
      walked += value.byteLength >> 10
      seen.set(value.buffer, slice)
      seen.set(value, slice)
      pending.push(value)
      return
    } else if (prototype === Date.prototype && value instanceof Date) {
      if (Reflect.ownKeys(value).length !== 0) throw refusal("date with an own property")
      seen.set(value, slice)
      pending.push(value)
      return
    } else if (prototype === Map.prototype && value instanceof Map) {
      if (Reflect.ownKeys(value).length !== 0) throw refusal("map with an own property")
      entries = { kind: MAP, pairs: value.entries() }
    } else if (prototype === Set.prototype && value instanceof Set) {
      if (Reflect.ownKeys(value).length !== 0) throw refusal("set with an own property")
      entries = { kind: SET, members: value.values() }
    } else if (HashMap.isHashMap(value)) entries = { kind: HASH_MAP, pairs: value[Symbol.iterator]() }
    else if (HashSet.isHashSet(value)) entries = { kind: HASH_SET, members: value[Symbol.iterator]() }
    // A null prototype would come back as Object.prototype.
    else throw refusal(prototype === null ? "null-prototype object" : `${value.constructor.name} instance`)
    seen.set(value, slice)
    stack.push({ value, entries, held: undefined, step: 0, count: 0, mark: pending.length, rebuilt: false })
    if (entries.kind === HASH_MAP || entries.kind === HASH_SET) rebuildOpen()
  }
  /** Visits the container's next key or value, or returns false once none remains. */
  const advance = (container: Container): boolean => {
    const { entries } = container
    const step = container.step
    container.step += 1
    if (step % 2 === 1 && KEYED.has(entries.kind)) {
      visit(container.held)
      return true
    }
    switch (entries.kind) {
      case ARRAY: {
        if (step >= entries.items.length) return false
        // A hole would come back as undefined.
        if (!Object.hasOwn(entries.items, step)) throw refusal("sparse array")
        container.count += 1
        visit(entries.items[step])
        return true
      }
      case RECORD: {
        const key = entries.keys[step >> 1]
        if (key === undefined) return false
        // A clone keeps only enumerable data properties.
        const descriptor = Object.getOwnPropertyDescriptor(container.value, key)
        if (!descriptor?.enumerable) throw refusal(`non-enumerable property ${key}`)
        if (!("value" in descriptor)) throw refusal(`accessor property ${key}`)
        container.held = descriptor.value
        container.count += 1
        visit(key)
        return true
      }
      case MAP:
      case HASH_MAP: {
        const entry = entries.pairs.next()
        if (entry.done) return false
        container.held = entry.value[1]
        container.count += 1
        visit(entry.value[0])
        return true
      }
      default: {
        const member = entries.members.next()
        if (member.done) return false
        container.count += 1
        visit(member.value)
        return true
      }
    }
  }
  const complete = (container: Container): void => {
    stack.pop()
    if (!container.rebuilt) {
      // Nothing was flushed since the container was entered, so its
      // pending children become the one inline value.
      pending.length = container.mark
      pending.push(container.value)
      return
    }
    flush()
    ops.push(container.entries.kind, container.count)
  }

  const finished = (): boolean => started && stack.length === 0
  const next = (): Uint8Array | undefined => {
    if (finished()) return undefined
    walked = 0
    if (!started) {
      started = true
      visit(fold.state)
    }
    for (let top = stack.at(-1); top; top = stack.at(-1)) {
      if (walked >= SLICE_VALUES) {
        rebuildOpen()
        flush()
        return close()
      }
      if (!advance(top)) complete(top)
    }
    flush()
    return close()
  }
  return { next, finished }
}

interface EncodedFold {
  readonly bytes: Uint8Array
  readonly slices: number
}

/** Encodes the fold's state slice by slice. Each slice compresses on another
 *  thread, and the encoding then waits for one turn of the event loop before
 *  the next slice, and resolves to undefined when `stop` is true before a
 *  slice. Throws `UncacheableState` for a state it cannot restore, and once
 *  the compressed bytes pass MAX_FOLD_BYTES. */
async function encodeFoldState(fold: FoldToSave, stop: () => boolean): Promise<EncodedFold | undefined> {
  const encoder = sliceEncoder(fold)
  const compressed: Uint8Array[] = []
  let bytes = 0
  for (let slice = encoder.next(); slice; slice = encoder.next()) {
    const frame = await Bun.zstdCompress(slice, { level: 1 })
    bytes += frame.byteLength
    if (bytes > MAX_FOLD_BYTES) throw new UncacheableState(`compressed to more than ${MAX_FOLD_BYTES} bytes`)
    compressed.push(frame)
    // The compression's completion alone is no turn of the event loop: on a
    // busy host Bun can run it and the next slice before any timer or
    // immediate, so the whole save would hold the thread.
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    if (!encoder.finished() && stop()) return undefined
  }
  return { bytes: Buffer.concat(compressed), slices: compressed.length }
}

/** Replaces the top entries of `stack` with the container that `code` builds of them.
 *  @yields {void} Between two runs of BUILD_ENTRIES entries. */
function* pushRebuilt(stack: unknown[], code: number, count: number): Generator<void, void> {
  const items = stack.splice(stack.length - (KEYED.has(code) ? 2 * count : count))
  const startsRun = (entry: number): boolean => entry > 0 && entry % BUILD_ENTRIES === 0
  switch (code) {
    case ARRAY: stack.push(items); return
    case RECORD: {
      const record: { [key: string]: unknown } = {}
      for (let entry = 0; entry < count; entry += 1) {
        if (startsRun(entry)) yield
        const key = items[2 * entry]
        const value = items[2 * entry + 1]
        if (typeof key !== "string") throw new TypeError("a record key is not a string")
        // A data property even for the key `__proto__`, which JSON.parse
        // makes an own key and which an assignment would make the prototype.
        if (key === "__proto__") Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true })
        else record[key] = value
      }
      stack.push(record)
      return
    }
    case MAP: {
      const map = new Map<unknown, unknown>()
      for (let entry = 0; entry < count; entry += 1) {
        if (startsRun(entry)) yield
        map.set(items[2 * entry], items[2 * entry + 1])
      }
      stack.push(map)
      return
    }
    case SET: {
      const set = new Set<unknown>()
      for (let entry = 0; entry < count; entry += 1) {
        if (startsRun(entry)) yield
        set.add(items[entry])
      }
      stack.push(set)
      return
    }
    case HASH_MAP: {
      // Changed in place until it is complete, which costs a third of
      // `HashMap.fromIterable`: that copies a path for each entry.
      const map = HashMap.beginMutation(HashMap.empty<unknown, unknown>())
      for (let entry = 0; entry < count; entry += 1) {
        if (startsRun(entry)) yield
        HashMap.set(map, items[2 * entry], items[2 * entry + 1])
      }
      stack.push(HashMap.endMutation(map))
      return
    }
    case HASH_SET: {
      let set = HashSet.empty<unknown>()
      for (let entry = 0; entry < count; entry += 1) {
        if (startsRun(entry)) yield
        set = HashSet.add(set, items[entry])
      }
      stack.push(set)
      return
    }
    default: throw new Error(`unknown build code ${code}`)
  }
}

/** The state that `encodeFoldState` encoded, with every reference that it
 *  shared within a slice shared.
 *  @yields {void} Between two bounded units: the decompression, each slice, and
 *  each further run of entries of a container that a slice completes. */
function* decodeFoldState(bytes: Uint8Array): Generator<void, object> {
  const stream = Bun.zstdDecompressSync(bytes)
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength)
  const stack: unknown[] = []
  for (let at = 0; at < stream.byteLength;) {
    yield
    const length = view.getUint32(at, true)
    const slice: unknown = deserialize(stream.subarray(at + 4, at + 4 + length))
    at += 4 + length
    if (!Array.isArray(slice) || !Array.isArray(slice[0]) || !Array.isArray(slice[1])) throw new TypeError("a slice is not values and operations")
    const values: unknown[] = slice[0]
    const ops: unknown[] = slice[1]
    let taken = 0
    for (let index = 0; index < ops.length; index += 2) {
      const code = ops[index]
      const count = ops[index + 1]
      if (typeof code !== "number" || typeof count !== "number") throw new TypeError("an operation is not a code and a count")
      if (code === PUSH) {
        if (taken + count > values.length) throw new Error("a slice pushes more values than it holds")
        for (let pushed = 0; pushed < count; pushed += 1) stack.push(values[taken + pushed])
        taken += count
      } else {
        if ((KEYED.has(code) ? 2 * count : count) > stack.length) throw new Error("a container takes more entries than the stack holds")
        yield* pushRebuilt(stack, code, count)
      }
    }
  }
  const state = stack[0]
  if (stack.length !== 1 || typeof state !== "object" || state === null) throw new Error("fold state is not one object")
  return state
}
