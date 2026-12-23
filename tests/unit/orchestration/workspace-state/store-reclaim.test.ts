import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { hasRequestIndex } from "../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { readStoreUsage } from "../../../../src/orchestration/session/persistence/storage/event-store-maintenance.js"
import { reclaimStoreExclusively, sqliteTemporaryDirectory, vacuumSpaceRefusal, vacuumSpaceShortfall } from "../../../../src/orchestration/workspace-state/store-reclaim.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { withEventStore } from "../../../../src/infra/substrate/store/with-event-store.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { finalizeTestSessionDeletion } from "../session/_session-manager-fixtures.js"
import { canonicalTestDirectory, temporaryDirectories, testDirectories } from "../../../helpers/directories.js"

const temporary = temporaryDirectories()
const GiB = 1024 * 1024 * 1024

describe("Reclaim storage", () => {
  test("refuses a short volume with how much more space it needs, and passes one with room", () => {
    expect(vacuumSpaceRefusal([{ directory: "/data", neededBytes: 3 * GiB, freeBytes: 4 * GiB }])).toBeUndefined()
    expect(vacuumSpaceRefusal([{ directory: "/data", neededBytes: 3 * GiB, freeBytes: GiB }])).toBe(
      "Reclaim storage needs 3.0 GiB free on the disk that holds /data, and 1.0 GiB is free. Free 2.0 GiB more, then run it again. Nothing was changed.",
    )
    expect(vacuumSpaceShortfall([{ directory: "/data", neededBytes: 3 * GiB, freeBytes: GiB }])).toBe("Free 2.0 GiB more on the disk that holds /data to reclaim storage.")
  })

  test.skipIf(process.platform === "win32")("checks the directory SQLite builds the copy in, which is not the runtime's temporary directory", () => {
    const chosen = temporary("flywheel-sqlite-tmp-")
    expect(sqliteTemporaryDirectory({ SQLITE_TMPDIR: chosen, TMPDIR: "/scratch/absent" })).toBe(chosen)
    expect(sqliteTemporaryDirectory({ SQLITE_TMPDIR: "/scratch/absent", TMPDIR: chosen })).toBe(chosen)
    // With neither set SQLite uses /var/tmp, where `os.tmpdir()` answers /tmp.
    expect(sqliteTemporaryDirectory({})).toBe("/var/tmp")
  })

  test("refuses an empty project, then prunes its legacy store and rebuilds it with incremental vacuum and a request-id index", async () => {
    const projectRoot = canonicalTestDirectory(temporary("flywheel-store-reclaim-"))
    expect(await reclaimStoreExclusively(projectRoot)).toMatchObject({ kind: "refused", reason: "no-store" })

    const directories = testDirectories(projectRoot)
    const prepared = prepareWorkspaceState(directories)
    prepared.generation.release()
    const dbPath = resolveEventStoreDbFile(projectRoot)
    const db = new Database(dbPath)
    try {
      // A store an older release created: no auto-vacuum mode.
      db.exec("PRAGMA auto_vacuum = NONE")
      db.exec("VACUUM")
      db.exec("drop index event_request_idx")
      db.exec("insert into event_sequence (aggregate_id, seq) values ('session:old', 4)")
      db.query(`
        with recursive n(i) as (select 0 union all select i + 1 from n where i < 3)
        insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload)
        select 'old-' || i, 'session:old', i + 1, 'model.stream.event_observed', 1, 1000 + i, 'provider', 'old', $payload from n
      `).run({ $payload: JSON.stringify({ blob: "x".repeat(1024 * 1024) }) })
    } finally {
      db.close()
    }
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(false)

    const records: DebugLogRecordInput[] = []
    await Log.init({ forward: (record) => { records.push(record) } })
    const outcome = await reclaimStoreExclusively(projectRoot).finally(() => Log.closeGlobal())

    expect(outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: 4 })
    expect(records.filter((record) => record.type === "event_store.request_index.built")).toHaveLength(1)
    const reclaimed = new Database(dbPath, { readonly: true })
    try {
      expect(hasRequestIndex(reclaimed)).toBe(true)
    } finally {
      reclaimed.close()
    }
    if (outcome.kind !== "reclaimed") throw new Error("not reclaimed")
    expect(outcome.afterBytes).toBeLessThan(outcome.beforeBytes / 2)
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(true)
  })

  test.each([
    ["erases the deleted chats of a project", "other", ["session.deleted"]],
    ["keeps the deleted chats of a checkout of Flywheel's own source", "flywheel-tui", undefined],
  ])("%s", async (_case, packageName, left) => {
    const projectRoot = canonicalTestDirectory(temporary("flywheel-store-reclaim-"))
    writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: packageName }))
    prepareWorkspaceState(testDirectories(projectRoot)).generation.release()
    const rowsOf = (sessionId: string) => withEventStore(projectRoot, (store) => store.read({}).filter((fact) => fact.sessionId === sessionId).map(({ type }) => type))
    await withEventStore(projectRoot, async (store) => {
      const manager = createSessionManager({ projectRoot, executionCwd: projectRoot, store })
      for (const id of ["gone", "kept"]) await manager.createChat({ id, conversationId: `${id}-conversation`, name: id })
      await finalizeTestSessionDeletion(manager, "gone")
    })
    const before = { gone: await rowsOf("gone"), kept: await rowsOf("kept") }

    const outcome = await reclaimStoreExclusively(projectRoot)

    expect(await rowsOf("gone")).toEqual(left ?? before.gone)
    expect(await rowsOf("kept")).toEqual(before.kept)
    expect(outcome).toMatchObject({ kind: "reclaimed", rowsDeleted: left === undefined ? 0 : before.gone.length - left.length })
  })
})
