import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventWriter, asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createConversationTree, readReconciledBranch } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { buildDurableSubagentCreated } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { recoverStaleSubagentRuns } from "../../../../src/orchestration/modules/subagents/history/subagent-run-recovery"
import { loadSubagentRunsFromEvents } from "../../../../src/orchestration/modules/subagents/history/subagent-run-projection"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "subagent-run-recovery-"))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe("stale subagent run recovery", () => {
  test("a durable child run becomes crash-paused without rewriting its conversation", async () => {
    const sessionId = "durable-child"
    const conversationId = "conv-durable-child"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
    const writer = asAsyncEventWriter(store)
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer })
    await tree.appendMessage({ kind: "user", content: "delegated task" })
    await tree.dispose()
    await writer.append(prepareSessionFactAppend(sessionId, buildDurableSubagentCreated({
      childSessionId: sessionId,
      childRunId: "run-durable-child",
      conversationId,
      parentSessionId: "parent",
      parentConversationId: "parent-conversation",
      parentToolCallId: "parent-tool",
      persona: { name: "explorer", kind: "persona" },
      capabilityGrant: {
        operation: "subagent",
        required: [],
        capabilities: [],
        moduleIds: [],
        requireWorkflowConfirmation: false,
        workflowsMode: "off",
        identity: "test",
      },
      admittedModuleIds: [],
      skillsRevision: 1,
      model: "test/model",
      tools: ["read"],
      executionCwd: tmpDir,
      budget: { maxTurns: 10, maxTokens: 0 },
      parentDepth: 0,
      description: "durable child",
    })))

    const projectionReader = asAsyncEventReadSurface(store)
    const before = await readReconciledBranch({ conversationId, sessionId, store: projectionReader, writer, stateDir: projectStateDir(tmpDir) })
    await recoverStaleSubagentRuns({ sessionId, reader: projectionReader, projectionReader, writer, ...projectFolders(tmpDir) })
    const after = await readReconciledBranch({ conversationId, sessionId, store: projectionReader, writer, stateDir: projectStateDir(tmpDir) })

    expect(after).toEqual(before)
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: `session:${sessionId}` })).at(-1)).toMatchObject({
      childRunId: "run-durable-child",
      status: "interrupted",
      interruptionReason: "runtime_restarted",
    })
    store.close()
  })
})
