/** write-past-chats.ts <home> <project>: writes the chats of stdin into the project's store, each at its own past time.
 *
 *  It is a process of its own because the session writers read the process
 *  clock, so this process moves its whole clock back for each chat. */
import "../shipped-modules.js"
import { join } from "node:path"
import { setSystemTime } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../src/infra/substrate/store/sqlite-event-store.js"
import { ConversationTree } from "../../src/orchestration/session/conversation/tree/conversation-tree.js"
import { ConversationTreeStorage } from "../../src/orchestration/session/conversation/tree/conversation-tree-storage.js"
import { createSessionManager } from "../../src/orchestration/session/manager.js"
import { prepareWorkspaceState } from "../../src/orchestration/workspace-state/workspace-state.js"
import type { PastChat } from "./staged-account.js"
import { projectDirectories } from "../../src/infra/projects/project-place.js"
import { openProject } from "../../src/infra/projects/project-records.js"

const [accountHome = "", projectRoot = ""] = process.argv.slice(2)
const chats: readonly PastChat[] = await Bun.stdin.json()
const present = Date.now()
const userDataRoot = join(accountHome, ".flywheel")
const directories = projectDirectories({ userDataRoot, accountHome }, openProject(userDataRoot, projectRoot))
const workspace = prepareWorkspaceState(directories)
const store = createSqliteEventStore(workspace.dbFile)
try {
  const manager = createSessionManager({ ...directories, store })
  for (const chat of chats) {
    let clock = present - chat.hoursAgo * 3_600_000
    setSystemTime(clock)
    const conversationId = crypto.randomUUID().replaceAll("-", "").slice(0, 12)
    const sessionId = await manager.createChat({ conversationId, name: chat.name, executionCwd: projectRoot, initialState: "inactive", authProfileId: chat.profile })
    const storage = await ConversationTreeStorage.tryOpen({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    if (storage === null) throw new Error(`the new chat ${chat.name} has no conversation`)
    const tree = new ConversationTree(storage)
    for (const [person, agent] of chat.turns) {
      setSystemTime(clock += 60_000)
      await tree.appendMessage({ kind: "user", content: person })
      setSystemTime(clock += 240_000)
      await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: agent }] })
    }
    await tree.dispose()
  }
} finally {
  store.close()
  workspace.generation.release()
}
