import { describe, expect, it, setSystemTime } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { parseProjectionFact } from "../../../../src/infra/substrate/projection/event-projection.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types.js"
import { projectFrontendOutputBlocks } from "../../../../src/orchestration/app-service/projections/output/frontend-output-blocks.js"
import { hydrateDerivedOutputBlockBody } from "../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import type { HydratedOutputBlockBody } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { createOutputSession } from "../../../../src/orchestration/session-store/output-session.js"
import { createSessionMetadataProjection, sessionMetadataStateOf } from "../../../../src/orchestration/session/metadata/session-metadata-projection.js"
import { parseSessionMetadataFact } from "../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection.js"
import { parseConversationTreeFact, salvageConversationTreeFact } from "../../../../src/orchestration/session/conversation/conversation-facts.js"
import { readToolResultDisplayMeta } from "../../../../src/orchestration/session/conversation/transcript/tool-result-meta.js"
import { parseSessionRuntimeFact } from "../../../../src/orchestration/session/runtime-facts/session-runtime-event-types.js"
import { loadSubagentRunsFromEvents } from "../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import { readSubagentRunsByToolUseId } from "../../../../src/orchestration/modules/subagents/history/subagent-history.js"
import { enforceTurnBudget } from "../../../../src/orchestration/agent-runtime/tools/results/truncation.js"
import { turnBudgetChars } from "../../../../src/orchestration/agent-runtime/compaction/compaction-policy.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createConversationTree, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { corpusProjectDir, strictProjectionAgreementFixtures, tolerantReprojectionFixtures } from "../../../fixtures/tolerant-reprojection-fixtures.js"
import { assertOutputBlocksEquivalent } from "../session-store/_output-session-fixtures.js"
import { buildMutationDiffEvidence } from "../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"
import { tailRequest } from "./_output-projection-fixtures.js"
import { testSessionDetailProjection } from "../../../helpers/session-detail-projection.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

// Edit diffs reach the live stream in the tool result `details` and the durable
// side in the matching `tool.result.recorded` fact. Kept under the 20-hunk-line
// preview budget so the wire ships it whole on both sides.
const editDiff = [
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,1 +1,1 @@",
  "-export const value = 1",
  "+export const value = 2",
].join("\n")
const fileMutation = {
  version: 1 as const,
  files: [{ path: "src/example.ts", change: "modified" as const, unifiedDiff: editDiff }],
  omissions: [],
}

const DECORATION_SESSION_ID = "strict-decoration"
const DECORATION_WORKER_TIME = "2026-01-01T00:00:00.000Z"

