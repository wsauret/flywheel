import { errorMessage } from "../../diagnostics/error-message.js"
import type { AsyncEventReadSurface, FoldAnchor, FoldScope } from "../store/event-store-types.js"
import { foldPageSlot, staleReason } from "./projection-fold-cache.js"
import { PageMap, PageSet, pageRecord, type MapRoot, type PageRecord } from "./projection-page-map.js"
import type { PageBuild, PageSlot } from "./projection-page-store.js"

/** A lazy read of a persisted page failed: its block is missing or damaged,
 *  or the cache closed. The pages are already unpublished, and no later save
 *  of these pages writes. The owner discards its state and folds again from
 *  the facts. */
export class ProjectionPageError extends Error {}

// How many pages objects have failed in this process. A request retries only
// while its attempts find newly failed pages, so its retries end.
let failedPages = 0

/** Runs `request` again after it met a failed page, until an attempt meets
 *  no newly failed one. A projection whose pages failed folds again from its
 *  facts on its next read, so the next attempt reads verified state. Use it
 *  only around work that writes nothing before its reads, or whose writes a
 *  repeat finds already done.
 *  @throws {Error} The first error that is not a `ProjectionPageError`, or a
 *  page error that a repeat cannot cure. */
export async function recoverProjectionPages<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const before = failedPages
    try {
      return await request()
    } catch (error) {
      // The first attempt can read a state that another reader's failure
      // already retired, so it always gets one repeat.
      if (!(error instanceof ProjectionPageError) || (attempt > 0 && failedPages === before)) throw error
    }
  }
}

/** The persisted fold of one projection as named collections, read lazily
 *  (ARCH-SUBSTRATE-003, ARCH-SUBSTRATE-017, ARCH-SUBSTRATE-046). Opening,
 *  a lookup, and an edit read and write only the path of the key, never the
 *  history or the whole collection; enumeration reads every page of its
 *  collection. A name belongs to one kind of collection in every version
 *  that writes it. Values, and the manifest, are structured-clone data
 *  (plain objects, arrays, Map, Set, Date, byte arrays) that the caller never
 *  changes after it assigns them. A lazy read that fails throws
 *  `ProjectionPageError`. */
export interface ProjectionPages {
  /** The position of the last fact folded into the opened pages, 0 on a miss. */
  readonly position: number
  /** True once a lazy read of these pages failed. Its owner folds again. */
  readonly failed: boolean
  /** The position through which every committed fact was read, 0 on a miss. */
  readonly readPosition: number
  /** The manifest that the opened pages were saved with, undefined on a miss. */
  manifest<T extends object>(): T | undefined
  /** The same Map for every call with `name`, in insertion order. */
  map<T>(name: string): Map<string, T>
  /** An empty Map that replaces `name` from now on. A Map returned earlier
   *  keeps its content and stays readable. */
  replaceMap<T>(name: string): Map<string, T>
  /** The same null-prototype record for every call with `name`. A write
   *  through an object that inherits from it changes only that object. */
  record<T>(name: string): { [key: string]: T }
  /** An empty record that replaces `name` from now on. A record returned
   *  earlier keeps its content and stays readable. */
  replaceRecord<T>(name: string): { [key: string]: T }
  /** The same Set for every call with `name`, in insertion order. */
  set(name: string): Set<string>
  /** Saves every collection as it is now, with `manifest`, after the cache's
   *  quiet period, unless a later save asks first. It returns at once and
   *  copies nothing: an edit after the call does not change what it saves.
   *  It writes nothing when a rewrite in the scope followed the open, or
   *  when the published pages already read past `readPosition`. */
  save<M extends object>(position: number, readPosition: number, manifest: M): void
}

// 2: a large value is a block of its own.
const PAGES_FORMAT = 2

type Kind = "map" | "record" | "set"

interface SavedCollection {
  readonly name: string
  readonly kind: Kind
  readonly map: MapRoot
}

/** The one block that names a saved fold, so its manifest and collections
 *  publish together. */
interface PagesRoot {
  readonly format: number
  readonly identity: string
  readonly position: number
  readonly readPosition: number
  readonly generation: number
  readonly anchor: FoldAnchor | null
  readonly manifest: object
  readonly collections: readonly SavedCollection[]
}

interface Collection {
  readonly kind: Kind
  readonly map: PageMap<unknown>
  readonly view: Map<string, unknown> | Set<string> | PageRecord<unknown>
}

