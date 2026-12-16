import { describe, expect, it } from "bun:test"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"
import { createSubagentRunsByToolUseIdCursorReader, readSubagentRunsByToolUseId } from "../../../../src/orchestration/modules/subagents/history/subagent-history"

let store: LocalSqliteEventStore
let baseDir: string
const { appendSessionFact, appendCreatedSubagent, appendSubagentCompletion } = transcriptFixture(() => store, () => baseDir)
transcriptStores((nextStore, directory) => {
  store = nextStore
  baseDir = directory
})

describe("transcript subagent cursor", () => {
  it("advances past an undecodable run, reuses the unchanged map and delivers completion once per reader", async () => {
    const sessionId = "subagent-session"
    const reader = asAsyncEventReadSurface(store)
    const cursor = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
    const empty = await cursor.replay()
    expect(empty.runsByToolUseId.size).toBe(0)
    expect(empty.position).toBe(0)
    appendSessionFact(sessionId, { type: "child_run.created", version: 1, actor: "flywheel", payload: {} })
    appendCreatedSubagent(sessionId, "tool-agent")
    const populated = await cursor.replay()

    expect([...populated.changedToolUseIds]).toEqual(["tool-agent"])
    expect(populated.runsByToolUseId.size).toBe(1)
    expect(populated.runsByToolUseId.get("tool-agent")?.description).toBe("Locate it")
    const created = store.read({ aggregateId: `session:${sessionId}`, types: ["child_run.created"] }).at(-1)
    if (!created) throw new Error("Missing child creation fact")
    expect(populated.position).toBe(created.position)
    expect(empty.position).toBe(0)
    expect(populated.runsByToolUseId).toEqual(await readSubagentRunsByToolUseId(reader, sessionId))

    const unchanged = await cursor.replay()
    expect(unchanged.runsByToolUseId).toBe(populated.runsByToolUseId)
    expect(unchanged.position).toBe(populated.position)
    expect([...unchanged.changedToolUseIds]).toEqual([])

    const late = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
    expect([...(await late.replay()).changedToolUseIds]).toEqual(["tool-agent"])
    appendSubagentCompletion(sessionId, "tool-agent")
    expect([...(await late.replay()).changedToolUseIds]).toEqual(["tool-agent"])
    const updated = await cursor.replay()
    expect([...updated.changedToolUseIds]).toEqual(["tool-agent"])
    const completed = store.read({ aggregateId: `session:${sessionId}`, types: ["subagent.completed"] }).at(-1)
    if (!completed) throw new Error("Missing subagent completion fact")
    expect(updated.position).toBe(completed.position)
    expect(updated.position).toBeGreaterThan(populated.position)
    expect(updated.runsByToolUseId).toEqual(await readSubagentRunsByToolUseId(reader, sessionId))
    expect(updated.runsByToolUseId.get("tool-agent")?.status).toBe("completed")
    expect([...(await cursor.replay()).changedToolUseIds]).toEqual([])
  })
})