function appendStrictDecorationFixtures(store: ReturnType<typeof createSqliteEventStore>, executionCwd: string): void {
  const base = { aggregateId: `session:${DECORATION_SESSION_ID}`, sessionId: DECORATION_SESSION_ID, actor: "flywheel" as const }
  const events = [
    { ...base, timestamp: 1, type: "session.created", version: 6, payload: { kind: "chat", command: "chat", conversationId: "workflow-conversation", label: "Request", name: "Request", lastUpdated: DECORATION_WORKER_TIME, executionCwd, lifecycleState: "inactive" } },
    { ...base, timestamp: 2, type: "tool.result.recorded", version: 3, payload: { toolUseId: "tool", outcome: "ok", details: { resultAction: "created" } } },
    { ...base, timestamp: 3, type: "tool.execution_output.recorded", version: 3, payload: { toolUseId: "tool", output: "output" } },
    { ...base, timestamp: 3, type: "tool.result.recorded", version: 3, payload: { toolUseId: "current", outcome: "ok" } },
    { ...base, timestamp: 3, type: "tool.execution_output.recorded", version: 3, payload: { toolUseId: "current", output: "current output" } },
    { ...base, timestamp: 12, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-completed", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-completed", sessionId: "durable-completed", timestamp: 13, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-completed", childRunId: "durable-completed", conversationId: "conversation-completed",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-completed",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-completed",
      },
      admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    { ...base, aggregateId: "session:durable-completed", sessionId: "durable-completed", timestamp: 13, type: "subagent.prompted", version: 3, payload: { childRunId: "durable-completed", prompt: "find", task: "inspect", toolNames: [] } },
    { ...base, aggregateId: "session:durable-completed", sessionId: "durable-completed", timestamp: 13, type: "subagent.interrupted", version: 1, payload: { childRunId: "durable-completed", reason: "runtime_restarted", recoveryId: "recovery" } },
    { ...base, aggregateId: "session:durable-completed", sessionId: "durable-completed", timestamp: 14, type: "subagent.resumed", version: 2, payload: { childRunId: "durable-completed", authorizationId: "resume-completed", continuation: 1 } },
    { ...base, aggregateId: "session:durable-completed", sessionId: "durable-completed", timestamp: 15, type: "subagent.completed", version: 6, payload: { publications: [],
      childRunId: "durable-completed", status: "completed", isError: false, durationMs: 1,
      result: "done", resultBytes: 4, resultSha256: "sha-completed", resultPreview: "done",
    } },
    { ...base, timestamp: 16, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-partial", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-partial", sessionId: "durable-partial", timestamp: 17, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-partial", childRunId: "durable-partial", conversationId: "conversation-partial",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-partial",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-partial",
      },
      admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    { ...base, aggregateId: "session:durable-partial", sessionId: "durable-partial", timestamp: 18, type: "subagent.completed", version: 6, payload: { publications: [],
      childRunId: "durable-partial", status: "partial", isError: false, durationMs: 1,
      result: "done", resultBytes: 4, resultSha256: "sha-partial", resultPreview: "done",
    } },
    { ...base, timestamp: 18, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-stopped", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-stopped", sessionId: "durable-stopped", timestamp: 18, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-stopped", childRunId: "durable-stopped", conversationId: "conversation-stopped",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-stopped",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-stopped",
      },
      admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    // A person ended this run with Stop.
    { ...base, aggregateId: "session:durable-stopped", sessionId: "durable-stopped", timestamp: 18, type: "subagent.completed", version: 6, payload: { publications: [],
      childRunId: "durable-stopped", status: "stopped", isError: true, durationMs: 1,
      result: "stopped", resultBytes: 7, resultSha256: "sha-stopped", resultPreview: "stopped",
    } },
    { ...base, timestamp: 18, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-published", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-published", sessionId: "durable-published", timestamp: 18, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-published", childRunId: "durable-published", conversationId: "conversation-published",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-published",
      persona: { name: "ship", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-published",
      },
      admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "publish",
    } },
    { ...base, aggregateId: "session:durable-published", sessionId: "durable-published", timestamp: 18, type: "subagent.completed", version: 6, payload: {
      childRunId: "durable-published", status: "completed", isError: false, durationMs: 1,
      result: "done", resultBytes: 4, resultSha256: "sha-published", resultPreview: "done",
      publications: [{ repository: ".", verified: true, commit: "a".repeat(40), tip: "b".repeat(40) }],
    } },
    { ...base, timestamp: 19, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-paused", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-paused", sessionId: "durable-paused", timestamp: 20, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-paused", childRunId: "durable-paused", conversationId: "conversation-paused",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-paused",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-paused",
      },
      admittedModuleIds: [], skillsRevision: 0, tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    // A pause holds a `created` durable run at its save point and names who paused it.
    { ...base, aggregateId: "session:durable-paused", sessionId: "durable-paused", timestamp: 21, type: "subagent.paused", version: 1, payload: { childRunId: "durable-paused", pausedBy: "person" } },
    // Version 4 of creation records a run with no turn budget, and version 2
    // of a Resume records the budget that the Resume gave it (PI-AGENT-139).
    { ...base, timestamp: 21, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-uncapped", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-uncapped", sessionId: "durable-uncapped", timestamp: 21, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-uncapped", childRunId: "durable-uncapped", conversationId: "conversation-uncapped",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-uncapped",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-uncapped",
      },
      admittedModuleIds: [], skillsRevision: 0, tools: [], executionCwd,
      budget: { maxTurns: "none", maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    { ...base, aggregateId: "session:durable-uncapped", sessionId: "durable-uncapped", timestamp: 21, type: "subagent.paused", version: 1, payload: { childRunId: "durable-uncapped", pausedBy: "person" } },
    { ...base, aggregateId: "session:durable-uncapped", sessionId: "durable-uncapped", timestamp: 21, type: "subagent.resumed", version: 2, payload: { childRunId: "durable-uncapped", authorizationId: "resume-uncapped", continuation: 1, maxTurns: 7 } },
    // A Cancel after a failed attempt makes the run final and keeps that attempt's result.
    { ...base, timestamp: 21, type: "session.child.linked", version: 1, payload: { childSessionId: "durable-canceled", lastUpdated: DECORATION_WORKER_TIME } },
    { ...base, aggregateId: "session:durable-canceled", sessionId: "durable-canceled", timestamp: 21, type: "child_run.created", version: 4, payload: {
      childSessionId: "durable-canceled", childRunId: "durable-canceled", conversationId: "conversation-canceled",
      parentSessionId: DECORATION_SESSION_ID, parentConversationId: "workflow-conversation", parentToolCallId: "dispatch-canceled",
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: {
        operation: "subagent", required: [], capabilities: [], moduleIds: [],
        requireWorkflowConfirmation: false, workflowsMode: "off", identity: "durable-canceled",
      },
      admittedModuleIds: [], skillsRevision: 0, tools: [], executionCwd,
      budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "find",
    } },
    { ...base, aggregateId: "session:durable-canceled", sessionId: "durable-canceled", timestamp: 21, type: "subagent.completed", version: 6, payload: { publications: [], childRunId: "durable-canceled", status: "failed", isError: true, durationMs: 1, result: "failed", resultBytes: 6, resultSha256: "sha", resultPreview: "failed" } },
    { ...base, aggregateId: "session:durable-canceled", sessionId: "durable-canceled", timestamp: 21, type: "subagent.canceled", version: 1, payload: { childRunId: "durable-canceled", by: "agent" } },
  ] satisfies EventStoreAppend[]
  store.appendBatch(events)
}

