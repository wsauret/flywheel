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
    expect(empty.runs.callCount()).toBe(0)
    expect(empty.position).toBe(0)
    appendSessionFact(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId: "damaged-child", lastUpdated: "2026-01-01T00:00:00.000Z" } })
    appendSessionFact("damaged-child", { type: "child_run.created", version: 4, actor: "flywheel", payload: {} })
    appendCreatedSubagent(sessionId, "tool-agent")
    const populated = await cursor.replay()

    expect([...populated.changedToolUseIds]).toEqual(["tool-agent"])
    expect(populated.runs.callCount()).toBe(1)
    expect(populated.runs.call("tool-agent")?.description).toBe("Locate it")
    const created = store.read({ aggregateId: "session:child-tool-agent", types: ["child_run.created"] }).at(-1)
    if (!created) throw new Error("Missing child creation fact")
    expect(populated.position).toBe(created.position)
    expect(empty.position).toBe(0)
    expect(populated.runs.call("tool-agent")).toEqual((await readSubagentRunsByToolUseId(reader, sessionId)).get("tool-agent"))

    const unchanged = await cursor.replay()
    expect(unchanged.runs.call("tool-agent")).toBe(populated.runs.call("tool-agent"))
    expect(unchanged.position).toBe(populated.position)
    expect([...unchanged.changedToolUseIds]).toEqual([])

    const late = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
    expect([...(await late.replay()).changedToolUseIds]).toEqual([])
    appendSubagentCompletion("tool-agent")
    expect([...(await late.replay()).changedToolUseIds]).toEqual(["tool-agent"])
    const updated = await cursor.replay()
    expect([...updated.changedToolUseIds]).toEqual(["tool-agent"])
    const completed = store.read({ aggregateId: "session:child-tool-agent", types: ["subagent.completed"] }).at(-1)
    if (!completed) throw new Error("Missing subagent completion fact")
    expect(updated.position).toBe(completed.position)
    expect(updated.position).toBeGreaterThan(populated.position)
    expect(updated.runs.call("tool-agent")?.status).toBe("completed")
    expect([...(await cursor.replay()).changedToolUseIds]).toEqual([])
    expect(updated.runs.call("tool-agent")).toEqual((await readSubagentRunsByToolUseId(reader, sessionId)).get("tool-agent"))
  })

  it("gives each reader of a parent's shared runs every change it has not seen", async () => {
    const sessionId = "shared-subagent-session"
    const reader = asAsyncEventReadSurface(store)
    const early = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
    appendCreatedSubagent(sessionId, "tool-agent")
    expect([...(await early.replay()).changedToolUseIds]).toEqual(["tool-agent"])
    // A reader that joins after the fold starts at the current runs: it asks
    // for the calls it shows, and collects only the changes after it began.
    const late = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
    const joined = await late.replay()
    expect([...joined.changedToolUseIds]).toEqual([])
    expect(joined.runs.call("tool-agent")?.status).toBe("created")
    appendSubagentCompletion("tool-agent")
    expect([...(await late.replay()).changedToolUseIds]).toEqual(["tool-agent"])
    // The other reader's catch-up folded the completion, and this reader still sees it.
    const caughtUp = await early.replay()
    expect([...caughtUp.changedToolUseIds]).toEqual(["tool-agent"])
    expect(caughtUp.runs.call("tool-agent")?.status).toBe("completed")
    expect([...(await early.replay()).changedToolUseIds]).toEqual([])
  })

  it("omits an undecodable subagent decoration and advances its cursor", async () => {
    const sessionId = "undecodable-subagent-session"
    appendSessionFact(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId: "damaged-child", lastUpdated: "2026-01-01T00:00:00.000Z" } })
    appendSessionFact("damaged-child", { type: "child_run.created", version: 4, actor: "flywheel", payload: {} })
    appendCreatedSubagent(sessionId, "tool-agent")
    const reader = asAsyncEventReadSurface(store)
    const cursor = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)

    const first = await cursor.replay()
    const second = await cursor.replay()

    expect(first.runs.call("tool-agent")?.description).toBe("Locate it")
    expect([...second.runs.calls()].map((toolUseId) => [toolUseId, second.runs.call(toolUseId)])).toEqual([...await readSubagentRunsByToolUseId(reader, sessionId)])
    expect([...second.changedToolUseIds]).toEqual([])
  })
})
