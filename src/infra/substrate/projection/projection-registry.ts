import { bindHeldKey } from "./event-projection.js"
import type { AsyncEventReadSurface } from "../store/event-store-types.js"

/** The one owner of a projection's lifetime.
 *
 *  `createEventProjection` initializes lazily on its first awaited operation.
 *  Rebuilding one discards the cursor and repeats the aggregate's history. Every
 *  factory over it looked like a cheap constructor and was called per read in
 *  eight places, which is how one background sweep came to re-read fifty-one
 *  workflow aggregates from position zero on every pass.
 *
 *  Registering here inverts that. A factory names what it builds, and the
 *  second caller gets the projection the first one built, folded forward
 *  rather than rebuilt. Holding is what happens by default and building per
 *  call is not expressible, so the next factory cannot reintroduce the bug by
 *  forgetting to hold. `bun run lint:projections` keeps it that way.
 *
 *  Freshness does not depend on who holds it: `replay()` reads through a
 *  committed position captured after its call, so a held projection folds
 *  another process's commits on the next read. In an executor that position
 *  is the head of the next state response, or of one capture shared by every
 *  replay waiting when no response is coming, and the pages after it come
 *  from the commit window when it has heard through that position and holds
 *  the facts (ARCH-SUBSTRATE-019), so an idle replay costs no page request. A push-fed owner that
 *  never wants that check keeps using `apply()` and `getState()` on the same instance; the two paths compose,
 *  because both serialize reads through the same committed position authority.
 *  Owners must await the initial replay and each apply before reading state. */

/** Projections of one family held for one reader before the least recently
 *  used is dropped.
 *
 *  Counted per family because the families are not comparable in size. Measured
 *  by holding the heaviest aggregates of a real workspace: a budget projection
 *  is 10 KB and a workflow queue 15 KB, while a tool execution projection is
 *  2.6 MB and a conversation tree 5 MB, because both hydrate tool content into
 *  their state. One count across all of them is either wasteful for the small
 *  families or, at 64 conversation trees, 317 MB of heap for the large.
 *
 *  Eviction drops only the registry's reference. A miss builds a new instance
 *  and folds the aggregate again from its start. An owner that captured the
 *  evicted instance, such as a tree storage or a budget store, keeps feeding
 *  and reading it, so after an eviction two instances of one key can be live
 *  and the aggregate is folded twice. A reader that sits beside such an owner
 *  must read the owner's state, not ask the registry again: at these low
 *  counts, many held conversations evict on almost every ask. */
const HELD_PER_FAMILY: ReadonlyMap<string, number> = new Map([
  // Matches the transcript cache's resident count: the same "sessions a user
  // switches between" working set, sized against the same kind of state.
  ["conversation-tree", 8],
  ["tool-execution", 8],
  // The children whose cards one large chat shows, each a small fold. A child
  // evicted past this bound starts again from its persisted fold, if any.
  ["subagent-measure", 256],
  // The same delegated conversations. Only link sets and pending claims survive.
  ["pull-requests", 256],
])
const DEFAULT_HELD_PER_FAMILY = 64

/** The family a key belongs to: everything before its first id. Keys are built
 *  as `family:id`, and a family with no id is its own. */
function familyOf(key: string): string {
  const separator = key.indexOf(":")
  return separator === -1 ? key : key.slice(0, separator)
}

interface HeldEntry {
  /** The projection the registering factory built. Its state type is recovered
   *  at the call site, where the key that found it and the factory that made
   *  it are the same expression. */
  readonly projection: unknown
}

// Keyed by reader identity, so projections die with the store they read. A
// module singleton for the same reason the log sink is one: the identity of a
// reader is process-global, and threading a registry handle through every
// projection factory would be ceremony that buys nothing.
const heldByReader = new WeakMap<AsyncEventReadSurface, Map<string, Map<string, HeldEntry>>>()
/** Every reader's families, weakly, for the counts a memory record reports.
 *  A reader's families leave the set when the reader is collected. */
const heldFamilies = new Set<WeakRef<Map<string, Map<string, HeldEntry>>>>()
const forgetFamilies = new FinalizationRegistry<WeakRef<Map<string, Map<string, HeldEntry>>>>((ref) => heldFamilies.delete(ref))
/** Each pinned key over a reader: its count of pins, and whether its last
 *  release also drops it. */
interface Pin {
  count: number
  dropOnLastRelease: boolean
}
const pinsByReader = new WeakMap<AsyncEventReadSurface, Map<string, Pin>>()

/** The held projection for `key` over `reader`, built by `create` on first ask.
 *
 *  `key` must name everything that makes two projections different: the family
 *  and every id the factory closes over. Two factories that would fold
 *  different facts must not share a key, and the same factory asked twice for
 *  the same ids must reuse one. */
