import { completeSave } from "../../../../helpers/checkpoint-save.js";
import { expect, test } from "bun:test";
import { compactInput, holdInput, resumeInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { ContextLengthExceededError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { FUNCTION_TOOL_PRESENTATION, type StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { assemblyPinned, RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { asModelClient } from "../_model-client.js";
import { makeCaptureClient, withSessionNotes } from "./_loop-fixtures.js";
import { handoffDefinition } from "../../../../../src/orchestration/agent-runtime/tools/sessions/handoff.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { projectFolders } from "../../../../helpers/directories.js";

// Each trigger uses the same checkpoint authority and tool check.
for (const [trigger, missing] of [
  ["automatic", "checkpoint"],
  ["automatic", "checkpoint_read"],
  ["manual", "checkpoint_save"],
  ["manual", "checkpoint_replace"],
  ["overflow", "checkpoint_decide"],
] as const) {
  test(`${trigger} cannot compact without ${missing}`, async () => {
    const requests: StreamOptions[] = [];
    const notices: string[] = [];
    let queued = false;
    const notes = withSessionNotes();
    const tools = new RequestToolMap(notes.tools);
    if (missing !== "checkpoint") tools.delete(missing);
    const client = asModelClient({
      accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: trigger === "automatic" ? 10_000 : 100_000,
      outputLimit: 8000, supportsReasoning: false, toolPresentation: FUNCTION_TOOL_PRESENTATION,
      async *streamWithTools(request) {
        requests.push({ ...request, messages: [...request.messages] });
        if (trigger === "overflow") throw normalizeProviderAttemptFailure(new ContextLengthExceededError());
        yield { kind: "text_delta", text: "done", blockKey: "text" } as const;
        yield { kind: "done", stopReason: "end_turn" } as const;
      }, priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    });
    const result = await runAgentLoop({
      client, tools: await assemblyPinned(tools), systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "no-notes", promptCacheKey: "no-notes", artifactScopeId: "no-notes", retrievalSessionId: "no-notes",
      seed: { kind: "resume", priorMessages: [{ kind: "user", content: "old task" }, { kind: "assistant", content: "old answer ".repeat(4000) }] },
      ...(missing === "checkpoint" ? {} : { checkpoint: notes.checkpoint }),
      onEvent: () => {}, onSystemMessage: (message) => notices.push(message),
      persistence: { history: { append: () => {} } },
      inputSource: { drainPending: () => { if (trigger === "manual" && !queued) { queued = true; return compactInput(); } return null; } },
    });
    expect(result.kind).toBe(trigger === "overflow" ? "context_overflow" : "completed");
    expect(requests).toHaveLength(1);
    const history = JSON.stringify(requests[0]?.messages);
    expect(history).toContain("old task");
    expect(history).not.toMatch(/Save the checkpoint now:|Save one concise checkpoint/);
    if (trigger === "manual") expect(notices.join(" ")).toContain("Compaction is unavailable");
  });
}

test("idle manual compaction without notes refuses without starting a provider request", async () => {
  const { client, capturedMessages } = makeCaptureClient([]);
  const notices: string[] = [];
  let queued = false;
  const result = await runAgentLoop({
    client, tools: await assemblyPinned(new RequestToolMap()), systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "idle", promptCacheKey: "idle", artifactScopeId: "idle", retrievalSessionId: "idle",
    seed: { kind: "resume", priorMessages: [{ kind: "user", content: "old task" }, { kind: "assistant", content: "old answer" }] },
    persistence: { history: { append: () => {} } },
    lifecycle: { maintenance: {} }, onEvent: () => {}, onSystemMessage: (message) => notices.push(message),
    inputSource: {
      drainPending: () => { if (queued) return null; queued = true; return compactInput(); },
      prepareWaitForInput: () => ({ commit: async () => null, cancel: async () => {} }),
    },
  });
  expect(result.kind).toBe("input_closed");
  expect(capturedMessages).toHaveLength(0);
  expect(notices.join(" ")).toContain("Compaction is unavailable");
});

// A maintenance start runs no turn of the person's: its hold or its first
// compaction parks where the conversation's last turn ended. Once the person
// resumes, a later compaction parks as any answered turn does.
const park = (userResumeRequired: boolean, turnCount: number) => ({ userResumeRequired, turnCount });
for (const [start, awaitsPerson, requests, parks, turnsEnded] of [
  ["compact", false, 1, [park(false, 1)], 1],
  ["compact", true, 3, [park(true, 1), park(false, 2), park(false, 3)], 2],
  ["hold", false, 0, [park(false, 0)], 0],
  ["hold", true, 2, [park(true, 0), park(false, 1), park(false, 2)], 2],
] as const) {
  test(`maintenance ${start} parks ${awaitsPerson ? "for the person when the last turn waits for the person" : "as an answered turn"}`, async () => {
    // A compaction's request saves the checkpoint; the resumed turn answers.
    const save = { events: [...completeSave("saved"), { kind: "done" as const, stopReason: "tool_use" as const }] };
    const answer = { events: [{ kind: "text_delta" as const, text: "answered", blockKey: "text" }, { kind: "done" as const, stopReason: "end_turn" as const }] };
    const { client, capturedMessages } = makeCaptureClient(start === "compact" ? [save, answer, save] : [answer, save]);
    const observedParks: { userResumeRequired: boolean; turnCount: number }[] = [];
    let observedTurnsEnded = 0;
    let queued = false;
    // The person resumes, then compacts again.
    const parkedInputs = awaitsPerson ? [resumeInput(), compactInput()] : [];
    const notes = withSessionNotes();
    const result = await runAgentLoop({
      client, tools: await assemblyPinned(notes.tools), checkpoint: notes.checkpoint, systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "maintenance", promptCacheKey: "maintenance", artifactScopeId: "maintenance", retrievalSessionId: "maintenance",
      seed: { kind: "resume", priorMessages: [{ kind: "user", content: "old task" }, { kind: "assistant", content: "old answer" }] },
      persistence: { history: { append: () => {} } },
      lifecycle: {
        maintenance: awaitsPerson ? { personWait: { turnEnd: "recorded" } } : {},
        onTurnEnded: () => { observedTurnsEnded++; },
        onTurnParked: ({ userResumeRequired, turnCount }) => { observedParks.push({ userResumeRequired, turnCount }); },
      },
      onEvent: () => {},
      inputSource: {
        drainPending: () => { if (queued) return null; queued = true; return start === "compact" ? compactInput() : holdInput(); },
        prepareWaitForInput: () => ({ commit: async () => parkedInputs.shift() ?? null, cancel: async () => {} }),
      },
    });
    expect(result.kind).toBe("input_closed");
    expect(capturedMessages).toHaveLength(requests);
    expect(observedParks).toEqual([...parks]);
    expect(observedTurnsEnded).toBe(turnsEnded);
  });
}

// A context overflow of the checkpoint request resets the context in place of
// the planned compaction, so the plan still decides what follows: a
// maintenance start parks where the last turn ended and runs no request of
// the task.
for (const awaitsPerson of [false, true]) {
  test(`maintenance compact whose checkpoint overflows parks ${awaitsPerson ? "for the person when the last turn waits for the person" : "as an answered turn"}`, async () => {
    const requests: StreamOptions[] = [];
    const observedParks: { userResumeRequired: boolean; turnCount: number }[] = [];
    let observedTurnsEnded = 0;
    let resets = 0;
    let queued = false;
    const client = asModelClient({
      accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000,
      outputLimit: 8000, supportsReasoning: false, toolPresentation: FUNCTION_TOOL_PRESENTATION,
      async *streamWithTools(request) {
        requests.push({ ...request, messages: [...request.messages] });
        if (requests.length === 1) throw normalizeProviderAttemptFailure(new ContextLengthExceededError());
        yield { kind: "text_delta", text: "continued the task", blockKey: "text" } as const;
        yield { kind: "done", stopReason: "end_turn" } as const;
      }, priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    });
    const notes = withSessionNotes();
    const result = await runAgentLoop({
      client, tools: await assemblyPinned(notes.tools), checkpoint: notes.checkpoint, systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "maintenance-overflow", promptCacheKey: "maintenance-overflow", artifactScopeId: "maintenance-overflow", retrievalSessionId: "maintenance-overflow",
      seed: { kind: "resume", priorMessages: [{ kind: "user", content: "old task" }, { kind: "assistant", content: "old answer" }] },
      persistence: { history: { append: () => {} } },
      lifecycle: {
        maintenance: awaitsPerson ? { personWait: { turnEnd: "recorded" } } : {},
        onTurnEnded: () => { observedTurnsEnded++; },
        onTurnParked: ({ userResumeRequired, turnCount }) => { observedParks.push({ userResumeRequired, turnCount }); },
      },
      onEvent: (event) => { if (event.kind === "compaction_done" && event.success) resets++; },
      inputSource: {
        drainPending: () => { if (queued) return null; queued = true; return compactInput(); },
        prepareWaitForInput: () => ({ commit: async () => null, cancel: async () => {} }),
      },
    });
    expect(result.kind).toBe("input_closed");
    expect(requests).toHaveLength(1);
    expect(observedParks).toEqual([park(awaitsPerson, 1)]);
    expect(resets).toBe(1);
    expect(observedTurnsEnded).toBe(awaitsPerson ? 0 : 1);
  });
}

// A plan is admitted only when the four requests of its save round precede the exhaustion turn at the cap.
const read = [{ kind: "tool_use" as const, toolCall: { id: "read", name: "checkpoint_read", input: {} } }];
test.each([
  [3, "refuses a plan whose save round would reach the cap", [], 0, "completed"],
  [4, "saves after a read-only first response when the save round fits the cap", [read, completeSave("saved state")], 1, "completed"],
  [4, "resets an unsaved round before the exhaustion turn", [read, read, read, read], 1, "budget_exhausted"],
] as const)("automatic checkpoint with a %d-call budget %s", async (maxLLMCalls, _case, saveRound, expectedResets, expectedEnd) => {
  const { client, capturedMessages } = makeCaptureClient([
    ...saveRound, [{ kind: "tool_use" as const, toolCall: { id: "done", name: "handoff", input: { summary: "done" } } }],
  ].map((calls) => ({ events: [...calls, { kind: "done" as const, stopReason: "tool_use" as const }] })), { contextLimit: 10_000 });
  const notes = withSessionNotes(new RequestToolMap([["handoff", handoffDefinition]]));
  let resets = 0;
  const publishedTriggers: number[] = [];
  const result = await runAgentLoop({
    client, ...notes, maxLLMCalls, handoff: { onContent: () => {} },
    tools: notes.tools,
    systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "save-round", promptCacheKey: "save-round", artifactScopeId: "save-round", retrievalSessionId: "save-round",
    seed: { kind: "resume", priorMessages: [{ kind: "user", content: "retain this task" }, { kind: "assistant", content: "old work ".repeat(4000) }] },
    onEvent: (event) => {
      if (event.kind === "compaction_done" && event.success) resets++;
      if (event.kind === "context_update" && event.compactionTriggerTokens !== undefined) publishedTriggers.push(event.compactionTriggerTokens);
    },
    persistence: { history: { append: () => {} } },
  });
  expect(result.kind).toBe(expectedEnd);
  expect(resets).toBe(expectedResets);
  // A run that cannot admit a plan states that no automatic reset runs.
  if (maxLLMCalls === 3) expect(new Set(publishedTriggers)).toEqual(new Set([0]));
  else expect(publishedTriggers[0]).toBeGreaterThan(0);
  expect(capturedMessages).toHaveLength(saveRound.length + 1);
  if (maxLLMCalls === 3) expect(JSON.stringify(capturedMessages[0])).toContain("retain this task");
  else expect(JSON.stringify(capturedMessages.at(-1))).not.toContain("retain this task");
});

test("a handoff that a child calls during its save round is refused and closes nothing", async () => {
  const handoff = (id: string) => [{ kind: "tool_use" as const, toolCall: { id, name: "handoff", input: { summary: id } } }];
  const { client, capturedMessages } = makeCaptureClient([handoff("early"), completeSave("saved state"), handoff("late")]
    .map((calls) => ({ events: [...calls, { kind: "done" as const, stopReason: "tool_use" as const }] })), { contextLimit: 10_000 });
  const notes = withSessionNotes(new RequestToolMap([["handoff", handoffDefinition]]));
  const handoffs: unknown[] = [];
  const closedAt: number[] = [];
  let resets = 0;
  const result = await runAgentLoop({
    client, ...notes, handoff: { onContent: (content) => { handoffs.push(content); } },
    systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "save-handoff", promptCacheKey: "save-handoff", artifactScopeId: "save-handoff", retrievalSessionId: "save-handoff",
    seed: { kind: "resume", priorMessages: [{ kind: "user", content: "retain this task" }, { kind: "assistant", content: "old work ".repeat(4000) }] },
    onEvent: (event) => { if (event.kind === "compaction_done" && event.success) resets++; },
    persistence: { history: { append: () => {} } },
    lifecycle: { onHandoffStarted: () => { closedAt.push(capturedMessages.length); } },
  });
  expect(result.kind).toBe("completed");
  expect(resets).toBe(1);
  expect(handoffs).toEqual([{ summary: "late" }]);
  expect(closedAt).toEqual([3]);
});

// A reactive reset runs no save round, so it takes no request of the turn budget: an overflow on the last call of the
// budget resets the context, and the exhaustion turn hands off from the fresh context (PI-AGENT-138).
test("an overflow on the last call of the turn budget resets the context before the exhaustion turn", async () => {
  const requests: StreamOptions[] = [];
  const handoffs: unknown[] = [];
  const notes = withSessionNotes(new RequestToolMap([["handoff", handoffDefinition]]));
  const client = asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000,
    outputLimit: 8000, supportsReasoning: false, toolPresentation: FUNCTION_TOOL_PRESENTATION,
    async *streamWithTools(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (requests.length === 1) throw normalizeProviderAttemptFailure(new ContextLengthExceededError());
      yield { kind: "tool_use", toolCall: { id: "done", name: "handoff", input: { summary: "done" } } } as const;
      yield { kind: "done", stopReason: "tool_use" } as const;
    }, priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  });
  const result = await runAgentLoop({
    client, ...notes, tools: await assemblyPinned(notes.tools), maxLLMCalls: 1, handoff: { onContent: (content) => { handoffs.push(content); } },
    systemPrompt: stableSystemPrompt("test"), instruction: null, executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "cap-overflow", promptCacheKey: "cap-overflow", artifactScopeId: "cap-overflow", retrievalSessionId: "cap-overflow",
    seed: { kind: "resume", priorMessages: [{ kind: "user", content: "old task" }, { kind: "assistant", content: "old answer ".repeat(4000) }] },
    onEvent: () => {}, persistence: { history: { append: () => {} } },
  });
  expect(result.kind).toBe("budget_exhausted");
  expect(handoffs).toEqual([{ summary: "done" }]);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]?.messages)).not.toContain("old answer");
  expect(JSON.stringify(requests)).not.toContain("Save the checkpoint now:");
});
