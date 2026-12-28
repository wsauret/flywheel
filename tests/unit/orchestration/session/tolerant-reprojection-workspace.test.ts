import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTolerantReprojectionWorkspace, readSessionPayloadBytes, tolerantWorkspaceSessions } from "../../../fixtures/create-tolerant-reprojection-workspace.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { testDirectories, projectFolders } from "../../../helpers/directories.js"
import { createWorkflowDetailReader } from "../../../../src/orchestration/modules/workflows/protocol/detail.js"
import { testSessionDetailProjection } from "../../../helpers/session-detail-projection.js"

const tail = { anchor: { kind: "tail" as const }, maxBlocks: 100, maxBytes: 1024 * 1024 }

describe("tolerant reprojection workspace", () => {
  it("prepares one mixed historical workspace without a second transcript authority", async () => {
    const root = mkdtempSync(join(tmpdir(), "flywheel-tolerant-workspace-"))
    const directories = testDirectories(root)
    const fixture = createTolerantReprojectionWorkspace(directories)
    let store = createSqliteEventStore(fixture.dbFile)
    try {
      const manager = createSessionManager({ ...projectFolders(root), executionCwd: root, store })
      const listed = await manager.listMetadata()
      const ids = listed.sessions.map(({ id }) => id)
      expect(ids).toContain(tolerantWorkspaceSessions.retiredField)
      expect(ids).not.toContain(tolerantWorkspaceSessions.invalidJson)
      expect(ids).not.toContain(tolerantWorkspaceSessions.newerVersion)
      expect(ids).not.toContain(tolerantWorkspaceSessions.tombstone)

      const id = tolerantWorkspaceSessions.retiredField
      const conversationId = (await manager.read(id))?.conversationId
      if (!conversationId) throw new Error(`missing ${id} conversation`)
      const tree = await tryOpenConversationTree({ conversationId, sessionId: id, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      if (!tree) throw new Error(`missing ${id} tree`)
      const append = await tree.appendMessages([{ kind: "user", content: `new-${id}` }])
      await tree.dispose()
      expect(append.kind).toBe("committed")

      const projection = testSessionDetailProjection({ projectRoot: root, sessionStore: { get: () => undefined }, manager, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) })
      const beforeRestart = await projection.outputRange(id, tail)
      expect(beforeRestart.kind).toBe("ok")
      if (beforeRestart.kind === "ok") expect(beforeRestart.blocks.some((block) => block.kind === "userMessage" && block.content === `new-${id}`)).toBe(true)
      expect((await projection.sessionDetail(tolerantWorkspaceSessions.strictWorkflow)).view).toBeNull()
      const workflowDetail = await createWorkflowDetailReader({ reader: asAsyncEventReadSurface(store), projectRoot: root, manager })(tolerantWorkspaceSessions.strictWorkflow)
      expect(workflowDetail).toMatchObject({ readability: "unavailable" })
      expect(workflowDetail?.admittedActions).not.toContain("workflow.resume")
      const degraded = await projection.outputRange(tolerantWorkspaceSessions.malformedTree, tail)
      expect(degraded.kind).toBe("ok")
      if (degraded.kind === "ok") {
        expect(degraded.blocks.at(-1)).toMatchObject({ kind: "degraded", notice: "Part of this transcript could not be displayed." })
        expect(JSON.stringify(degraded.blocks)).not.toContain("orphan")
      }
      await projection.dispose()
      store.close()
      store = createSqliteEventStore(fixture.dbFile)
      const reopenedManager = createSessionManager({ ...projectFolders(root), executionCwd: root, store })
      const reopenedProjection = testSessionDetailProjection({ projectRoot: root, sessionStore: { get: () => undefined }, manager: reopenedManager, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) })
      expect(await reopenedProjection.outputRange(id, tail)).toEqual(beforeRestart)
      await reopenedProjection.dispose()

      const after = readSessionPayloadBytes(fixture.dbFile)
      expect(after.get(tolerantWorkspaceSessions.newerVersion)).toEqual(fixture.beforeBytes.get(tolerantWorkspaceSessions.newerVersion))
      expect(after.get(tolerantWorkspaceSessions.tombstone)).toEqual(fixture.beforeBytes.get(tolerantWorkspaceSessions.tombstone))
      // ARCH-SUBSTRATE-013: unreadable session bytes are never retired, deleted, or replaced.
      expect(after.get(tolerantWorkspaceSessions.invalidJson)).toEqual([Buffer.from("{{invalid-json").toString("hex").toUpperCase()])
      expect(after.get(tolerantWorkspaceSessions.invalidJson)).toEqual(fixture.beforeBytes.get(tolerantWorkspaceSessions.invalidJson))
      expect(after.get(id)?.[0]).toBe(fixture.beforeBytes.get(id)?.[0])
      expect(store.read({ aggregateId: `session:${id}`, types: ["output.log.indexed", "output.block.indexed", "output.chunk.recorded"] })).toHaveLength(0)
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
