import { afterEach, describe, expect, it } from "bun:test"

import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { buildSessionMetadataAppend, createSessionMetadataStore } from "../../../../src/orchestration/session/metadata/catalog/session-metadata-store"
import { cleanupTmpRoot, makeTmpDir, minimalSession } from "./_session-manager-fixtures"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"


const ownedStores: LocalSqliteEventStore[] = []
afterEach(() => {
  for (const store of ownedStores.splice(0)) store.close()
  cleanupTmpRoot()
})

function makeStore(baseDir: string): ReturnType<typeof createSessionMetadataStore> {
  const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  ownedStores.push(eventStore)
  return createSessionMetadataStore({ reader: asAsyncEventReadSurface(eventStore), writer: asAsyncEventWriter(eventStore) })
}

// The production delete shape (SessionManager.delete): an unconditional
// tombstone appended without reading current state, so a corrupt session
// never blocks its own removal.
function deletedTombstone(id: string) {
  return buildSessionMetadataAppend(id, {
    type: "session.deleted",
    version: 1,
    actor: "flywheel",
    payload: { lastUpdated: new Date().toISOString() },
  })
}

describe("SessionMetadataStore writes", () => {
  it("reports a missing session without creating it on metadata or lifecycle updates", async () => {
    const store = makeStore(makeTmpDir())
    const id = "non-existent"
    expect(await store.updateLabel(id, { label: "L", shortLabel: "S" }, "generated")).toBe(false)
    expect(await store.updateChatMetadata(id, { providerConversationId: "c-1" })).toBe(false)
    expect(await store.transitionLifecycle(id, "inactive")).toEqual({ kind: "missing" })
    expect(await store.read(id)).toBeNull()
  })

  it("a user rename blocks generated titles at write time and when a racing fact lands", async () => {
    const baseDir = makeTmpDir()
    const store = makeStore(baseDir)
    const id = await store.create(minimalSession())

    expect(await store.updateLabel(id, { label: "My Chat", shortLabel: "My" }, "user")).toBe(true)
    expect((await store.readOrThrow(id)).userNamed).toBe(true)

    expect(await store.updateLabel(id, { label: "Generated Title", shortLabel: "Gen" }, "generated")).toBe(false)
    expect((await store.readOrThrow(id)).label).toBe("My Chat")

    // A racing generator can bypass the pre-append check. Replay must still honor the rename.
    await store.appendFacts([{
      aggregateId: `session:${id}`,
      type: "session.label.updated",
      version: 1,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId: id,
      payload: { label: "Generated Title", shortLabel: "Gen", name: "Generated Title", lastUpdated: new Date().toISOString() },
    }])

    expect((await store.readOrThrow(id)).label).toBe("My Chat")
  })

  it("only the first user rename to the current labels changes ownership", async () => {
    const store = makeStore(makeTmpDir())
    const labels = { label: "Same", shortLabel: "Sm" }
    const id = await store.create(minimalSession({ ...labels, name: "Same" }))

    expect(await store.updateLabel(id, labels, "generated")).toBe(false)
    expect(await store.updateLabel(id, labels, "user")).toBe(true)
    expect((await store.readOrThrow(id)).userNamed).toBe(true)
    expect(await store.updateLabel(id, labels, "user")).toBe(false)
  })

  it("transitionLifecycle is atomic: two concurrent transitions from the same state -- exactly one wins", async () => {
    const baseDir = makeTmpDir()
    const store = makeStore(baseDir)
    const id = await store.create(minimalSession({ lifecycleState: "active" }))

    const results = await Promise.all([
      store.transitionLifecycle(id, "inactive"),
      store.transitionLifecycle(id, "inactive"),
    ])

    expect(results).toContainEqual({ kind: "transitioned", from: "active", to: "inactive" })
    expect(results).toContainEqual({ kind: "noop" })
    expect((await store.readOrThrow(id)).lifecycleState).toBe("inactive")
  })

  it("transitionLifecycle carries its transition past another fact of the session that lands during it", async () => {
    const baseDir = makeTmpDir()
    const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    ownedStores.push(eventStore)
    const store = createSessionMetadataStore({ reader: asAsyncEventReadSurface(eventStore), writer: asAsyncEventWriter(eventStore) })
    const id = await store.create(minimalSession({ lifecycleState: "active" }))

    const initialSeq = eventStore.aggregateSeq(`session:${id}`)
    expect(await store.transitionLifecycle(id, "active")).toEqual({ kind: "noop" })
    expect(eventStore.aggregateSeq(`session:${id}`)).toBe(initialSeq)

    // The session's duration lands after the transition read the session's
    // sequence and before it appends, as a stop's close meets it.
    const transition = store.transitionLifecycle(id, "inactive")
    eventStore.append({ aggregateId: `session:${id}`, type: "session.duration.recorded", version: 1, timestamp: Date.now(), actor: "flywheel", sessionId: id, payload: { accumulatedActiveMs: 5 } })

    expect(await transition).toEqual({ kind: "transitioned", from: "active", to: "inactive" })
    expect((await store.readOrThrow(id)).lifecycleState).toBe("inactive")
  })

  it("a tombstone append for a never-existed session does not throw", async () => {
    const baseDir = makeTmpDir()
    const store = makeStore(baseDir)

    await expect(store.appendFacts([deletedTombstone("non-existent")])).resolves.toHaveLength(1)
  })

})
