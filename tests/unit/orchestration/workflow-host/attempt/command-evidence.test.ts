import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { asAsyncEventWriter, asAsyncEventReadSurface, type AsyncEventWriter, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js";
interface FactPayload { [key: string]: unknown }
import { buildMutationEvidence, undiffedFileEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-evidence.js";
import type { SessionContentNodeRow } from "../../../../../src/infra/substrate/session-content.js";
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js";
import { createConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js";
import { createCommandEvidenceSource } from "../../../../../src/orchestration/workflow-host/attempt/command-evidence.js";
import { buildSessionCreatedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js";
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js";
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js";

function immediateWriter(store: LocalSqliteEventStore): AsyncEventWriter {
  return { ...asAsyncEventWriter(store), pruneSupersededEvents: async () => 0 };
}

function appendToolFact(store: LocalSqliteEventStore, sessionId: string, type: string, payload: FactPayload): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type,
    version: type === "tool.input.completed" ? 2 : 3,
    timestamp: Date.now(),
    actor: type === "tool.input.completed" ? "agent" : "flywheel",
    sessionId,
    payload: type === "tool.input.completed" ? { providerCallId: payload.toolUseId, providerToolName: payload.toolName, modelRequestId: "request-1", ...payload } : payload,
  });
}

function appendFileChanged(store: LocalSqliteEventStore, sessionId: string, displayPath: string): void {
  const endpoint = { bytes: 1, sha256: "a".repeat(64), preview: "x" };
  store.append({
    aggregateId: `session:${sessionId}`,
    type: "file.changed",
    version: 4,
    timestamp: Date.now(),
    actor: "flywheel",
    sessionId,
    payload: {
      mutationId: `mutation-${displayPath}`, operationId: "tool", origin: { kind: "tool_call", toolUseId: "tool" },
      path: `/workspace/${displayPath}`, displayPath, changeKind: "modified", before: endpoint, after: endpoint,
      beforeAccess: { kind: "posix", mode: 0o644 }, afterAccess: { kind: "posix", mode: 0o644 },
    },
  });
}

describe("command evidence source", () => {
  test("joins durable shell command facts, with the directory of each and the files changed after it, only when the tool completed in the cited conversation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-command-evidence-"));
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)));
    const sessionId = "session-1";
    const conversationId = "conversation-1";
    const workflowCwd = path.join(root, "worktree");
    const landedNodes: SessionContentNodeRow[] = [];
    const landedEvidence = await buildMutationEvidence([{ kind: "applied", file: undiffedFileEvidence({
      mutationId: "landed", path: "/workspace/before.ts", displayPath: "before.ts", before: null, after: { bytes: 1, sha256: "a".repeat(64) }, patch: { kind: "unavailable" },
    }) }], async (nodes) => { landedNodes.push(...nodes); });
    try {
      // The workflow recorded its own directory, which differs from the
      // project root; each call's directory resolves against it.
      store.append({
        aggregateId: "workflow:workflow",
        type: "workflow.run.registered",
        version: 1,
        timestamp: Date.now(),
        actor: "flywheel",
        sessionId: "workflow",
        payload: {
          settings: { workflowDefinitionId: "implement", label: "w", createdAt: "t", lastUpdated: "t", executionCwd: workflowCwd, roleAssignments: { defaults: {}, overrides: {} } },
          request: null,
          launchedFrom: { parentSessionId: "chat", conversationId: "chat-conversation", toolUseId: "launch" },
        },
      });
      store.append(buildSessionMetadataAppend(sessionId, buildSessionCreatedFact({
        kind: "workflow-agent", command: "workflow-agent", conversationId, label: "worker", lifecycleState: "inactive",
        lastUpdated: new Date().toISOString(), launchedFrom: { parentSessionId: "chat", toolUseId: "launch" },
        workflowMembership: { kind: "attempt", workflowId: "workflow", attemptId: "attempt" },
      })));
      const tree = await createConversationTree({
        conversationId,
        sessionId,
        store: asAsyncEventReadSurface(store),
        writer: immediateWriter(store),
      });
      await tree.appendMessages([
        { kind: "assistant", content: [
          { type: "tool_use", id: "tool-1", name: "bash", input: { command: "script/ci.sh" } },
          { type: "tool_use", id: "call_check", name: "bash", input: { command: "node check.js", cwd: "web" } },
          { type: "tool_use", id: "call_read", name: "read", input: { path: "check.js" } },
          { type: "tool_use", id: "tool-verify", name: "bash", input: { command: "bun test" } },
        ] },
        { kind: "toolResult", toolUseId: "tool-1", content: [{ type: "text", text: "passed\n[exit code: 0]" }] },
        { kind: "toolResult", toolUseId: "call_check", content: [{ type: "text", text: "ok\n[exit code: 1]" }] },
        { kind: "toolResult", toolUseId: "call_read", content: [{ type: "text", text: "1|import" }] },
        { kind: "toolResult", toolUseId: "tool-verify", content: [{ type: "text", text: "pass\n[exit code: 0]" }] },
      ]);
      tree.dispose();

      let drained = false;
      const source = createCommandEvidenceSource({
        workflowId: "workflow",
        projectRoot: root,
        projectionReader: asAsyncEventReadSurface(store),
        awaitDurableFacts: async () => {
          if (!drained) {
            appendFileChanged(store, sessionId, "before.ts");
            appendToolFact(store, sessionId, "tool.input.completed", {
              toolUseId: "tool-1",
              toolName: "bash",
              input: { command: "script/ci.sh" },
              inputBytes: 26,
              inputSha256: "input-hash",
              inputPreview: "script/ci.sh",
              executionMode: "foreground",
              traceKind: "tool",
              childHasOwnViewport: false,
            });
            appendToolFact(store, sessionId, "tool.result.recorded", {
              toolUseId: "tool-1",
              outcome: "ok",
              details: { background: false, exitCode: 0, durationMs: 10 },
            });
            appendFileChanged(store, sessionId, "between.ts");
            appendToolFact(store, sessionId, "tool.input.completed", {
              toolUseId: "call_check",
              toolName: "bash",
              input: { command: "node check.js", cwd: "web" },
              inputBytes: 27,
              inputSha256: "check-input-hash",
              inputPreview: "node check.js",
              executionMode: "foreground",
              traceKind: "tool",
              childHasOwnViewport: false,
            });
            appendToolFact(store, sessionId, "tool.result.recorded", {
              toolUseId: "call_check",
              outcome: "error",
              details: { background: false, exitCode: 1, durationMs: 5 },
            });
            appendFileChanged(store, sessionId, "after.ts");
            appendFileChanged(store, sessionId, "between.ts");
            appendToolFact(store, sessionId, "tool.input.completed", {
              toolUseId: "call_read",
              toolName: "read",
              input: { path: "check.js" },
              inputBytes: 20,
              inputSha256: "read-input-hash",
              inputPreview: "check.js",
              executionMode: "foreground",
              traceKind: "tool",
              childHasOwnViewport: false,
            });
            appendToolFact(store, sessionId, "tool.result.recorded", {
              toolUseId: "call_read",
              outcome: "ok",
            });
            // A run after the last change: its own earlier changes and every
            // change before it are not changes after it.
            appendFileChanged(store, sessionId, "verified.ts");
            appendToolFact(store, sessionId, "tool.input.completed", {
              toolUseId: "tool-verify",
              toolName: "bash",
              input: { command: "bun test" },
              inputBytes: 22,
              inputSha256: "verify-input-hash",
              inputPreview: "bun test",
              executionMode: "foreground",
              traceKind: "tool",
              childHasOwnViewport: false,
            });
            appendToolFact(store, sessionId, "tool.result.recorded", {
              toolUseId: "tool-verify",
              outcome: "ok",
              details: { background: false, exitCode: 0, durationMs: 7 },
            });
            appendToolFact(store, sessionId, "tool.input.completed", {
              toolUseId: "unrelated-malformed-tool",
            });
            // What a cloud machine lands was recorded when the agent changed it, so the landing dates no change after a run.
            store.append({
              aggregateId: `session:${sessionId}`, type: "file.landing.recorded", version: 1, timestamp: Date.now(), actor: "flywheel", sessionId,
              payload: { landingId: "landing", base: "base", conversationId, sessionIds: [sessionId], outcome: "landed", mutationEvidence: landedEvidence },
              sessionContentNodes: landedNodes,
            });
            drained = true;
          }
        },
      });
      await expect(source.forConversation(conversationId)()).resolves.toEqual([
        { toolUseId: "tool-1", command: "script/ci.sh", cwd: workflowCwd, exitCode: 0, changedAfter: ["between.ts", "after.ts", "verified.ts"], executionMode: "foreground" },
        { toolUseId: "call_check", command: "node check.js", cwd: path.join(workflowCwd, "web"), exitCode: 1, changedAfter: ["after.ts", "between.ts", "verified.ts"], executionMode: "foreground" },
        { toolUseId: "call_read", command: undefined, cwd: undefined, exitCode: undefined, changedAfter: [], executionMode: "foreground" },
        { toolUseId: "tool-verify", command: "bun test", cwd: workflowCwd, exitCode: 0, changedAfter: [], executionMode: "foreground" },
      ]);
      expect(drained).toBe(true);
      await expect(source.forConversation("another-conversation")()).rejects.toThrow("has no member session");
      // Quote fields resolve against the text the model read in this
      // conversation's completed tool results (ARCH-WORKFLOWS-037).
      await expect(source.toolResultsOf(conversationId)()).resolves.toEqual([
        { toolUseId: "tool-1", toolName: "bash", text: "passed\n[exit code: 0]" },
        { toolUseId: "call_check", toolName: "bash", text: "ok\n[exit code: 1]" },
        { toolUseId: "call_read", toolName: "read", text: "1|import" },
        { toolUseId: "tool-verify", toolName: "bash", text: "pass\n[exit code: 0]" },
      ]);
      await expect(source.toolResultsOf("another-conversation")()).rejects.toThrow("has no member session");
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
