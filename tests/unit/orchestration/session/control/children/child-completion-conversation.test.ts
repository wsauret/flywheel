import { afterEach, describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import { readChildCompletionConversation } from "../../../../../../src/orchestration/session/control/children/child-completion-conversation"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager"
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()
const stores: LocalSqliteEventStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

async function parentConversation() {
  const projectRoot = temporaryDirectory("child-completion-conversation-")
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  stores.push(store)
  const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
  const sessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent", initialState: "inactive" })
  const input = { reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) }
  return { store, sessionId, conversationId: "parent-conversation", input }
}

describe("child completion conversation", () => {
  test("a readable parent stops accepting publication after an undecodable fact", async () => {
    const { store, sessionId, conversationId, input } = await parentConversation()
    const tree = await readChildCompletionConversation({ input }, sessionId, conversationId)
    expect(tree).not.toBeNull()
    tree?.dispose()

    // An entry batch in a shape no registered schema or salvage rule reads.
    store.append({ aggregateId: `conversation:${conversationId}`, sessionId, timestamp: Date.now(), type: "chat.entries.appended", version: 3, actor: "flywheel", payload: { conversationId, entries: [{ unexpected: true }] } })

    await expect(readChildCompletionConversation({ input }, sessionId, conversationId)).rejects.toThrow("cannot decode")
  })
})
