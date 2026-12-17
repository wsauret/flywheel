import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { temporaryDirectories } from "../../../helpers/directories";
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store";
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types";
import { InvariantViolation } from "../../../../src/infra/guards/invariant";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { contentEvidence } from "../../../../src/infra/substrate/runtime-facts/content-evidence";
import { countToolCall, createToolExecutionProjection as createAsyncToolExecutionProjection, initialToolCallCount, recordToolCallOutcome, TOOL_EXECUTION_FACT_TYPES, unfinishedToolUseIds } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection";
import type { SessionRuntimeFact } from "../../../../src/orchestration/session/runtime-facts/session-runtime-event-types";

const directory = temporaryDirectories();
let store: LocalSqliteEventStore;

function replay(sessionId: string) {
  return createAsyncToolExecutionProjection(asAsyncEventReadSurface(store), sessionId).replay();
}

function appendFact(sessionId: string, fact: SessionRuntimeFact) {
  return store.append({ aggregateId: `session:${sessionId}`, type: fact.type, version: fact.version, timestamp: Date.now(), actor: fact.actor, sessionId, payload: fact.payload });
}

function inputFact(toolUseId: string, withIdentity = false): SessionRuntimeFact {
  return {
    type: "tool.input.completed", version: 1, actor: "agent",
    payload: {
      toolUseId, toolName: "read", input: {}, inputBytes: 2, inputSha256: "hash", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      ...(withIdentity ? { parentToolUseId: "parent", modelRequestId: "request" } : {}),
    },
  };
}

function resultFact(toolUseId: string, withIdentity = false, outcome: "ok" | "error" = "ok"): SessionRuntimeFact {
  return { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId, outcome, ...(withIdentity ? { parentToolUseId: "parent", modelRequestId: "request" } : {}) } };
}

function validationFact(toolUseId: string, withIdentity = false): SessionRuntimeFact {
  return {
    type: "tool.validation.failed", version: 1, actor: "flywheel",
    payload: {
      toolUseId, toolName: "read", input: {}, inputBytes: 2, inputSha256: "hash", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, reason: "invalid",
      ...(withIdentity ? { parentToolUseId: "parent", modelRequestId: "request" } : {}),
    },
  };
}

function outputFact(toolUseId: string): SessionRuntimeFact {
  return { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId, output: "tail" } };
}

function ackFact(toolUseId: string, withIdentity = false): SessionRuntimeFact {
  return { type: "tool.result.acknowledged", version: 1, actor: "provider", payload: { toolUseId, ...(withIdentity ? { parentToolUseId: "parent", modelRequestId: "request" } : {}) } };
}

beforeEach(() => { store = createSqliteEventStore(resolveEventStoreDbFile(directory("tool-identity-"))); });
afterEach(() => { store.close(); });

