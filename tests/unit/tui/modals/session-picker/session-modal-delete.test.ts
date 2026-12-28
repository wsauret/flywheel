import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { createRoot } from "solid-js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { createModal, LIST_PROJECT, pressCtrl, session } from "../../hooks/_session-modal-fixtures.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const makeDirectory = temporaryDirectories()

describe("useSessionModal delete", () => {
  it.each([false, true])("removes the session folder on the second ctrl+d, in front=%s, and keeps the list open", async (inFront) => {
    const baseDir = makeDirectory("flywheel-session-modal-delete-")
    const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store: eventStore })
    try {
      const sessionId = await manager.createChat({ name: "Delete Me" })
      if (!inFront) await manager.updateLifecycleState(sessionId, "inactive")
      const folder = path.join(baseDir, ".flywheel", "sessions", sessionId)
      const deleted = Promise.withResolvers<void>()
      await createRoot(async (dispose) => {
        const { hook, modals, removeTab } = createModal({
          sessions: [session({ id: sessionId, title: "Delete Me" })],
          ...(inFront ? { foregroundId: sessionId } : {}),
          async dispatch(command) {
            const plan = await manager.admitDeletion(command.sessionId ?? "")
            for (const target of plan.targets) await manager.finalizeDeletionTarget(target)
            return { ok: true }
          },
          removeTab: () => { deleted.resolve() },
        })
        hook.openSessionsModal()
        pressCtrl(modals, "d")
        expect(fs.existsSync(folder)).toBe(true)
        pressCtrl(modals, "d")
        await deleted.promise
        expect(removeTab).toHaveBeenCalledWith(LIST_PROJECT, sessionId)
        expect(modals.stack).toHaveLength(1)
        dispose()
      })
      expect(fs.existsSync(folder)).toBe(false)
      expect((await manager.listMetadata()).sessions.find((row) => row.id === sessionId)).toBeUndefined()
    } finally {
      eventStore.close()
    }
  })
})
