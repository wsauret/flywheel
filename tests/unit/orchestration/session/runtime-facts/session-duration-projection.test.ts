import { expect, test } from "bun:test"
import { readSessionDurationsFromReader } from "../../../../../src/orchestration/session/runtime-facts/session-duration-projection.js"
import { asAsyncEventReadSurface, MAX_STATE_PAGE_ROWS } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const directories = temporaryDirectories()

test("the durations of more sessions than one state page holds read in pages one state page holds", async () => {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(directories("session-durations-"))))
  try {
    const sessionIds = Array.from({ length: MAX_STATE_PAGE_ROWS + 44 }, (_, index) => `child-${index}`)
    const record = (sessionId: string, accumulatedActiveMs: number) =>
      store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, actor: "flywheel", type: "session.duration.recorded", version: 1, payload: { accumulatedActiveMs } })
    // The first session's earlier record is superseded by its newest one.
    record("child-0", 5)
    for (const [index, sessionId] of sessionIds.entries()) record(sessionId, 1_000 + index)
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const durations = await readSessionDurationsFromReader(counter.reader, [...sessionIds, "never-ran"])
    expect(durations.get("child-0")).toEqual({ accumulatedActiveMs: 1_000 })
    expect(durations.get(`child-${sessionIds.length - 1}`)).toEqual({ accumulatedActiveMs: 1_000 + sessionIds.length - 1 })
    expect(durations.get("never-ran")).toEqual({ accumulatedActiveMs: 0 })
    const limits = counter.take().map((request) => request.query?.limit ?? Number.POSITIVE_INFINITY)
    expect(limits).toEqual([MAX_STATE_PAGE_ROWS, sessionIds.length + 1 - MAX_STATE_PAGE_ROWS])
  } finally { store.close() }
})