describe("tool execution identity projection", () => {
  it("rejects validation and result evidence for the same call in either order", async () => {
    const cases: readonly [string, SessionRuntimeFact[]][] = [
      ["validation then result", [validationFact("tool-1"), resultFact("tool-1")]],
      ["result then validation", [inputFact("tool-1"), resultFact("tool-1"), validationFact("tool-1")]],
    ];
    for (const [name, facts] of cases) {
      const terminal = facts.map(fact => appendFact(name, fact)).at(-1)!;
      await expect(replay(name)).rejects.toMatchObject({
        kind: "schema-mismatch", eventPosition: terminal.position,
        detail: expect.stringContaining(`position ${terminal.position} duplicates terminal evidence`),
      });
    }
  });

  it("salvages child execution output stamped with its parent dispatch identity", async () => {
    appendFact("legacy-child-output", inputFact("child-shell"));
    appendFact("legacy-child-output", {
      type: "tool.execution_output.recorded", version: 1, actor: "flywheel",
      payload: { toolUseId: "child-shell", output: "tail", parentToolUseId: "parent-dispatch" },
    });
    const state = await replay("legacy-child-output");
    expect(state.tools["child-shell"]).toMatchObject({ toolUseId: "child-shell" });
    expect(state.tools["child-shell"]?.parentToolUseId).toBeUndefined();
  });

  it("rejects an execution output that names a parent in its own session the input does not carry", async () => {
    appendFact("local-parent", inputFact("local-parent"));
    appendFact("local-parent", inputFact("nested-shell"));
    appendFact("local-parent", {
      type: "tool.execution_output.recorded", version: 1, actor: "flywheel",
      payload: { toolUseId: "nested-shell", output: "tail", parentToolUseId: "local-parent" },
    });
    await expect(replay("local-parent")).rejects.toThrow("parentToolUseId");
  });

  it("rejects every other follow-up identity the input does not carry", async () => {
    const mismatchedFacts: readonly [string, SessionRuntimeFact, SessionRuntimeFact][] = [
      ["result adds identity", inputFact("result-added"), resultFact("result-added", true)],
      ["validation adds identity", inputFact("validation-added"), validationFact("validation-added", true)],
      ["ack adds identity", inputFact("ack-added"), ackFact("ack-added", true)],
    ];
    for (const [name, input, fact] of mismatchedFacts) {
      appendFact(name, input);
      const conflict = appendFact(name, fact);
      await expect(replay(name)).rejects.toMatchObject({
        kind: "schema-mismatch", eventPosition: conflict.position,
        detail: expect.stringContaining(`position ${conflict.position} has parentToolUseId parent`),
      });
    }
  });

  it("preserves the nested call identity when follow-ups omit one or both fields", async () => {
    const session = "nested-legacy";
    appendFact(session, inputFact("done", true));
    appendFact(session, outputFact("done"));
    appendFact(session, resultFact("done"));
    appendFact(session, ackFact("done"));
    appendFact(session, inputFact("invalid", true));
    appendFact(session, validationFact("invalid"));
    appendFact(session, inputFact("partial", true));
    appendFact(session, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "partial", outcome: "ok", parentToolUseId: "parent" } });
    const identity = { parentToolUseId: "parent", modelRequestId: "request" };
    expect((await replay(session)).tools).toMatchObject({
      done: { ...identity, status: "completed", ackEventId: expect.any(String) },
      invalid: { ...identity, status: "validation_failed" },
      partial: { ...identity, status: "completed" },
    });
  });

  it("accepts follow-up facts that omit modelRequestId even when the input carries providerCallId", async () => {
    // Ledgers written between 2026-08-19 and 2026-08-20 hold provider-aliased
    // inputs whose follow-up facts were emitted before the request id was
    // stamped onto the executing call. Replay must not lose those sessions.
    appendFact("provider-aliased-legacy", {
      type: "tool.input.completed", version: 2, actor: "agent",
      payload: {
        toolUseId: "tool-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "hash", inputPreview: "{}",
        executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
        providerCallId: "tool-1", providerToolName: "read", modelRequestId: "request",
      },
    });
    appendFact("provider-aliased-legacy", outputFact("tool-1"));
    appendFact("provider-aliased-legacy", resultFact("tool-1"));
    appendFact("provider-aliased-legacy", ackFact("tool-1"));
    const state = await replay("provider-aliased-legacy");
    expect(state.tools["tool-1"]).toMatchObject({ status: "completed", modelRequestId: "request" });
  });

  it("rejects conflicting parentToolUseId values even when modelRequestId matches", async () => {
    const conflictingFacts: readonly [string, SessionRuntimeFact][] = [
      ["result", { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "tool-1", outcome: "ok", parentToolUseId: "other-parent", modelRequestId: "request" } }],
      ["output", { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "tool-1", output: "tail", parentToolUseId: "other-parent", modelRequestId: "request" } }],
    ];
    for (const [kind, fact] of conflictingFacts) {
      appendFact(kind, inputFact("tool-1", true));
      appendFact(kind, fact);
      await expect(replay(kind)).rejects.toThrow("parentToolUseId");
    }
  });

  it("folds a repeated identical result on reload and fails closed on a contradicting one", async () => {
    // A history that agrees with itself must keep loading (ARCH-SUBSTRATE-012): the
    // repeat is salvaged as the recording it already is. Only a second
    // terminal fact that says something different is corruption.
    appendFact("duplicate-reload", inputFact("tool-1"));
    appendFact("duplicate-reload", resultFact("tool-1"));
    appendFact("duplicate-reload", resultFact("tool-1"));
    expect((await replay("duplicate-reload")).completedCount).toBe(1);
    const conflict = appendFact("duplicate-reload", resultFact("tool-1", false, "error"));
    await expect(replay("duplicate-reload")).rejects.toMatchObject({
      kind: "schema-mismatch", eventPosition: conflict.position,
      detail: expect.stringContaining(`position ${conflict.position} duplicates terminal evidence`),
    });
  });

  it("does not recover a person's inline or referenced shell output as a missing agent call", async () => {
    const sessionId = "shell-output";
    appendFact(sessionId, outputFact("person-shell:inline"));
    const output = "saved output\n".repeat(200);
    const evidence = contentEvidence(output);
    store.append({
      aggregateId: `session:${sessionId}`, type: "tool.execution_output.recorded", version: 2, timestamp: Date.now(), actor: "flywheel", sessionId,
      payload: { toolUseId: "person-shell:stored", output: { sha256: evidence.sha256, bytes: evidence.bytes, preview: evidence.preview } },
      contentRows: [{ sha256: evidence.sha256, content: output, bytes: evidence.bytes }],
    });
    const state = await replay(sessionId);
    const count = initialToolCallCount();
    const outcomes = new Map();
    for (const fact of store.read({ aggregateId: `session:${sessionId}`, types: TOOL_EXECUTION_FACT_TYPES })) {
      countToolCall(count, fact);
      recordToolCallOutcome(outcomes, fact);
    }
    expect([...unfinishedToolUseIds(state)]).toEqual([]);
    expect(state.toolCount).toBe(0);
    expect(count.topLevel).toBe(0);
    expect(outcomes.size).toBe(0);
  });

  it("counts the calls the reducer holds from stored facts, without tool content", async () => {
    const output = "captured execution output\n".repeat(200);
    const evidence = contentEvidence(output);
    const interrupted: SessionRuntimeFact = { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "guessed", outcome: "interrupted" } };
    const histories: readonly [string, readonly SessionRuntimeFact[]][] = [
      ["finished call", [inputFact("tool-1"), resultFact("tool-1"), ackFact("tool-1")]],
      ["nested call", [inputFact("nested", true), resultFact("nested", true), ackFact("nested", true)]],
      ["validation failed", [validationFact("invalid"), validationFact("invalid-nested", true)]],
      ["validation after input", [inputFact("tool-1"), validationFact("tool-1")]],
      ["result without input", [resultFact("lost"), resultFact("lost-nested", true)]],
      ["acknowledgement without input", [ackFact("lost-nested", true), ackFact("lost")]],
      ["output without input", [outputFact("lost"), { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "lost-foreign", output: "tail", parentToolUseId: "parent-dispatch" } }]],
      ["foreign dispatch parent", [inputFact("child-shell"), { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "child-shell", output: "tail", parentToolUseId: "parent-dispatch" } }]],
      ["repeated result", [inputFact("tool-1"), resultFact("tool-1"), resultFact("tool-1")]],
      ["interrupted guess replaced", [inputFact("guessed"), interrupted, resultFact("guessed")]],
      ["runtime invocation", [{
        type: "tool.runtime_invocation.recorded", version: 1, actor: "flywheel",
        payload: {
          toolUseId: "runtime-launch", initiator: "person", parentConversationId: "conversation-1", parentEntryId: "entry-1",
          operation: { kind: "launch", input: { workflowDefinitionId: "implementation", summary: "Implement", description: "Implement the design.", launchCwd: "worktree" } },
        },
      }, resultFact("runtime-launch")]],
    ];
    for (const [sessionId, facts] of histories) {
      for (const fact of facts) appendFact(sessionId, fact);
      if (sessionId === "finished call") store.append({
        aggregateId: `session:${sessionId}`, type: "tool.execution_output.recorded", version: 2, timestamp: Date.now(), actor: "flywheel", sessionId,
        payload: { toolUseId: "referenced", output: { sha256: evidence.sha256, bytes: evidence.bytes, preview: evidence.preview } },
        contentRows: [{ sha256: evidence.sha256, content: output, bytes: evidence.bytes }],
      });
      const state = await replay(sessionId);
      const stored = store.read({ aggregateId: `session:${sessionId}`, types: TOOL_EXECUTION_FACT_TYPES });
      for (const count of [initialToolCallCount(), initialToolCallCount({ identityParity: true })]) {
        for (const fact of stored) countToolCall(count, fact);
        expect({ sessionId, calls: count.calls.index.entries.slice(0, count.calls.size).map(({ key }) => key).toSorted(), topLevel: count.topLevel }).toEqual({
          sessionId,
          calls: Object.keys(state.tools).toSorted(),
          topLevel: Object.values(state.tools).filter((tool) => !tool.parentToolUseId).length,
        });
      }
    }
  });

  it("refuses a follow-up whose identity conflicts with its call's first fact, as the reducer does, only with identity parity", async () => {
    const output = "captured execution output\n".repeat(200);
    const evidence = contentEvidence(output);
    const conflicts: readonly [string, (sessionId: string) => void][] = [
      ["inline result", (sessionId) => appendFact(sessionId, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "nested", outcome: "ok", modelRequestId: "other" } })],
      ["inline acknowledgement", (sessionId) => appendFact(sessionId, { type: "tool.result.acknowledged", version: 1, actor: "provider", payload: { toolUseId: "nested", parentToolUseId: "other" } })],
      ["referenced output", (sessionId) => store.append({
        aggregateId: `session:${sessionId}`, type: "tool.execution_output.recorded", version: 2, timestamp: Date.now(), actor: "flywheel", sessionId,
        payload: { toolUseId: "nested", modelRequestId: "other", output: { sha256: evidence.sha256, bytes: evidence.bytes, preview: evidence.preview } },
        contentRows: [{ sha256: evidence.sha256, content: output, bytes: evidence.bytes }],
      })],
    ];
    for (const [sessionId, appendConflict] of conflicts) {
      appendFact(sessionId, inputFact("nested", true));
      appendConflict(sessionId);
      await expect(replay(sessionId)).rejects.toThrow(InvariantViolation);
      const facts = store.read({ aggregateId: `session:${sessionId}`, types: TOOL_EXECUTION_FACT_TYPES });
      const parity = initialToolCallCount({ identityParity: true });
      expect(() => { for (const fact of facts) countToolCall(parity, fact); }).toThrow(InvariantViolation);
      const count = initialToolCallCount();
      for (const fact of facts) countToolCall(count, fact);
      expect(count.topLevel).toBe(0);
    }
  });
});
