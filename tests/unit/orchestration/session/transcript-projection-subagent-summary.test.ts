import { afterEach, beforeEach, expect, it } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types"
import { subagentHeader, subagentLine } from "../../../../src/protocol/client/work/subagent-line.js"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const directories = temporaryDirectories()
let baseDir: string
let store: LocalSqliteEventStore
beforeEach(() => {
  baseDir = directories("subagent-summary-")
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
})
afterEach(async () => { await store.close() })

function append(sessionId: string, fact: Omit<EventStoreAppend, "aggregateId" | "sessionId" | "timestamp">) {
  return store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now() })
}

it.each([
  ["failed", "completed", "Finished all remaining work"],
  ["partial", "completed", undefined],
  ["partial", "partial", "Finished all remaining work"],
] as const)("states the selected handoff after a person resumes a %s child as %s (summary=%s)", async (earlierStatus, laterStatus, expected) => {
  const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
  const sessionId = await manager.createChat({ name: "Chat" })
  const conversationId = (await manager.listMetadata()).sessions.find((session) => session.id === sessionId)?.conversationId
  if (!conversationId) throw new Error("Missing parent conversation")
  const childId = `${sessionId}-child`
  const input = { persona: "explorer", description: "Finish the work" }
  const originalContent = JSON.stringify({ summary: "Earlier partial work. More remains." })
  append(sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
    toolUseId: "dispatch", providerCallId: "dispatch", providerToolName: "subagent", modelRequestId: "request-1", toolName: "subagent", input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
    executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
  } })
  append(sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "dispatch", outcome: earlierStatus === "failed" ? "error" : "ok" } })
  append(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId: childId, lastUpdated: new Date().toISOString() } })
  const tree = await tryOpenConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
  if (!tree) throw new Error("Missing parent conversation")
  await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "dispatch", name: "subagent", input }] })
  await tree.appendMessage({ kind: "toolResult", toolUseId: "dispatch", content: [{ type: "text", text: originalContent }] })
  tree.dispose()
  const createAttempt = (childRunId: string) => append(childId, { type: "child_run.created", version: 4, actor: "flywheel", payload: {
    childSessionId: childId, childRunId, conversationId: `${childId}-conversation`, parentSessionId: sessionId, parentConversationId: conversationId, parentToolCallId: "dispatch",
    persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: childRunId },
    admittedModuleIds: [], skillsRevision: 0, model: "test", effort: "high", tools: [], executionCwd: baseDir, budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "Finish the work",
  } })
  const completeAttempt = (childRunId: string, status: "partial" | "failed" | "completed", content: string) => append(childId, { type: "subagent.completed", version: 6, actor: "flywheel", payload: { publications: [],
    childRunId, status, isError: status === "failed", durationMs: 10, result: content, resultBytes: content.length, resultSha256: "sha", resultPreview: content,
  } })
  createAttempt("first")
  completeAttempt("first", earlierStatus, originalContent)
  const reader = asAsyncEventReadSurface(store)
  const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: { get: () => undefined }, projectRoot: baseDir })
  const live: AnyBlock = { kind: "agentGroup", containerKind: "subagent", id: "dispatch", toolUseId: "dispatch",
    label: "Explorer", description: "Finish the work", status: "partial", summary: "Earlier partial work", children: [], totalToolCount: 0, timestamp: 1 }
  try {
    await cache.projector(sessionId)(live)
    await cache.read(sessionId, conversationId, baseDir)
    createAttempt("second")
    completeAttempt("second", laterStatus, JSON.stringify({ summary: expected === undefined ? 42 : "**Finished** all remaining work. Tests pass." }))
    const resident = await cache.projector(sessionId)(live)
    const history = await cache.read(sessionId, conversationId, baseDir)
    const saved = await history?.readBlock(history.indexOf("tool:dispatch"))
    for (const block of [resident, saved]) {
      expect(block).toMatchObject({ kind: "agentGroup", status: laterStatus })
      if (block?.kind !== "agentGroup") throw new Error("Missing card")
      expect(block.summary).toBe(expected)
      const line = subagentLine(block, undefined)
      expect(subagentHeader(block, line.goal, 0)).toContainEqual({ kind: "model", text: "test high" })
      if (laterStatus === "completed") expect(line.fact).toEqual({ kind: "state", text: expected ?? "Completed" })
    }
  } finally { await cache.dispose() }
})
