import { describe, expect, it } from "bun:test"

import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { createToolExecutionProjection } from "../../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
import type { SessionRuntimeFact } from "../../../../../src/orchestration/session/runtime-facts/session-runtime-event-types"
import { temporaryDirectories } from "../../../../helpers/directories"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const directory = temporaryDirectories()

function appendFact(store: LocalSqliteEventStore, sessionId: string, fact: SessionRuntimeFact): void {
  store.append({ aggregateId: `session:${sessionId}`, type: fact.type, version: fact.version, timestamp: Date.now(), actor: fact.actor, sessionId, payload: fact.payload })
}

function input(sessionId: string, store: LocalSqliteEventStore): void {
  appendFact(store, sessionId, {
    type: "tool.input.completed",
    version: 2,
    actor: "agent",
    payload: { toolUseId: "tool-dup", providerCallId: "tool-dup", providerToolName: "search", modelRequestId: "request-1", toolName: "search", input: { pattern: "x" }, inputBytes: 15, inputSha256: "a".repeat(64), inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
  })
}

describe("tool execution projection - repeated terminal evidence", () => {
  it("lets a real outcome replace the interrupted guess written by crash recovery", async () => {
    // Incident 2026-09-08: two runtimes shared one store. Crash recovery wrote
    // "interrupted" for a call that a live writer then finished. The real
    // outcome is the truth, so it becomes the entry's terminal evidence.
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(directory("tool-dup-"))))
    const sessionId = "tool-dup-interrupted-ok"
    input(sessionId, store)
    appendFact(store, sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "tool-dup", outcome: "interrupted", contentPreview: "Interrupted: the session restarted before this tool call completed." } })
    appendFact(store, sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "tool-dup", outcome: "ok", contentPreview: "3 matches" } })

    const state = await createToolExecutionProjection(asAsyncEventReadSurface(store), sessionId).replay()
    const results = store.read({ aggregateId: `session:${sessionId}`, types: ["tool.result.recorded"] })
    store.close()

    expect(state.tools["tool-dup"]).toMatchObject({
      status: "completed",
      resultOutcome: "ok",
      contentPreview: "3 matches",
      resultEventId: results[1]?.id,
    })
    expect({ completed: state.completedCount, failed: state.failedCount }).toEqual({ completed: 1, failed: 0 })
  })

  it("counts a failing outcome that replaces the interrupted guess exactly once", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(directory("tool-dup-"))))
    const sessionId = "tool-dup-interrupted-error"
    input(sessionId, store)
    appendFact(store, sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "tool-dup", outcome: "interrupted", contentPreview: "Interrupted: the session restarted before this tool call completed." } })
    appendFact(store, sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "tool-dup", outcome: "error", contentPreview: "search failed" } })

    const state = await createToolExecutionProjection(asAsyncEventReadSurface(store), sessionId).replay()
    store.close()

    expect(state.tools["tool-dup"]).toMatchObject({ status: "failed", resultOutcome: "error", contentPreview: "search failed" })
    expect({ completed: state.completedCount, failed: state.failedCount }).toEqual({ completed: 1, failed: 1 })
  })
})
