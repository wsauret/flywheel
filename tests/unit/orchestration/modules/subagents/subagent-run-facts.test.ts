import { expect, test } from "bun:test"
import type { Schema } from "effect"
import { join } from "node:path"
import { asAsyncEventWriter, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { buildDurableSubagentCreated, buildSubagentCompleted, buildSubagentPrompted } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { parseSubagentRunFact } from "../../../../../src/orchestration/modules/subagents/facts.js"
import { loadSubagentRunsFromEvents } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()

test("the created fact holds the answer schema of a script as a JSON object, and nothing else in its place", () => {
  const created = (answerSchema: Schema.Json) => ({
    type: "child_run.created", version: 4, actor: "flywheel",
    payload: {
      childSessionId: "child-1", childRunId: "run-1", conversationId: "child-conversation", parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "code#1",
      persona: { name: "reviewer", kind: "persona" },
      capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
      admittedModuleIds: [], skillsRevision: 1, tools: [], executionCwd: "/scratch/work", budget: { maxTurns: 4, maxTokens: 0 }, parentDepth: 0, description: "count", answerSchema,
    },
  })
  const schema = { type: "array", items: { type: "integer" } }
  expect(parseSubagentRunFact(created(schema)).payload).toMatchObject({ answerSchema: schema })
  for (const malformed of [5, "array", [schema], null]) expect(() => parseSubagentRunFact(created(malformed))).toThrow("answerSchema")
})

test("A created, prompted, and completed subagent records three facts in order", async () => {
  const root = temporaryDirectory("subagent-run-facts-")
  const sessionId = "child-1"
  const executionCwd = join(root, "alternate-worktree")
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(store) })
  await writer.transaction(() => {
    void writer.record(buildDurableSubagentCreated({
      childSessionId: sessionId,
      childRunId: "run-1",
      conversationId: "child-conversation",
      parentSessionId: "parent",
      parentConversationId: "parent-conversation",
      parentToolCallId: "tool-1",
      modelRequestId: "request-1",
      persona: { name: "reviewer", kind: "persona" },
      capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
      admittedModuleIds: [],
      skillsRevision: 1,
      model: "claude-test",
      effort: "medium",
      tools: ["read", "search", "handoff"],
      executionCwd,
      budget: { maxTurns: 4, maxTokens: 0 },
      parentDepth: 0,
      description: "review the diff",
    }))
    void writer.record(buildSubagentPrompted({ childRunId: "run-1", prompt: "Inspect the change", task: "You are a reviewer", toolNames: ["read", "search", "handoff"] }))
    void writer.record(buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "Looks good", durationMs: 120, totalTokens: 42, toolUses: 2 }))
  })
  writer.dispose()
  store.close()

  const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  const facts = reopened.read({ aggregateId: `session:${sessionId}` })
  reopened.close()

  expect(facts.map((fact) => fact.type)).toEqual(["child_run.created", "subagent.prompted", "subagent.completed"])
  const runs = loadSubagentRunsFromEvents(facts)
  expect(runs).toHaveLength(1)
  expect(runs[0]).toMatchObject({
    childRunId: "run-1",
    status: "completed",
    modelRequestId: "request-1",
    agentType: "reviewer",
    description: "review the diff",
    model: "claude-test",
    tools: ["read", "search", "handoff"],
    executionCwd,
    prompt: "Inspect the change",
    task: "You are a reviewer",
    isError: false,
    durationMs: 120,
    totalTokens: 42,
    toolUses: 2,
    resultPreview: "Looks good",
  })
})

test("a Resume without a new budget keeps the run's recorded budget", () => {
  const created = buildDurableSubagentCreated({
    childSessionId: "child-1", childRunId: "run-1", conversationId: "child-conversation",
    parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "tool-1",
    persona: { name: "reviewer", kind: "persona" },
    capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
    admittedModuleIds: [], skillsRevision: 1, model: "claude-test", tools: ["read"], executionCwd: "/scratch/repo",
    budget: { maxTurns: 4, maxTokens: 0 }, parentDepth: 0, description: "review the diff",
  })
  const envelope = (position: number, fact: Pick<StoredFact, "type" | "version" | "actor" | "payload">): StoredFact => ({
    ...fact, id: `event-${position}`, position, seq: position, aggregateId: "session:child-1", sessionId: "child-1", timestamp: position,
  })
  const runs = loadSubagentRunsFromEvents([
    envelope(1, created),
    envelope(2, buildSubagentPrompted({ childRunId: "run-1", prompt: "Inspect", task: "Review", toolNames: ["read"] })),
    envelope(3, { type: "subagent.interrupted", version: 1, actor: "flywheel", payload: { childRunId: "run-1", reason: "runtime_restarted", recoveryId: "recovery-1" } }),
    envelope(4, { type: "subagent.resumed", version: 2, actor: "flywheel", payload: { childRunId: "run-1", authorizationId: "explicit:tool-2", continuation: 1 } }),
  ])
  expect(runs[0]).toMatchObject({ childRunId: "run-1", status: "created", maxTurns: 4, continuationCount: 1 })
})
