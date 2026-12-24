import { Database } from "bun:sqlite"
import { attachProjectionFoldCache, openProjectionFoldCache } from "../../src/infra/substrate/projection/projection-fold-cache.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type AsyncEventWriter, type LocalSqliteEventStore } from "../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../src/infra/substrate/store/sqlite-event-store.js"
import { createConversationTreeProjection } from "../../src/orchestration/session/conversation/conversation-projection.js"

/** A later process over the event store `dbFile`: its own store connection,
 *  reader, and writer, with a fold cache at `cachePath` attached. */
interface LaterProcess {
  readonly store: LocalSqliteEventStore
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  close(): Promise<void>
}

/** Saves the fold of conversation `conversationId` to the fold cache at
 *  `cachePath` in one process, zeroes every saved page block whose bytes
 *  hold `marker`, and opens a later process over the damaged cache. The
 *  later process opens the published pages and meets the damage only when
 *  it reads a value of a damaged block. Put `marker` in a value of some
 *  thousand bytes, which is a block of its own.
 *  @throws {Error} When no saved block holds `marker`, so a test never
 *  passes over undamaged pages. */
export async function laterProcessWithDamagedPages(input: {
  readonly dbFile: string
  readonly cachePath: string
  readonly conversationId: string
  readonly marker: string
}): Promise<LaterProcess> {
  const seeding = createSqliteEventStore(input.dbFile)
  const saved = Promise.withResolvers<void>()
  const seedCache = openProjectionFoldCache(input.cachePath, "build-a", { afterFacts: 1, quietMs: 0, onPageSave: () => saved.resolve() })
  try {
    const reader = asAsyncEventReadSurface(seeding)
    attachProjectionFoldCache([reader], seedCache, "state")
    await createConversationTreeProjection(reader, input.conversationId).replay()
    await saved.promise
  } finally {
    await seedCache.close()
    seeding.close()
  }
  const damage = new Database(input.cachePath)
  try {
    const { changes } = damage.query("update page_block set body = zeroblob(length(body)) where instr(body, cast(? as blob)) > 0 and hash not in (select hash from page_root where owner = '')").run(input.marker)
    if (changes === 0) throw new Error(`no saved page block holds ${input.marker}`)
  } finally {
    damage.close()
  }
  const store = createSqliteEventStore(input.dbFile)
  const cache = openProjectionFoldCache(input.cachePath, "build-a")
  const reader = asAsyncEventReadSurface(store)
  attachProjectionFoldCache([reader], cache, "state")
  return { store, reader, writer: asAsyncEventWriter(store), close: async () => { await cache.close(); store.close() } }
}