export function heldProjection<P extends object>(
  reader: AsyncEventReadSurface,
  key: string,
  create: () => P,
): P {
  let families = heldByReader.get(reader)
  if (!families) {
    families = new Map<string, Map<string, HeldEntry>>()
    heldByReader.set(reader, families)
    const ref = new WeakRef(families)
    heldFamilies.add(ref)
    forgetFamilies.register(families, ref)
  }
  const family = familyOf(key)
  let held = families.get(family)
  if (!held) {
    held = new Map<string, HeldEntry>()
    families.set(family, held)
  }

  const existing = held.get(key)
  if (existing) {
    // Re-inserting moves the entry to the end, which is what makes iteration
    // order least-recently-used order for the eviction below.
    held.delete(key)
    held.set(key, existing)
    // SAFETY: entries are only ever written by this function, under a key the
    // caller derives from the same factory it passes as `create`, so a hit
    // carries that factory's projection and therefore its state type.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a registry keyed by caller-derived strings erases the state type it stored
    return existing.projection as P
  }

  const projection = create()
  bindHeldKey(projection, key)
  held.set(key, { projection })
  trimFamily(reader, family)
  return projection
}

/** Drops the least recently used unpinned keys of one family until it is
 *  within its bound. A family whose keys are all pinned holds more than its
 *  bound while they are pinned. A release does not trim: a caller that pins
 *  a batch larger than the bound for one call, such as the workflow recovery
 *  reads, asks for the same batch again next, and its next call finds every
 *  fold held. The next build of a new key trims the family back. */
function trimFamily(reader: AsyncEventReadSurface, family: string): void {
  const held = heldByReader.get(reader)?.get(family)
  if (!held) return
  const bound = HELD_PER_FAMILY.get(family) ?? DEFAULT_HELD_PER_FAMILY
  const pins = pinsByReader.get(reader)
  for (const candidate of held.keys()) {
    if (held.size <= bound) return
    if (!pins?.has(candidate)) held.delete(candidate)
  }
}

/** Keeps the projection held for `key` over `reader` out of eviction until
 *  the returned release, which is idempotent. For an owner that keeps an
 *  aggregate open across many reads, such as a session whose runner is
 *  attached: its projection must not be folded again from its start because
 *  other keys of its family were asked for in between. Each pin counts, and
 *  the key is evictable again after its last release. With
 *  `dropOnLastRelease`, the last release also drops the key, for state that
 *  only its holders use. The pin holds the key, not an instance, so a key
 *  with no projection yet is pinned from its first build, and
 *  `releaseHeldProjection` still drops a pinned key. */
export function pinHeldProjection(reader: AsyncEventReadSurface, key: string, options: { readonly dropOnLastRelease?: boolean } = {}): () => void {
  let pins = pinsByReader.get(reader)
  if (!pins) {
    pins = new Map<string, Pin>()
    pinsByReader.set(reader, pins)
  }
  const readerPins = pins
  const pin = readerPins.get(key) ?? { count: 0, dropOnLastRelease: false }
  pin.count += 1
  if (options.dropOnLastRelease) pin.dropOnLastRelease = true
  readerPins.set(key, pin)
  let released = false
  return () => {
    if (released) return
    released = true
    pin.count -= 1
    if (pin.count > 0) return
    readerPins.delete(key)
    if (pin.dropOnLastRelease) releaseHeldProjection(reader, key)
  }
}

/** Drops the projection held for `key` over `reader` once no owner pins it:
 *  now when the key is unpinned, otherwise at its last release. For an owner
 *  that stops reading an aggregate that another owner may still hold open,
 *  which keeps reading the one instance it captured. Unlike
 *  `releaseHeldProjection`, this never makes a second instance of a pinned
 *  key. */
export function releaseHeldProjectionWhenUnpinned(reader: AsyncEventReadSurface, key: string): void {
  const pin = pinsByReader.get(reader)?.get(key)
  if (pin) pin.dropOnLastRelease = true
  else releaseHeldProjection(reader, key)
}

/** The number of projections held now in each family, summed over every
 *  reader that is still alive. A family that holds none is absent. */
export function heldProjectionCounts(): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const ref of heldFamilies) {
    for (const [family, held] of ref.deref() ?? []) {
      if (held.size > 0) counts.set(family, (counts.get(family) ?? 0) + held.size)
    }
  }
  return counts
}

/** Drops the one projection held for `key` over `reader`, if any, also when
 *  it is pinned. For an owner that must discard the held instance, such as a
 *  fold that has to seed again from the whole history. A caller that still
 *  holds the projection keeps its instance; the next `heldProjection` call
 *  for the key builds a new one. */
export function releaseHeldProjection(reader: AsyncEventReadSurface, key: string): void {
  heldByReader.get(reader)?.get(familyOf(key))?.delete(key)
}
