import { afterEach, describe, expect, it } from "bun:test"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore, PersistenceWriteRefused } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { readConversationBackgroundNotifications } from "../../../../src/orchestration/session/conversation/queued-background-notifications"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const makeDirectory = temporaryDirectories()
let store: LocalSqliteEventStore | undefined

afterEach(() => {
  store?.close()
  store = undefined
})

function writerDeps() {
  const projectRoot = makeDirectory("flywheel-tree-writer-")
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  const reader = asAsyncEventReadSurface(store)
  return { sessionId: "s_writer", conversationId: "c_writer", ...projectFolders(projectRoot), store: reader, projectionReader: reader, writer: asAsyncEventWriter(store) }
}

describe("conversation tree writer controller", () => {
  it("commits a command where it was accepted, inside a live agent's open exchange, without closing it", async () => {
    const deps = writerDeps()
    const writer = createConversationTreeWriterController(deps)
    const id = "person-shell:cf7c35e1-78a4-4ff7-8ede-11995ca5cfb7"
    try {
      await writer.commitUserTurn("run")
      // Accepted while the writer is idle; the agent's turn starts and
      // commits its call before the command's commit settles.
      const anchored = writer.commitSystemMessage({ id, displayOnly: true, content: "pwd" })
      writer.beginTurn()
      await writer.recordCanonicalMessage({ kind: "assistant", content: [
        { type: "tool_use", id: "agent", name: "bash", input: { command: "true" } },
        { type: "tool_use", id: "second", name: "bash", input: { command: "pwd" } },
      ] }, "call")
      await writer.flushSavePoint()
      expect(await anchored).toBe(id)
      const late = "person-shell:5b0e8a52-3f0d-4d8e-9b8e-1c1f0d4e2a77"
      expect(await writer.commitSystemMessage({ id: late, displayOnly: true, content: "ls" })).toBe(late)
      expect(await writer.getLeafId()).toBe(late)
      await writer.recordCanonicalMessage({ kind: "toolResult", toolUseId: "agent", content: [{ type: "text", text: "ok" }] }, "result")
      await writer.flushSavePoint()
      await writer.recordCanonicalMessage({ kind: "toolResult", toolUseId: "second", content: [{ type: "text", text: "ok" }] }, "last")
      await writer.endTurn()
      const { entriesById } = await writer.getState()
      expect(entriesById["call"]?.parentId).toBe(id)
      expect(entriesById[late]).toMatchObject({ parentId: "call", displayOnly: true, message: { kind: "system", content: "ls" } })
      expect(entriesById["result"]?.parentId).toBe(late)
      expect(entriesById["last"]?.parentId).toBe("result")
      const results = Object.values(entriesById).flatMap(entry => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(results.map(result => [result.toolUseId, result.interrupted === true])).toEqual([["agent", false], ["second", false]])
      expect((await writer.buildContext({ allowAssistantTail: true })).messages.map(message => message.kind)).toEqual(["user", "assistant", "toolResult", "toolResult"])
    } finally {
      await writer.dispose()
    }
  })

  it("commits a command behind a waiting question at once, without delivering it to the agent", async () => {
    const deps = writerDeps()
    const writer = createConversationTreeWriterController(deps)
    const id = "person-shell:9f86ad0d-0358-4acc-9be2-30d7dc7d5db7"
    try {
      await writer.commitUserTurn("ask me")
      writer.beginTurn()
      await writer.recordCanonicalMessage({ kind: "assistant", content: [{ type: "tool_use", id: "ask", name: "ask_user", input: {} }] }, "question")
      await writer.flushSavePoint()
      await writer.endTurn()
      expect(await writer.commitSystemMessage({ id, displayOnly: true, content: "pwd" })).toBe(id)
      expect(await writer.getLeafId()).toBe(id)
      expect(await readConversationBackgroundNotifications(deps.store, deps.sessionId, deps.conversationId)).toEqual([])
    } finally {
      await writer.dispose()
    }
    const reopened = createConversationTreeWriterController(deps)
    try {
      expect(await reopened.awaitsAnswer()).toBe(true)
      reopened.beginTurn()
      await reopened.recordCanonicalMessage({ kind: "toolResult", toolUseId: "ask", content: [{ type: "text", text: "yes" }] }, "answer")
      await reopened.endTurn()
      const { entriesById } = await reopened.getState()
      expect(entriesById[id]).toEqual(expect.objectContaining({ parentId: "question", displayOnly: true, message: { kind: "system", content: "pwd" } }))
      expect(entriesById.answer?.parentId).toBe(id)
      expect((await reopened.buildContext({ allowAssistantTail: true })).messages.map(message => message.kind)).toEqual(["user", "assistant", "toolResult"])
    } finally {
      await reopened.dispose()
    }
  })

  it("rejects endTurn and the held notification waiter with the same write refusal", async () => {
    const deps = writerDeps()
    const writer = createConversationTreeWriterController(deps)
    const append = deps.writer.appendBatchGuarded
    try {
      await writer.getState()
      writer.beginTurn()
      const notice = await writer.holdBackgroundNotification("completed", "command:done")
      if (!notice?.key) throw new Error("Expected a held notification")
      await writer.commitBackgroundNotification(notice)
      const waiter = writer.waitForBackgroundNotification(notice.key)
      const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
      deps.writer.appendBatchGuarded = async () => { throw refusal }
      const end = writer.endTurn()
      await Promise.allSettled([end, waiter])
      await expect(end).rejects.toBe(refusal)
      await expect(waiter).rejects.toBe(refusal)
    } finally {
      deps.writer.appendBatchGuarded = append
      await writer.dispose()
    }
  })

  it("shares one tree between concurrent first uses, so dispose leaves it evictable", async () => {
    const deps = writerDeps()
    const reader = deps.store
    const controller = () => createConversationTreeWriterController(deps)
    const seed = controller()
    await seed.getState()
    await seed.dispose()

    const writer = controller()
    await Promise.all([writer.awaitsAnswer(), writer.getState()])
    await writer.dispose()

    const tree = createConversationTreeProjection(reader, "c_writer")
    // Nine other trees pass the conversation-tree family's bound of eight.
    for (let index = 0; index < 9; index += 1) createConversationTreeProjection(reader, `c_other${index}`)
    expect(createConversationTreeProjection(reader, "c_writer")).not.toBe(tree)
  })
})
