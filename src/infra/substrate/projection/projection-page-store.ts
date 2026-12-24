import { deserialize, serialize } from "bun:jsc"
import { runInTaskTurn, yieldToNextTask } from "../../process/task-scheduling.js"
import type { FoldCacheReader, PageBatch, PageBlock } from "./projection-fold-file.js"
import type { FoldFileWrite } from "./projection-fold-cache.js"

/** Writes the blocks of one save. */
export interface PageWriter {
  /** True once the root of this save is published. Until then, another save
   *  must write the blocks of this one again. */
  readonly committed: boolean
  /** Stores `block` with links to the blocks it names and returns its hash. */
  put<B extends object>(block: B, links: readonly string[]): string
}

/** The blocks of a root, written slice by slice. It returns the root's hash. */
export type PageBuild = (writer: PageWriter) => Generator<void, string>

/** One versioned page tree in one placement. */
export interface PageSlot {
  /** The role, key, version, and scope that name the slot. */
  readonly identity: string
  /** The published root, pinned until this slot is collected or the cache
   *  closes, or undefined on a miss or a failure of the file. */
  load<T>(): T | undefined
  /** One block of the pinned tree. A missing or damaged block, or a closed
   *  cache, throws after it unpublishes the root and stops every later save
   *  of this slot. */
  read<T>(hash: string): T
  /** Unpublishes the root that this slot loaded, for `reason`. */
  discard(reason: string): void
  /** Publishes the root that `prepare` builds after the quiet period, unless
   *  a later save asks first. `prepare` runs once the save starts and
   *  returns the reason when the fold may not be saved. A root never
   *  replaces a published root of a later `cursor`. */
  save(cursor: number, prepare: () => Promise<PageBuild | string>): void
}

/** Blocks built in one unit of this thread and written in one transaction. */
const BATCH_BLOCKS = 16

interface PageStoreOptions {
  /** The reads of the file on this thread, or undefined for a cache that is closed or has no file yet. */
  readonly reader: () => FoldCacheReader | undefined
  /** Runs one write of the file, and answers undefined for a cache that is closed or whose file failed it. */
  readonly write: FoldFileWrite
  readonly closed: () => boolean
  /** A fresh coalescing request of the cache's quiet policy. */
  readonly quietRequest: () => (save: () => void) => void
  readonly onPageSave?: (key: string) => void
  readonly onPageIO?: (operation: "read" | "write", bytes: number) => void
  readonly failure: (operation: string, error: unknown) => void
  readonly decide: (decision: "stale" | "not saved", role: string, key: string, reason: string) => void
}

/** The page slots of one open cache file. This thread encodes and hashes the
 *  blocks, because a block names its children by their hashes, and reads
 *  them, because a fold reads its collections synchronously. */
