import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types.js"
import { ensureSessionDir, resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { deleteSessionArtifacts } from "../../../../src/orchestration/session/persistence/storage/session-artifacts.js"
import { buildSessionMetadataAppend, createSessionMetadataStore } from "../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import type { Session } from "../../../../src/orchestration/session/metadata/schemas.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

export function makeMetadataStore(
  baseDir: string,
  store: LocalSqliteEventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir))),
): ReturnType<typeof createSessionMetadataStore> {
  return createSessionMetadataStore({
    reader: asAsyncEventReadSurface(store),
    writer: asAsyncEventWriter(store),
  })
}

export async function createStoredSession(data: Session, baseDir: string, id?: string, store?: LocalSqliteEventStore): Promise<string> {
  const ownedStore = store ?? createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  const metadata = makeMetadataStore(baseDir, ownedStore)
  try {
    const sessionId = id ?? metadata.allocateId()
    ensureSessionDir(sessionId, projectStateDir(baseDir))
    return await metadata.create(data, sessionId)
  } finally {
    if (!store) ownedStore.close()
  }
}

export async function readStoredSession(id: string, baseDir: string, store?: LocalSqliteEventStore): Promise<Session | null> {
  const ownedStore = store ?? createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  try {
    return await makeMetadataStore(baseDir, ownedStore).read(id)
  } finally {
    if (!store) ownedStore.close()
  }
}

export async function listStoredSessions(baseDir: string, store?: LocalSqliteEventStore): Promise<readonly { id: string; data: Session }[]> {
  const ownedStore = store ?? createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  try {
    return (await makeMetadataStore(baseDir, ownedStore).list()).entries
  } finally {
    if (!store) ownedStore.close()
  }
}

/** Mirrors SessionManager.delete in miniature: the unconditional
 *  `session.deleted` tombstone through the metadata store's transactional
 *  append, then artifact removal. */
export async function deleteStoredSession(id: string, baseDir: string, store?: LocalSqliteEventStore): Promise<void> {
  const ownedStore = store ?? createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  try {
    await makeMetadataStore(baseDir, ownedStore).appendFacts([buildSessionMetadataAppend(id, {
      type: "session.deleted",
      version: 1,
      actor: "flywheel",
      payload: { lastUpdated: new Date().toISOString() },
    })])
  } finally {
    if (!store) ownedStore.close()
  }
  deleteSessionArtifacts(id, projectStateDir(baseDir))
}

export function newSessionId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12)
}
