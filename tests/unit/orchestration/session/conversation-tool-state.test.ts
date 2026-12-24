import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { join } from "node:path"
import { planSessionContent } from "../../../../src/infra/substrate/session-content"
import { attachProjectionFoldCache, openProjectionFoldCache } from "../../../../src/infra/substrate/projection/projection-fold-cache"
import { sessionContentReferencesIn } from "../../../../src/infra/substrate/stored-images"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { createToolStateAccess, stageToolState } from "../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint"
import { toolResultMessages } from "../../../../src/orchestration/agent-runtime/loop/turn/agent-state"
import type { ToolOutcome } from "../../../../src/infra/substrate/runtime-facts/tool-outcome"
import type { ToolStateChanges } from "../../../../src/infra/substrate/session-content-schema"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { temporaryDirectories } from "../../../helpers/directories"
import { makeContext } from "../agent-runtime/tools/_fixtures"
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

/** One call of the `sample` tool whose result sets its state to `n`. */
function sampleExchange(n: number) {
  const { reference, nodes } = planSessionContent(JSON.stringify([["key", String(n)]]))
  store.stageSessionContentNodes(sessionId, nodes)
  const id = `call-${n}`
  return [
    { kind: "assistant" as const, content: [{ type: "tool_use" as const, id, name: "sample", input: {} }] },
    { kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: "ok" }],
      toolState: { type: "tool_state_reference" as const, owner: "sample", content: reference },
      ...(n === 0 ? { executionDirectory: "/scratch/moved" } : {}) },
  ]
}