export function createPageStore(options: PageStoreOptions) {
  const { write: writeFile } = options
  // The root that this cache last unpublished for each slot identity, whose
  // delete the file may not have written yet. A later save can publish the
  // same content again.
  const discarded = new Map<string, string>()
  // A slot's pins live as long as any page or collection that can still read
  // through it, which the registry's eviction of a projection does not end.
  const collected = new FinalizationRegistry<string>((pins) => { void writeFile("releasePages", pins) })

  function slot(role: string, key: string, version: number, scope: string): PageSlot {
    const identity = JSON.stringify([role, key, version, scope])
    const pins = crypto.randomUUID()
    const request = options.quietRequest()
    let published: string | undefined
    let failed = false
    // The loaded root while this slot builds on it, and the file's answer to its pin.
    let adopted: { readonly root: string; pinned: Promise<boolean | undefined> } | undefined
    let pending: (() => Promise<void>) | undefined
    let running = false

    function decoded<T>(hash: string, body: Uint8Array | null | undefined): T {
      if (!body) throw new Error("a projection page is missing")
      if (Bun.SHA256.hash(body, "hex") !== hash) throw new Error("a projection page is damaged")
      options.onPageIO?.("read", body.byteLength)
      // SAFETY: the bytes match the hash that a root of this slot named, and
      // the slot identity names the version of the code that wrote them.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: authenticated bytes of a block that this slot's version wrote
      return deserialize(body) as T
    }

    function discard(reason: string): void {
      const root = published
      if (!root) return
      options.decide("stale", role, key, reason)
      adopted = undefined
      discarded.set(identity, root)
      void writeFile("discardPages", identity, root)
    }

    /** False once a save of this slot could link blocks that the file no longer keeps. */
    async function buildsOnKeptRoot(): Promise<boolean> {
      const loaded = adopted
      if (!loaded) return true
      // The file failed the pin, for example over another process's lock. The
      // root's tree is whole for as long as the root itself is stored.
      if (await loaded.pinned === undefined) loaded.pinned = writeFile("pinPages", pins, loaded.root)
      return await loaded.pinned === true
    }

    function load<T>(): T | undefined {
      try {
        const head = options.reader()?.head(identity)
        if (!head || discarded.get(identity) === head.hash) return undefined
        published = head.hash
        const root = decoded<T>(head.hash, head.body)
        // Every block names its own content, so a read never waits for the
        // pin: a block that another process collected first is a missing
        // block, which the read reports.
        adopted = { root: head.hash, pinned: writeFile("pinPages", pins, head.hash) }
        return root
      } catch (error) {
        options.failure("load pages", error)
        discard("unreadable")
        return undefined
      }
    }

    async function write(cursor: number, prepare: () => Promise<PageBuild | string>): Promise<void> {
      if (failed) return
      if (!await buildsOnKeptRoot()) {
        if (!options.closed()) options.decide("not saved", role, key, "the loaded root is not pinned")
        return
      }
      const build = await prepare()
      if (typeof build === "string") {
        options.decide("not saved", role, key, build)
        return
      }
      let blocks: PageBlock[] = []
      // The blocks of this save that no block of it links yet.
      const frontier = new Set<string>()
      let committed = false
      const writer: PageWriter = {
        get committed() { return committed },
        put(value, links) {
          const body = serialize(value, { binaryType: "nodebuffer" })
          const hash = Bun.SHA256.hash(body, "hex")
          options.onPageIO?.("write", body.byteLength)
          blocks.push({ hash, body, links })
          frontier.add(hash)
          for (const link of links) frontier.delete(link)
          return hash
        },
      }
      const work = build(writer)
      const batch = (): string | undefined => {
        for (let written = 0; written < BATCH_BLOCKS; written += 1) {
          const result = work.next()
          if (result.done === true) return result.value
        }
        return undefined
      }
      const send = (rest: Pick<PageBatch, "frontier" | "publish">) => {
        const sent = blocks
        blocks = []
        return writeFile("savePages", { slot: identity, pins, blocks: sent, ...rest })
      }
      // A read of this slot can fail while the save waits.
      const writable = (): boolean => !options.closed() && !failed
      // True while the file can hold pins of this save's frontier.
      let frontierPinned = false
      try {
        while (writable()) {
          const root = await runInTaskTurn("projection-pages", batch)
          if (!writable()) return
          if (root === undefined) {
            frontierPinned = true
            if (await send({ frontier: [...frontier] }) === undefined) return
            await yieldToNextTask()
            continue
          }
          const answer = await send({ frontier: [], publish: { root, cursor } })
          if (answer === undefined) return
          frontierPinned = false
          committed = answer
          if (!committed) {
            options.decide("not saved", role, key, "behind")
            return
          }
          published = root
          // The new root can link the block that failed while the file published it.
          if (failed) discard("unreadable")
          else {
            discarded.delete(identity)
            options.onPageSave?.(key)
          }
          return
        }
      } finally {
        if (frontierPinned) {
          blocks = []
          await send({ frontier: [] })
        }
      }
    }

    async function drain(): Promise<void> {
      if (running) return
      running = true
      try {
        while (pending) {
          const save = pending
          pending = undefined
          try {
            await save()
          } catch (error) { options.failure("save pages", error) }
        }
      } finally { running = false }
    }

    const pageSlot: PageSlot = {
      identity,
      load,
      discard,
      read<T>(hash: string): T {
        try {
          const reader = options.reader()
          if (!reader) throw new Error("the projection fold cache is closed")
          return decoded<T>(hash, reader.block(hash))
        } catch (error) {
          failed = true
          discard("unreadable")
          throw error
        }
      },
      save(cursor, prepare) {
        request(() => {
          pending = () => write(cursor, prepare)
          void drain()
        })
      },
    }
    collected.register(pageSlot, pins)
    return pageSlot
  }

  return { slot }
}
