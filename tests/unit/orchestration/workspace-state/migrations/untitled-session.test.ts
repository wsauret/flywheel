import { expect, it } from "bun:test"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionManager, type SessionManager } from "../../../../../src/orchestration/session/manager.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { isUntitledSession } from "../../../../../src/protocol/runtime/untitled-session.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

/** The label and the name that v0.1.7 stored for a session without a title. */
const RELEASED = "New Chat"

it("reads a session that a release stored without a title as untitled, and keeps every title and rename", async () => {
  const directories = testDirectories(temporaryDirectory("untitled-session-"))
  const { projectRoot } = directories
  const open = async <T>(work: (manager: SessionManager) => Promise<T>): Promise<T> => {
    const { dbFile, generation } = prepareWorkspaceState(directories)
    const store = createSqliteEventStore(dbFile)
    try {
      return await work(createSessionManager({ projectRoot, executionCwd: projectRoot, store }))
    } finally {
      store.close()
      generation.release()
    }
  }
  const ids = await open(async (manager) => {
    const untitled = await manager.createChat({ name: RELEASED, initialState: "inactive" })
    const titled = await manager.createChat({ name: RELEASED })
    await manager.updateLabel(titled, { label: "Fix the build", shortLabel: "Fix build" }, "generated")
    const renamed = await manager.createChat({ name: RELEASED })
    await manager.updateLabel(renamed, { label: RELEASED, shortLabel: RELEASED }, "user")
    expect((await manager.read(untitled))?.label).toBe(RELEASED)
    return { untitled, titled, renamed }
  })

  await open(async (manager) => {
    const untitled = await manager.read(ids.untitled)
    expect(untitled).toMatchObject({ label: "New session", name: "New session", lifecycleState: "inactive" })
    expect(isUntitledSession(untitled!.label)).toBe(true)
    expect(await manager.read(ids.titled)).toMatchObject({ label: "Fix the build", shortLabel: "Fix build" })
    expect(await manager.read(ids.renamed)).toMatchObject({ label: RELEASED, userNamed: true })
  })
})