describe("conversation tool state", () => {
  it.each([5, 120])("restores the selected state, old identities and branch after %i changes without folding them again", async (history) => {
    const writer = asAsyncEventWriter(store)
    const storage = await createStorage()
    const tree = new ConversationTree(storage)
    const path = join(temporary("restored-tool-state-"), "folds.sqlite")
    const saved = Promise.withResolvers<void>()
    const first = openProjectionFoldCache(path, "build-a", { quietMs: 0, afterFacts: 1, onPageSave: () => saved.resolve() })
    const second = openProjectionFoldCache(path, "build-b")
    try {
      const key = "subagent-completions:old"
      const seed = await tree.appendMessages(Array.from({ length: history }, (_, n) => sampleExchange(n)).flat(), [undefined, key])
      if (seed.kind !== "committed") throw seed.cause
      const sourceLeafId = await tree.getLeafId()
      if (!sourceLeafId) throw new Error("Missing reset source")
      const identity = "c".repeat(64)
      await tree.appendCompaction({ sourceLeafId, tokensBefore: 100, tokensAfter: 10, opening: [{ message: { kind: "user", content: identity } }] })
      const cold = countStateRequests(reader)
      attachProjectionFoldCache([cold.reader], first, "executor")
      await createConversationTreeProjection(cold.reader, conversationId).replay()
      await saved.promise
      await first.close()
      const hot = countStateRequests(reader)
      attachProjectionFoldCache([hot.reader], second, "state")
      const resumed = await ConversationTreeStorage.open({ sessionId, conversationId, store: hot.reader, writer })
      try {
        const opened = resumed.openedState()
        expect(opened.completedNotificationRunIds.has("old")).toBe(true)
        expect(opened.contextIdentities.at(opened.leafId).has(identity)).toBe(true)
        expect(await resumed.getEntry(key)).toEqual(await tree.getEntry(key))
        expect(await opened.toolState.snapshot(opened.leafId, "sample")).toEqual([["key", String(history - 1)]])
        expect(factsRead(hot.take())).toBe(0)
        await expect(resumed.appendEntry({ kind: "message", id: key, parentId: opened.leafId, timestamp: new Date().toISOString(), message: { kind: "user", content: "duplicate" } })).rejects.toMatchObject({ code: "duplicate_id" })
        expect((await tree.appendMessages(sampleExchange(history))).kind).toBe("committed")
        const advanced = await resumed.getState()
        expect(await advanced.toolState.snapshot(advanced.leafId, "sample")).toEqual([["key", String(history)]])
        expect(factsRead(hot.take())).toBe(2)
        await resumed.setLeafId(key)
        const rewound = await resumed.getState()
        expect(await rewound.toolState.snapshot(rewound.leafId, "sample")).toEqual([["key", "0"]])
        expect(rewound.contextIdentities.at(rewound.leafId).has(identity)).toBe(false)
      } finally { resumed.dispose() }
    } finally {
      storage.dispose()
      await first.close()
      await second.close()
    }
  })

  it("reads a tool's state from a fresh committed tree when its saved pages are damaged", async () => {
    const writer = asAsyncEventWriter(store)
    const storage = await createStorage()
    const path = join(temporary("damaged-tool-state-"), "folds.sqlite")
    const saved = Promise.withResolvers<void>()
    const first = openProjectionFoldCache(path, "build-a", { quietMs: 0, afterFacts: 1, onPageSave: () => saved.resolve() })
    const second = openProjectionFoldCache(path, "build-a")
    const facts = createSessionFactWriter({ sessionId, writer })
    try {
      const seed = await new ConversationTree(storage).appendMessages(Array.from({ length: 40 }, (_, n) => sampleExchange(n)).flat())
      if (seed.kind !== "committed") throw seed.cause
      const cold = { ...reader }
      attachProjectionFoldCache([cold], first, "executor")
      await createConversationTreeProjection(cold, conversationId).replay()
      await saved.promise
      await first.close()
      const damage = new Database(path)
      try {
        damage.run("update page_block set body = x'00' where hash not in (select hash from page_root where owner = '')")
      } finally { damage.close() }
      const hot = { ...reader }
      attachProjectionFoldCache([hot], second, "executor")
      const resumed = await ConversationTreeStorage.open({ sessionId, conversationId, store: hot, writer })
      try {
        const openToolState = createToolStateAccess(() => resumed.getState(), makeContext({ sessionEventWriter: facts }))?.("sample")
        expect((await openToolState?.())?.values()).toEqual([["key", "39"]])
      } finally { resumed.dispose() }
    } finally {
      facts.dispose()
      storage.dispose()
      await first.close()
      await second.close()
    }
  })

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
      const outliving = { ...result, isError: true, toolState: { ...toolState, outlivesError: true as const } }
      for (const ending of [{ interrupted: true }, { blocked: true }]) expect((await tree.appendMessages([{ ...outliving, ...ending }])).kind).toBe("notCommitted")
      expect((await tree.appendMessages([result], ["result"])).kind).toBe("committed")
      expect((await tree.buildContext()).messages.at(-1)).toEqual({ kind: "toolResult", toolUseId: "call", content: result.content })
      expect(await storage.getEntry("result")).toMatchObject({ message: { toolState } })
    } finally {
      storage.dispose()
    }
  })

  it.each([false, true])("states in each change every key that its batch changed, and takes a failed result's change only when it outlives the error (%p)", async (toolStateOutlivesError) => {
    const storage = await createStorage()
    const tree = new ConversationTree(storage)
    const facts = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(store) })
    const values = async () => {
      const state = await storage.getState()
      return Object.fromEntries(await state.toolState.snapshot(state.leafId, "sample"))
    }
    /** One batch of calls, each a change with its outcome. A lost result is reserved but never committed. */
    const batch = async (...calls: { change: ToolStateChanges; outcome: ToolOutcome; lost?: boolean }[]) => {
      const opened = await createToolStateAccess(() => storage.getState(), makeContext({ sessionEventWriter: facts }))?.("sample")()
      if (!opened) throw new Error("expected tool state")
      const settled = []
      for (const [index, { change, outcome }] of calls.entries()) {
        const { result, toolState } = await stageToolState({
          outcome, content: "done", reserveToolState: () => opened.reserve(change), ...(toolStateOutlivesError ? { toolStateOutlivesError } : {}),
        }, facts)
        settled.push({ toolUseId: `call-${index}`, content: [{ type: "text" as const, text: String(result.content) }], outcome: result.outcome, ...(toolState ? { toolState } : {}) })
      }
      const accepted = settled.filter((_, index) => !calls[index]?.lost)
      const outcome = await tree.appendMessages([
        { kind: "assistant", content: accepted.map(({ toolUseId }) => ({ type: "tool_use" as const, id: toolUseId, name: "sample", input: {} })) },
        ...toolResultMessages(accepted),
      ])
      if (outcome.kind !== "committed") throw outcome.cause
      return await values()
    }
    try {
      expect(await batch({ change: [["a", "1"], ["b", "1"]], outcome: "ok" })).toEqual({ a: "1", b: "1" })
      // The second call restores the committed value of \`a\`, which a difference from the committed values would omit.
      expect(await batch({ change: [["a", "2"], ["c", "1"]], outcome: "ok" }, { change: [["a", "1"], ["c"]], outcome: "ok" })).toEqual({ a: "1", b: "1" })
      expect(await batch({ change: [["a", "3"]], outcome: "ok", lost: true }, { change: [["b"]], outcome: "ok" })).toEqual({ a: "3" })
      expect(await batch({ change: [["a", "4"]], outcome: "error" }, { change: [["a", "5"]], outcome: "interrupted" })).toEqual({ a: toolStateOutlivesError ? "4" : "3" })
    } finally {
      facts.dispose()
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