describe("live/derived output equivalence", () => {
  for (const family of ["session_metadata", "chat_tree"] as const) {
    const fixture = strictProjectionAgreementFixtures[family]
    it(`replays the strict payload for ${fixture.fixtureId}`, async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), `flywheel-strict-agreement-${family}-`))
      const store = createSqliteEventStore(join(tmpDir, "flywheel.sqlite"))
      try {
        const aggregateId = family === "chat_tree" ? "conversation:strict-conversation" : "session:strict-session"
        store.append({ aggregateId, sessionId: "strict-session", timestamp: 1, ...fixture.fact, payload: JSON.parse(fixture.fact.payloadBytes), payloadJson: fixture.fact.payloadBytes })
        const [stored] = store.read({ aggregateId })
        if (!stored) throw new Error(`missing stored fact for ${fixture.fixtureId}`)
        const reader = asAsyncEventReadSurface(store)
        const envelope = { type: stored.type, version: stored.version, actor: stored.actor, payload: stored.payload }
        if (family === "chat_tree") {
          const strict = parseConversationTreeFact(envelope)
          if (strict.type !== "chat.tree.created") throw new Error(`expected chat.tree.created, got ${strict.type}`)
          expect(salvageConversationTreeFact(envelope)).toEqual({ kind: "recovered", fact: strict })
          const state = await createConversationTreeProjection(reader, "strict-conversation").replay()
          expect({ conversationId: state.conversationId, createdAt: state.createdAt }).toEqual(strict.payload)
        } else {
          const strict = parseSessionMetadataFact(envelope)
          if (strict.type !== "session.created") throw new Error(`expected session.created, got ${strict.type}`)
          const state = await createSessionMetadataProjection(reader).replay()
          const session = sessionMetadataStateOf(state, stored.sessionId).sessions[stored.sessionId]
          expect(session).toEqual(strict.payload)
        }
      } finally {
        store.close()
        rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  }

  it("keeps strict and historical decoration readers aligned for every registered descriptor", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "flywheel-decoration-agreement-"))
    const store = createSqliteEventStore(join(tmpDir, "flywheel.sqlite"))
    try {
      appendStrictDecorationFixtures(store, realpathSync(tmpDir))

      const events = store.read().filter((event) => event.type !== "session.created" && event.type !== "session.child.linked")
      const descriptors = [...new Set(events.map(({ type, version }) => `${type}@${version}`))].sort()
      expect(descriptors).toEqual(tolerantReprojectionFixtures.decorations.descriptors.map(({ type, version }) => `${type}@${version}`).sort())

      const toolEvents = events.filter((event) => event.type.startsWith("tool."))
      for (const event of toolEvents) expect(() => parseProjectionFact(event, parseSessionRuntimeFact)).not.toThrow()
      expect(await readToolResultDisplayMeta(asAsyncEventReadSurface(store), DECORATION_SESSION_ID)).toEqual(new Map([
        ["tool", { resultAction: "created", executionOutput: "output" }],
        ["current", { executionOutput: "current output" }],
      ]))

      const subagentEvents = events.filter((event) => event.type.startsWith("subagent.") || event.type === "child_run.created")
      const strictRuns = loadSubagentRunsFromEvents(subagentEvents)
      const strictRunsByToolUseId = new Map(strictRuns.flatMap((run) => run.toolUseId ? [[run.toolUseId, run] as const] : []))
      expect(strictRunsByToolUseId.get("dispatch-published")?.publications?.[0]?.verified).toBe(true)
      expect(await readSubagentRunsByToolUseId(asAsyncEventReadSurface(store), DECORATION_SESSION_ID)).toEqual(strictRunsByToolUseId)
    } finally {
      store.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("drives RuntimeEvents through OutputSession and equivalent messages through the durable chat tree", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "flywheel-output-equivalence-"))
    const store = createSqliteEventStore(join(tmpDir, "flywheel.sqlite"))
    const sessionId = "pipeline-session"
    const conversationId = "pipeline-conversation"
    const live = createOutputSession({ updateEntry: () => {}, sessionId, executionCwd: realpathSync(tmpDir) })
    let projection: ReturnType<typeof testSessionDetailProjection> | undefined
    try {
      setSystemTime(1_000)
      const backgroundSettled = { toolUseId: "background-1", processId: "proc-1", description: "sleep 45", startedAtMs: 1_000, state: "settled" as const, status: "stopped" as const, settledAtMs: 46_600 }
      const failedDetails = { background: false, durationMs: 700 }
      const searchDetails = { background: false, exitCode: 1, durationMs: 5, noMatch: true }
      const mutationEvidence = await buildMutationDiffEvidence(fileMutation, "example", async nodes => { store.stageSessionContentNodes(sessionId, nodes) })
      const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const userEntryId = await tree.allocateId()
      const assistantEntryId = await tree.allocateId()
      const checkpoint = { type: "tool_use" as const, id: "save", name: "checkpoint_replace", input: { section: "nextStep", value: "Check the saved row" } }
      live.pushUserMessage("sanitized request", 1_000, { entryId: userEntryId })
      live.dispatchRuntimeEvent({
        type: "model.assistant_message.recorded",
        data: { entry_id: assistantEntryId, message: { content: [
          { type: "text", text: "first " },
          { type: "text", text: "answer" },
          { type: "tool_use", id: "write-1", name: "write", input: { path: "src/example.ts", content: "export const value = 1\n" } },
          { type: "tool_use", id: "edit-1", name: "edit", input: { input: "@@ src/example.ts\n= 1aa..1aa\n~export const value = 2" } },
          { type: "tool_use", id: "replace-1", name: "replace", input: { files: ["src/legacy.ts"], old: "before", new: "after" } },
          { type: "tool_use", id: "bash-1", name: "bash", input: { command: "false" } },
          { type: "tool_use", id: "code-1", name: "code", input: { source: "return 'exact  \\n'\n" } },
          { type: "tool_use", id: "memory-1", name: "memory", input: { action: "add", content: "Prefers Bun." } },
          { type: "tool_use", id: "process-1", name: "process", input: { action: "list" } },
          checkpoint,
          { type: "tool_use", id: "search-1", name: "bash", input: { command: "rg nothing" } },
          { type: "tool_use", id: "background-1", name: "bash", input: { command: "sleep 45", run_in_background: true } },
        ] } },
      })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "write-1", content: [{ type: "text", text: "written" }], details: { mutationEvidence } } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "edit-1", content: [{ type: "text", text: "edited" }], details: { mutationEvidence } } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "replace-1", content: [{ type: "text", text: "historical replacement" }], details: { mutationEvidence } } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "bash-1", is_error: true, content: [{ type: "text", text: "sanitized failure" }], details: failedDetails } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "code-1", content: [{ type: "text", text: "exact  \n" }] } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "memory-1", is_error: true, content: [{ type: "text", text: "Memory write failed" }] } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "process-1", content: [{ type: "text", text: "No processes." }] } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "save", content: [{ type: "text", text: "Saved" }] } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "search-1", content: [{ type: "text", text: "(no output)" }], details: searchDetails } })
      live.dispatchRuntimeEvent({ type: "tool.result.recorded", data: { tool_use_id: "background-1", content: [{ type: "text", text: "started" }] } })
      live.dispatchRuntimeEvent({ type: "tool.background_command.recorded", data: backgroundSettled })
      live.pushSystemMessage("Sanitized stream interrupted", 1_000)
      live.endTurn("completed")
      live.flush()

      const appended = await tree.appendMessages([
        { kind: "user", content: "sanitized request" },
        { kind: "assistant", content: [
          { type: "text", text: "first " },
          { type: "text", text: "answer" },
          { type: "tool_use", id: "write-1", name: "write", input: { path: "src/example.ts", content: "export const value = 1\n" } },
          { type: "tool_use", id: "edit-1", name: "edit", input: { input: "@@ src/example.ts\n= 1aa..1aa\n~export const value = 2" } },
          { type: "tool_use", id: "replace-1", name: "replace", input: { files: ["src/legacy.ts"], old: "before", new: "after" } },
          { type: "tool_use", id: "bash-1", name: "bash", input: { command: "false" } },
          { type: "tool_use", id: "code-1", name: "code", input: { source: "return 'exact  \\n'\n" } },
          { type: "tool_use", id: "memory-1", name: "memory", input: { action: "add", content: "Prefers Bun." } },
          { type: "tool_use", id: "process-1", name: "process", input: { action: "list" } },
          checkpoint,
          { type: "tool_use", id: "search-1", name: "bash", input: { command: "rg nothing" } },
          { type: "tool_use", id: "background-1", name: "bash", input: { command: "sleep 45", run_in_background: true } },
        ] },
        { kind: "toolResult", toolUseId: "write-1", content: [{ type: "text", text: "written" }] },
        { kind: "toolResult", toolUseId: "edit-1", content: [{ type: "text", text: "edited" }] },
        { kind: "toolResult", toolUseId: "replace-1", content: [{ type: "text", text: "historical replacement" }] },
        { kind: "toolResult", toolUseId: "bash-1", content: [{ type: "text", text: "sanitized failure" }], isError: true },
        { kind: "toolResult", toolUseId: "code-1", content: [{ type: "text", text: "exact  \n" }] },
        { kind: "toolResult", toolUseId: "memory-1", content: [{ type: "text", text: "Memory write failed" }], isError: true },
        { kind: "toolResult", toolUseId: "process-1", content: [{ type: "text", text: "No processes." }] },
        { kind: "toolResult", toolUseId: "save", content: [{ type: "text", text: "Saved" }] },
        { kind: "toolResult", toolUseId: "search-1", content: [{ type: "text", text: "(no output)" }] },
        { kind: "toolResult", toolUseId: "background-1", content: [{ type: "text", text: "started" }] },
        { kind: "system", content: "Sanitized stream interrupted" },
      ], [userEntryId, assistantEntryId])
      if (appended.kind !== "committed") throw new Error("expected durable pipeline messages")
      await tree.dispose()
      for (const [toolUseId, details] of [["edit-1", { mutationEvidence }], ["replace-1", { mutationEvidence }], ["write-1", { mutationEvidence }], ["bash-1", failedDetails], ["search-1", searchDetails]] as const) {
        store.append({
          aggregateId: `session:${sessionId}`,
          type: "tool.result.recorded",
          version: 3,
          timestamp: 1_000,
          actor: "flywheel",
          sessionId,
          payload: { toolUseId, outcome: toolUseId === "bash-1" ? "error" : "ok", details },
        })
      }

      projection = testSessionDetailProjection({
        projectRoot: tmpDir,
        sessionStore: { get: () => undefined },
        manager: { read: async () => ({ label: "Pipeline", lastUpdated: "2026-01-01T00:00:00.000Z", lifecycleState: "inactive" as const, name: "Pipeline", kind: "chat" as const, command: "chat" as const, conversationId, executionCwd: realpathSync(tmpDir) }) },
        reader: asAsyncEventReadSurface(store),
        projectionReader: asAsyncEventReadSurface(store),
      })
      // The command settles after the transcript was projected once, so its
      // end must reach the projected row, not only a fresh projection.
      const running = await projection.outputRange(sessionId, tailRequest)
      if (running.kind !== "ok") throw new Error("expected durable pipeline range")
      expect(running.blocks.at(-2)).not.toHaveProperty("endedAt")
      store.append({
        aggregateId: `session:${sessionId}`,
        type: "tool.background_command.recorded",
        version: 1,
        timestamp: 46_600,
        actor: "flywheel",
        sessionId,
        payload: backgroundSettled,
      })
      const durable = await projection.outputRange(sessionId, tailRequest)
      if (durable.kind !== "ok") throw new Error("expected durable pipeline range")

      expect(live.getBlocks().filter(block => block.kind === "userMessage" || block.kind === "text").map(block => block.id))
        .toEqual(durable.blocks.filter(block => block.kind === "userMessage" || block.kind === "text").map(block => block.id))
      const liveHistory = indexOutputBlocks(live.getBlocks())
      const hydrated = (blocks: typeof durable.blocks, readBody: (blockId: string) => Promise<HydratedOutputBlockBody>) => Promise.all(blocks.map(async (block) => {
        if (block.kind !== "tool" || (block.invocationBodyOmittedBytes === undefined && block.contentOmittedLines === undefined)) return comparableBlock(block)
        const { blockId: _blockId, ...body } = await readBody(`tool:${block.id}`)
        const { invocationBodyOmittedBytes: _sourceOmitted, contentOmittedLines: _contentOmitted, ...shell } = block
        return comparableBlock({ ...shell, ...body, id: block.id, kind: "tool" })
      }))
      const liveWire = await hydrated(projectFrontendOutputBlocks(live.getBlocks()), (blockId) => hydrateDerivedOutputBlockBody(liveHistory, { blockId }))
      const detail = projection
      const durableWire = await hydrated(durable.blocks, (blockId) => detail.outputBlockBody(sessionId, { blockId }))
      assertOutputBlocksEquivalent("runtime-events-vs-chat-tree", liveWire, durableWire)
      expect(liveWire.map((block) => block.identity)).toEqual(["userMessage", "text", "tool:write", "tool:edit", "tool:replace", "tool:bash", "tool:code", "tool:memory", "tool:checkpoint_replace", "tool:bash", "tool:bash", "system"])
      const saved = liveWire.find((block) => block.identity === "tool:checkpoint_replace")
      expect(saved).toMatchObject({ invocationBody: { content: checkpoint.input.value, presentation: "disclosure" } })
      expect(saved).not.toHaveProperty("content")
      expect(liveWire.at(-3)).toMatchObject({ identity: "tool:bash", status: "completed", exitCode: 1, noMatch: true })
      // The background command that a person stopped states its end and who ended it on both routes.
      expect(liveWire.at(-2)).toMatchObject({ identity: "tool:bash", status: "completed", endedAt: 46_600, endedAs: "stopped" })
      // Parallel commands each end after their own measured run, not at the shared time of their results.
      expect(durableWire.flatMap((block) => block.identity === "tool:bash" && "endedAt" in block ? [block.endedAt] : [])).toEqual([1_700, 1_005, 46_600])
      expect(liveWire.find((block) => block.identity === "tool:write")).toMatchObject({ status: "completed", mutationEvidence })
      expect(liveWire.find((block) => block.identity === "tool:write")).not.toHaveProperty("proposedDiff")
      expect(durableWire.find((block) => block.identity === "tool:write")).not.toHaveProperty("proposedDiff")
      expect(liveWire.find((block) => block.identity === "tool:edit")).toMatchObject({ status: "completed", mutationEvidence })
      expect(liveWire.find((block) => block.identity === "tool:replace")).toMatchObject({ status: "completed", mutationEvidence })
      expect(liveWire.find((block) => block.identity === "tool:bash")).toMatchObject({ status: "error", errorMessage: "Sanitized failure" })
      const script = liveWire.find((block) => block.identity === "tool:code")
      expect(script).toMatchObject({ status: "completed" })
      expect(script).not.toHaveProperty("content")
      expect(liveWire.find((block) => block.identity === "tool:memory")).toMatchObject({
        status: "error",
        errorMessage: "Memory write failed",
      })
    } finally {
      setSystemTime()
      await projection?.dispose()
      live.dispose()
      store.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("keeps full display bytes across aggregate-budgeted conversation replay and store reopen", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "flywheel-output-budget-reopen-"))
    const dbPath = join(tmpDir, "flywheel.sqlite")
    const sessionId = "budget-reopen-session"
    const conversationId = "budget-reopen-conversation"
    const canonicalContent = `canonical-display\n${"result line\n".repeat(2_000)}tail`
    const fullParts = [{ type: "text" as const, text: canonicalContent }]
    const replacements = await enforceTurnBudget([
      { toolUseId: "search-1", toolName: "search", exempt: false, content: fullParts },
    ], { budgetChars: turnBudgetChars(4_000), executionCwd: tmpDir, stateDir: projectStateDir(tmpDir), artifactScopeId: sessionId })
    const budgetedParts = replacements[0]?.content
    if (!budgetedParts) throw new Error("expected aggregate budget replacement")
    const manager = { read: async () => ({ label: "Budget", lastUpdated: "2026-01-01T00:00:00.000Z", lifecycleState: "inactive" as const, name: "Budget", kind: "chat" as const, command: "chat" as const, conversationId, executionCwd: tmpDir }) }
    let store = createSqliteEventStore(dbPath)
    try {
      const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(store) })
      await writer.record({
        type: "tool.result.recorded",
        version: 3,
        actor: "flywheel",
        payload: {
          toolUseId: "search-1",
          outcome: "ok",
          details: { displayContent: canonicalContent },
        },
      })
      await writer.dispose()
      const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const appended = await tree.appendMessages([
        { kind: "assistant", content: [{ type: "tool_use", id: "search-1", name: "search", input: { pattern: "result" } }] },
        { kind: "toolResult", toolUseId: "search-1", content: budgetedParts },
      ])
      if (appended.kind !== "committed") throw new Error("expected budgeted conversation result")
      await tree.dispose()

      const readBody = async () => {
        const projection = testSessionDetailProjection({ projectRoot: tmpDir, sessionStore: { get: () => undefined }, manager, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) })
        try {
          const range = await projection.outputRange(sessionId, tailRequest)
          if (range.kind !== "ok") throw new Error("expected durable budget range")
          expect(range.blocks.filter((block) => block.kind === "tool")).toHaveLength(1)
          const tool = range.blocks.find((block) => block.kind === "tool")
          if (!tool || tool.kind !== "tool") throw new Error("expected durable search block")
          expect(tool.contentOmittedLines).toBeGreaterThan(0)
          const body = await projection.outputBlockBody(sessionId, { blockId: `tool:${tool.id}` })
          return body.content
        } finally {
          await projection.dispose()
        }
      }

      const openContent = await readBody()
      store.close()
      store = createSqliteEventStore(dbPath)
      const reopenedContent = await readBody()
      const contextTree = await tryOpenConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store) })
      if (!contextTree) throw new Error("expected reopened provider conversation")
      const durableResult = (await contextTree.getBranch()).find((entry) => entry.kind === "message" && entry.message.kind === "toolResult")
      if (!durableResult || durableResult.kind !== "message" || durableResult.message.kind !== "toolResult") throw new Error("expected budgeted provider result")
      expect(durableResult.message.content).toEqual(budgetedParts)
      await contextTree.dispose()
      expect(Buffer.from(openContent ?? "")).toEqual(Buffer.from(canonicalContent))
      expect(Buffer.from(reopenedContent ?? "")).toEqual(Buffer.from(canonicalContent))
      expect(JSON.stringify(budgetedParts)).not.toContain(canonicalContent)
    } finally {
      store.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("withdraws a queued message without removing streamed thinking or text", () => {
    const session = createOutputSession({ updateEntry: () => {}, executionCwd: corpusProjectDir(".") })
    try {
      session.dispatchRuntimeEvent({ type: "model.content.delta", data: { delta: { type: "thinking_delta", thinking: "reasoning" }, block_key: "thought" } })
      session.dispatchRuntimeEvent({ type: "model.content.delta", data: { delta: { type: "text_delta", text: "answer" }, block_key: "answer" } })
      session.pushUserMessage("queued", 2_000, { queued: true, dispatchIds: ["queued-cell"] })
      expect(session.getBlocks().map((block) => block.kind)).toEqual(["thinking", "text", "userMessage"])
      expect(session.withdrawQueued(["queued-cell"])).not.toBeNull()
      expect(session.getBlocks().map((block) => block.kind)).toEqual(["thinking", "text"])
    } finally {
      session.dispose()
    }
  })

  it("keeps preview, full-range, and fresh-store reopen output identical for one bounded long session", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "flywheel-output-reopen-parity-"))
    const dbPath = join(tmpDir, "flywheel.sqlite")
    const sessionId = "reopen-parity-session"
    const conversationId = "reopen-parity-conversation"
    const manager = { read: async () => ({ label: "Parity", lastUpdated: "2026-01-01T00:00:00.000Z", lifecycleState: "inactive" as const, name: "Parity", kind: "chat" as const, command: "chat" as const, conversationId, executionCwd: tmpDir }) }
    let store = createSqliteEventStore(dbPath)
    try {
      const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const messages = Array.from({ length: 96 }, (_, index) => ({ kind: "user" as const, content: `bounded-turn-${index}:${"x".repeat(64)}` }))
      const appended = await tree.appendMessages(messages)
      if (appended.kind !== "committed") throw new Error("expected bounded parity history")
      await tree.dispose()

      const request = { anchor: { kind: "tail" as const }, maxBlocks: 200, maxBytes: 1024 * 1024 }
      const openProjection = testSessionDetailProjection({ projectRoot: tmpDir, sessionStore: { get: () => undefined }, manager, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) })
      const preview = await openProjection.outputWindow(sessionId, request)
      const full = await openProjection.outputRange(sessionId, request)
      expect(preview.range).toEqual(full)
      await openProjection.dispose()

      store.close()
      store = createSqliteEventStore(dbPath)
      const reopenedProjection = testSessionDetailProjection({ projectRoot: tmpDir, sessionStore: { get: () => undefined }, manager, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store) })
      const reopened = await reopenedProjection.outputRange(sessionId, request)
      expect(reopened).toEqual(full)
      expect(preview.totalBlocks).toBe(96)
      expect(store.read({ aggregateId: `session:${sessionId}`, types: ["output.log.indexed", "output.block.indexed", "output.chunk.recorded"] })).toHaveLength(0)

      if (reopened.kind !== "ok") throw new Error("expected reopened range")
      expect(reopened.blocks.map((block) => block.kind === "userMessage" && block.content)).toEqual(messages.map(({ content }) => content))
      await reopenedProjection.dispose()
    } finally {
      store.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

function comparableBlock(block: ReturnType<typeof projectFrontendOutputBlocks>[number]) {
  const identity = block.kind === "tool"
    ? `${block.kind}:${block.name}`
    : block.kind === "agentGroup" || block.kind === "question"
      ? `${block.kind}:${block.kind === "question" ? block.toolUseId : block.id}`
      : block.kind
  const { id: _id, timestamp: _timestamp, ...wire } = block.kind === "question" ? { ...block, id: undefined } : block
  return { identity, ...wire }
}
