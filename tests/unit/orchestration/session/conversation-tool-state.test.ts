import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { join } from "node:path"
import { planSessionContent } from "../../../../src/infra/substrate/session-content"
import { sessionContentReferencesIn } from "../../../../src/infra/substrate/stored-images"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { temporaryDirectories } from "../../../helpers/directories"
import { countStateRequests, factsRead } from "../../../helpers/state-requests"

const temporary = temporaryDirectories()
const sessionId = "session"
const conversationId = "conversation"
let store: LocalSqliteEventStore
let reader: AsyncEventStateReadSurface

beforeEach(() => {
  store = createSqliteEventStore(join(temporary("tool-state-"), "events.sqlite"))
  reader = asAsyncEventReadSurface(store)
})
afterEach(() => store.close())

function createStorage() {
  return ConversationTreeStorage.create({ sessionId, conversationId, store: reader, writer: asAsyncEventWriter(store) })
}

describe("conversation tool state", () => {
  it("proves tool state before storing a hold or committing any part of its result", async () => {
    const storage = await createStorage()
    const { reference, nodes } = planSessionContent('[["key","1"]]')
    const toolState = { type: "tool_state_reference" as const, owner: "sample", content: reference }
    const tree = new ConversationTree(storage)
    try {
      expect(() => store.putInFlight(sessionId, "finalized-tool-result", "key", { conversationId, toolUseId: "call", toolState })).toThrow()
      expect(sessionContentReferencesIn({ input: { toolState }, details: { toolState } })).toEqual([])
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", name: "sample", id: "call", input: { toolState } }] })
      const result = { kind: "toolResult" as const, toolUseId: "call", content: [{ type: "text" as const, text: "ok" }], toolState }
      expect((await tree.appendMessages([result], ["result"])).kind).toBe("notCommitted")
      expect(await storage.getEntry("result")).toBeUndefined()
      store.stageSessionContentNodes(sessionId, nodes)
      expect((await tree.appendMessages([{ ...result, isError: true }])).kind).toBe("notCommitted")
      expect((await tree.appendMessages([result], ["result"])).kind).toBe("committed")
      expect((await tree.buildContext()).messages.at(-1)).toEqual({ kind: "toolResult", toolUseId: "call", content: result.content })
      expect(await storage.getEntry("result")).toMatchObject({ message: { toolState } })
    } finally {
      storage.dispose()
    }
  })

  it("keeps a broken change out of context without losing the result or its sibling's change", async () => {
    const storage = await createStorage()
    const tree = new ConversationTree(storage)
    const result = (id: string, text: string) => {
      const { reference, nodes } = planSessionContent(text)
      store.stageSessionContentNodes(sessionId, nodes)
      return {
        kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: id }],
        toolState: { type: "tool_state_reference" as const, owner: "sample", content: reference },
      }
    }
    try {
      const bad = result("a", '[["key","1"],["bad",false]]')
      const good = result("b", '[["other","2"]]')
      const outcome = await tree.appendMessages([
        { kind: "assistant", content: ["a", "b"].map(id => ({ type: "tool_use", name: "sample", id, input: {} })) },
        bad, good,
      ])
      if (outcome.kind !== "committed") throw outcome.cause
      const state = await storage.getState()
      expect(state.degraded.length).toBe(1)
      expect(await state.toolState.snapshot(state.leafId, "sample")).toEqual([["other", "2"]])
      const { messages } = await tree.buildContext()
      expect(messages.filter(item => item.kind === "toolResult").map(item => item.toolUseId)).toEqual(["a", "b"])
      expect(JSON.stringify(messages)).not.toContain("tool_state_reference")
    } finally {
      storage.dispose()
    }
  })

  it.each([3, 60])("reads only new tool changes after a cold fold of %i writes, and restores the selected branch", async (history) => {
    const storage = await createStorage()
    const tree = new ConversationTree(storage)
    const exchange = (n: number) => {
      const { reference, nodes } = planSessionContent(JSON.stringify([["key", String(n)], ...(n === 0 ? [["", "null"]] : [[""]])]))
      store.stageSessionContentNodes(sessionId, nodes)
      return [
        { kind: "assistant" as const, content: [{ type: "tool_use" as const, name: "sample", id: `call-${n}`, input: {} }] },
        { kind: "toolResult" as const, toolUseId: `call-${n}`, content: [{ type: "text" as const, text: "ok" }], toolState: { type: "tool_state_reference" as const, owner: "sample", content: reference } },
      ]
    }
    try {
      const seed = await tree.appendMessages(Array.from({ length: history }, (_, n) => exchange(n)).flat())
      if (seed.kind !== "committed") throw seed.cause
      const first = seed.ids[1]
      if (!first) throw new Error("Missing first result")
      expect(await storage.getEntry(first)).toHaveProperty("message.toolState")
      const counter = countStateRequests(reader)
      const owner = createConversationTreeProjection(counter.reader, conversationId)
      const selected = async () => {
        const state = await owner.replay()
        return Object.fromEntries(await state.toolState.snapshot(state.leafId, "sample"))
      }
      expect(await selected()).toEqual({ key: String(history - 1) })
      counter.take()
      for (let n = history; n < history + 3; n++) {
        expect((await tree.appendMessages(exchange(n))).kind).toBe("committed")
        expect(await selected()).toEqual({ key: String(n) })
        const requests = counter.take()
        expect(requests).toHaveLength(1)
        expect(factsRead(requests)).toBe(2)
      }
      const tip = await storage.getLeafId()
      await storage.setLeafId(first)
      expect(await selected()).toEqual({ key: "0", "": "null" })
      expect(factsRead(counter.take())).toBe(2)
      expect(await selected()).toEqual({ key: "0", "": "null" })
      expect(factsRead(counter.take())).toBe(0)
      await storage.setLeafId(tip)
      expect(await selected()).toEqual({ key: String(history + 2) })
      const current = await owner.replay()
      expect(await current.toolState.snapshot(current.leafId, "other")).toEqual([])
    } finally {
      storage.dispose()
    }
  })
})
