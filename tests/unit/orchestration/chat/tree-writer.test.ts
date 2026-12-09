import { afterEach, describe, expect, it } from "bun:test"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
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

describe("conversation tree writer controller", () => {
  it("shares one tree between concurrent first uses, so dispose leaves it evictable", async () => {
    const projectRoot = makeDirectory("flywheel-tree-writer-")
    const opened = createSqliteEventStore(resolveEventStoreDbFile(projectRoot))
    store = opened
    const reader = asAsyncEventReadSurface(opened)
    const controller = () => createConversationTreeWriterController({ sessionId: "s_writer", conversationId: "c_writer", projectRoot, store: reader, projectionReader: reader, writer: asAsyncEventWriter(opened) })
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