/** The pages of `key` over `reader`, bound to format `version` across
 *  builds and to `scope`. It adopts the published pages only when the store
 *  proves their position, rewrite generation, and anchor current, and
 *  otherwise returns empty pages at position 0. `placement` shares one tree
 *  between the placements of a projection that folds the same in each.
 *  Undefined when no cache is attached to the reader or the reader cannot
 *  read fold evidence. */
export async function openProjectionPages(
  reader: AsyncEventReadSurface, key: string, version: number, scope: FoldScope, placement?: string,
): Promise<ProjectionPages | undefined> {
  const slot = foldPageSlot(reader, key, version, JSON.stringify([scope.aggregateId, scope.aggregateIds, scope.types]), placement)
  if (!slot) return undefined
  const stored = slot.load<PagesRoot>()
  const at = stored?.readPosition ?? 0
  const { foldEvidence } = await reader.readPage(scope, at, at, false, "deferred", { anchorAt: at })
  if (!foldEvidence) return undefined
  const stale = stored && (stored.format !== PAGES_FORMAT || stored.identity !== slot.identity ? "format" : staleReason(stored, foldEvidence))
  if (stale) slot.discard(stale)
  const root = stale ? undefined : stored
  return pagesOver(reader, scope, slot, root, root?.generation ?? foldEvidence.generation)
}

function pagesOver(reader: AsyncEventReadSurface, scope: FoldScope, slot: PageSlot, root: PagesRoot | undefined, generation: number): ProjectionPages {
  const stored = new Map(root?.collections.map((saved) => [saved.name, saved]))
  const collections = new Map<string, Collection>()
  let failed = false
  const read = <T>(hash: string): T => {
    try {
      return slot.read<T>(hash)
    } catch (error) {
      if (!failed) failedPages += 1
      failed = true
      throw new ProjectionPageError(`the persisted pages of a projection are unavailable: ${errorMessage(error)}`, { cause: error })
    }
  }
  const create = (kind: Kind, map: PageMap<unknown>): Collection => ({
    kind,
    map,
    view: kind === "map" ? map : kind === "set" ? new PageSet(map) : pageRecord(map),
  })
  function collection<V>(name: string, kind: Kind, replace = false): V {
    let found = replace ? undefined : collections.get(name)
    if (!found) {
      const saved = replace ? undefined : stored.get(name)
      if (saved && saved.kind !== kind) throw new Error(`projection pages hold "${name}" as a ${saved.kind}, not a ${kind}`)
      found = create(kind, new PageMap<unknown>(read, saved?.map))
      collections.set(name, found)
      stored.delete(name)
    }
    if (found.kind !== kind) throw new Error(`projection pages hold "${name}" as a ${found.kind}, not a ${kind}`)
    // SAFETY: a collection's view is the kind of its name, which its owner
    // reads with one value type in each format version.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a name-keyed collection erases the value type its owner assigns
    return found.view as V
  }
  return {
    position: root?.position ?? 0,
    readPosition: root?.readPosition ?? 0,
    get failed() { return failed },
    manifest<T extends object>(): T | undefined {
      // SAFETY: the manifest is the one that this key's format version saved.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the manifest that this key's format version saved
      return root?.manifest as T | undefined
    },
    map: <T>(name: string) => collection<Map<string, T>>(name, "map"),
    replaceMap: <T>(name: string) => collection<Map<string, T>>(name, "map", true),
    record: <T>(name: string) => collection<PageRecord<T>>(name, "record"),
    replaceRecord: <T>(name: string) => collection<PageRecord<T>>(name, "record", true),
    set: (name) => collection<Set<string>>(name, "set"),
    save(position, readPosition, manifest) {
      const snapshots = Array.from(collections, ([name, { kind, map }]) => ({ name, kind, snapshot: map.snapshot() }))
      // A collection that this process never opened keeps its saved pages,
      // which the adopted root keeps pinned.
      const kept = [...stored.values()]
      slot.save(readPosition, async (): Promise<PageBuild | string> => {
        const { foldEvidence } = await reader.readPage(scope, readPosition, readPosition, false, "deferred", { anchorAt: readPosition })
        if (!foldEvidence) return "no evidence"
        if (foldEvidence.generation !== generation) return "rewritten"
        return function* (writer) {
          const saved: SavedCollection[] = [...kept]
          for (const { name, kind, snapshot } of snapshots) saved.push({ name, kind, map: yield* snapshot(writer) })
          const pages: PagesRoot = {
            format: PAGES_FORMAT, identity: slot.identity, position, readPosition, generation, anchor: foldEvidence.anchor, manifest, collections: saved,
          }
          return writer.put(pages, saved.flatMap(({ map }) => map.hash ? [map.hash] : []))
        }
      })
    },
  }
}
