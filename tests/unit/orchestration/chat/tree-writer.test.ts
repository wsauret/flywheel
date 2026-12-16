import { afterEach, describe, expect, it } from "bun:test"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore, PersistenceWriteRefused } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { temporaryDirectories } from "../../../helpers/directories"

const makeDirectory = temporaryDirectories()
let store: LocalSqliteEventStore | undefined

afterEach(() => {
  store?.close()
  store = undefined
})

function writerDeps() {
  const projectRoot = makeDirectory("flywheel-tree-writer-")
  store = createSqliteEventStore(resolveEventStoreDbFile(projectRoot))
  const reader = asAsyncEventReadSurface(store)
  return { sessionId: "s_writer", conversationId: "c_writer", projectRoot, store: reader, projectionReader: reader, writer: asAsyncEventWriter(store) }
}

describe("conversation tree writer controller", () => {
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
