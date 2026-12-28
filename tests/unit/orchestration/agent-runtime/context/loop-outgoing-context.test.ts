import { expect, spyOn, test } from "bun:test";
import { compactInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { estimateConversationTokens, tokenCountingPolicy } from "../../../../../src/orchestration/agent-runtime/compaction/token-counter.js";
import { FUNCTION_TOOL_PRESENTATION, presentToolHistory, type ProviderStreamEvent, type ServingAttempt, type StreamOptions, type StreamEvent, type ToolPresentation } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { lowerToolHistoryById } from "../../../../../src/orchestration/agent-runtime/llm/history/tool-history-projection.js";
import { assemblyPinned, RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { asModelClient, fakeAttempt } from "../_model-client.js";
import { makeCaptureClient, withSessionNotes } from "./_loop-fixtures.js";
import { createActiveRequestContext } from "../../../../../src/orchestration/agent-runtime/request/active-request-context.js";
import { DEFAULT_MODEL_INTERACTION_PROFILE } from "../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import { prepareLocalTokenizer } from "../../../../../src/infra/providers/local-tokenizer.js";
import { renderSystemPrompt, stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { projectFolders } from "../../../../helpers/directories.js";

/** A provider that names Flywheel's tools under an MCP namespace, as the Agent SDK bridge does. */
const NAMESPACED: ToolPresentation = Object.freeze({ ...FUNCTION_TOOL_PRESENTATION, format: "mcp-function-schema", wireName: (name: string) => `mcp__runtime__${name}` });
const prefix = (request: StreamOptions, presentation: ToolPresentation = FUNCTION_TOOL_PRESENTATION) =>
  Math.ceil((renderSystemPrompt(request.systemPrompt).length
    + JSON.stringify(request.tools.map((tool) => ({ ...tool, name: presentation.wireName?.(tool.name) ?? tool.name }))).length) / 4);
const tokens = (messages: readonly ConversationMessage[]) => estimateConversationTokens(messages, tokenCountingPolicy("unmapped-model", "anthropic"));

test("resuming above 60% of the window keeps tool calls and results through a model switch and back", async () => {
  const write = { type: "tool_use", name: "write", id: "write-1", registrationId: "write", input: { path: "a.txt", content: "a".repeat(500) } } as const;
  const thinking = { type: "thinking", thinking: "Use the proposed text.", signature: "signed" } as const;
  const answer = {
    kind: "assistant", accessProvider: "anthropic_api", provider: "anthropic", api: "anthropic-messages", model: "test-model",
    content: [thinking, write],
  } satisfies ConversationMessage;
  const history: ConversationMessage[] = [
    { kind: "user", content: "write the file" },
    answer,
    { kind: "toolResult", toolUseId: "write-1", content: [{ type: "text", text: "b".repeat(500) }] },
    { kind: "assistant", content: "done" },
    { kind: "user", content: "follow up ".repeat(10_000) },
  ];
  const tools = new RequestToolMap([["write", {
    name: "write", description: "Write", action: "file_write", isConcurrencySafe: false,
    inputSchema: { type: "object", properties: {} }, execute: async () => ({ content: "unused", outcome: "ok" }),
  }]]);
  const contextLimit = 40_000;
  const anthropic = fakeAttempt("anthropic_api", "test-model");
  const openai = fakeAttempt("openai_api", "other-model");
  for (const attempt of [anthropic, openai, anthropic]) {
    if (history.at(-1)?.kind === "assistant") history.push({ kind: "user", content: "continue" });
    const requests: StreamOptions[] = [];
    const client = asModelClient({
      ...attempt, contextLimit,
      async *streamWithTools(request) {
        requests.push(request);
        yield { kind: "text_delta", text: "done", blockKey: "text" } as const;
        yield { kind: "done", stopReason: "end_turn" } as const;
      },
    });
    await runAgentLoop({
      client, tools: await assemblyPinned(tools), systemPrompt: stableSystemPrompt("test"), instruction: null,
      executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "resume", promptCacheKey: "resume", artifactScopeId: "resume", retrievalSessionId: "resume",
      persistence: { history: { append: (message) => { history.push(message); } } }, seed: { kind: "resume", priorMessages: structuredClone(history) }, onEvent: () => {},
    });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.estimatedContextTokens).toBeGreaterThan(contextLimit * 0.6);
    expect(request.messages[1]).toEqual({ ...answer, content: attempt === anthropic ? [thinking, write] : [write] });
    expect(request.messages[2]).toEqual(history[2]);
  }
});

test("projects history from a different tool contract before token accounting", async () => {
  const { client } = makeCaptureClient([]);
  const attempt = await client.plannedAttempt();
  const history: ConversationMessage[] = [
    {
      kind: "assistant",
      content: [{ type: "tool_use", id: "patch-1", name: "apply_patch", input: { input: "*** Begin Patch\n*** End Patch" } }],
      accessProvider: "openai_api",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5",
    },
    { kind: "toolResult", toolUseId: "patch-1", content: [{ type: "text", text: "Updated src/example.ts" }] },
  ];
  const context = createActiveRequestContext({
    messages: () => history, attempt: () => attempt, onEvent: () => {},
  });
  const surface = await new RequestToolMap([["edit", {
    name: "edit",
    description: "Edit a file",
    action: "file_edit",
    inputSchema: { type: "object", properties: {} },
    isConcurrencySafe: false,
    execute: async () => ({ content: "unused", outcome: "ok" }),
  }]]).resolve();
  await surface.prepareStablePrompt(() => stableSystemPrompt("test"), DEFAULT_MODEL_INTERACTION_PROFILE);

  context.select(surface, attempt);
  const outbound = context.active();

  expect(JSON.stringify(outbound.messages)).not.toContain("apply_patch");
  expect(JSON.stringify(outbound.messages)).not.toContain("*** Begin Patch");
  expect(JSON.stringify(outbound.messages)).toContain("Updated src/example.ts");
  expect(outbound.snapshot.messageTokens).toBe(tokens(outbound.messages));
  expect(history[0]).toMatchObject({
    kind: "assistant",
    content: [expect.objectContaining({ type: "tool_use", name: "apply_patch" })],
  });
});

test("a withhold decision replaces the refused image in the outgoing view of every provider", async () => {
  const note = "The provider refused the image of read shot, so it is withheld.";
  await prepareLocalTokenizer();
  const { client } = makeCaptureClient([]);
  const anthropic = await client.plannedAttempt();
  const openai: ServingAttempt = { ...anthropic, accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5" };
  const image = { type: "image" as const, mediaType: "image/png", data: "aGVsbG8=" };
  const history: ConversationMessage[] = [
    { kind: "user", content: "start" },
    { kind: "assistant", content: [{ type: "tool_use", id: "old-shot", name: "read", registrationId: "read", input: { path: "old.png" } }] },
    { kind: "toolResult", toolUseId: "old-shot", content: [{ type: "text", text: "old" }, image] },
    { kind: "assistant", content: [{ type: "tool_use", id: "shot", name: "read", registrationId: "read", input: { path: "a.png" } }] },
    { kind: "toolResult", toolUseId: "shot", content: [{ type: "text", text: "now" }, image] },
    { kind: "system", content: note, contentRepair: { kind: "withhold", toolUseId: "old-shot", partIndex: 1, partKind: "image" } },
    { kind: "system", content: note, contentRepair: { kind: "withhold", toolUseId: "shot", partIndex: 1, partKind: "image" } },
  ];
  const surface = await new RequestToolMap([["read", {
    name: "read", description: "Read", action: "file_read", isConcurrencySafe: true,
    inputSchema: { type: "object", properties: {} }, execute: async () => ({ content: "unused", outcome: "ok" }),
  }]]).resolve();
  await surface.prepareStablePrompt(() => stableSystemPrompt("test"), DEFAULT_MODEL_INTERACTION_PROFILE);
  const context = createActiveRequestContext({
    messages: () => history, attempt: () => anthropic, onEvent: () => {},
  });
  context.select(surface, anthropic);

  for (const attempt of [anthropic, openai]) {
    context.prepare(attempt);
    const outbound = context.active();
    expect(outbound.messages[2]).toEqual({ kind: "toolResult", toolUseId: "old-shot", content: [{ type: "text", text: "old" }, { type: "text", text: note }] });
    expect(outbound.messages[4]).toEqual({ kind: "toolResult", toolUseId: "shot", content: [{ type: "text", text: "now" }, { type: "text", text: note }] });
    expect(JSON.stringify(outbound.messages)).not.toContain(image.data);
  }
  expect(history[4]).toMatchObject({ content: [{ type: "text", text: "now" }, image] });
});

test("provider variants and appends do not recount unchanged presented history", async () => {
  await prepareLocalTokenizer();
  const { client } = makeCaptureClient([]);
  const base = await client.plannedAttempt();
  const attempt = { ...base, tokenizerIdentity: "ClaudeV3" as const, toolPresentation: NAMESPACED };
  const history: ConversationMessage[] = [
    { kind: "assistant", content: [{ type: "text", text: "unchanged answer" }] },
    { kind: "assistant", content: [{ type: "tool_use", id: "read-1", name: "read", registrationId: "read", input: { path: "old" } }] },
    { kind: "toolResult", toolUseId: "read-1", content: [{ type: "text", text: "result" }] },
  ];
  const surface = await new RequestToolMap([["read", {
    name: "read", description: "Read", action: "file_read", isConcurrencySafe: true,
    inputSchema: { type: "object", properties: {} }, execute: async () => ({ content: "unused", outcome: "ok" }),
  }]]).resolve();
  await surface.prepareStablePrompt(() => stableSystemPrompt("test"), DEFAULT_MODEL_INTERACTION_PROFILE);
  const context = createActiveRequestContext({ messages: () => history, attempt: () => attempt, onEvent: () => {} });
  context.select(surface, attempt);
  // A prepare that changes the presentation builds a new policy object, so each
  // count reads the countText calls of the policy that is current at that time.
  const counted = (step: () => void): number => {
    const count = spyOn(context.tokenPolicy(), "countText");
    try {
      step();
      return count.mock.calls.length;
    } finally {
      count.mockRestore();
    }
  };
  expect(presentToolHistory(history, NAMESPACED)[0]).toBe(history[0]);
  expect(presentToolHistory(history, { ...FUNCTION_TOOL_PRESENTATION, wireName: (name) => name })[1]).toBe(history[1]);
  expect(counted(() => context.active())).toBe(3);
  const prepared = context.prepare(attempt);
  expect(counted(() => { for (let i = 0; i < 20; i++) context.variant(prepared); })).toBe(0);
  context.prepare({ ...attempt, toolPresentation: FUNCTION_TOOL_PRESENTATION });
  expect(counted(() => context.active())).toBe(1);
  context.prepare(attempt);
  expect(counted(() => context.active())).toBe(0);
  history.push({ kind: "assistant", content: [{ type: "text", text: "new answer" }] });
  expect(counted(() => context.active())).toBe(1);
  expect(history[1]).toMatchObject({ content: [{ name: "read" }] });
  const unavailable = await new RequestToolMap().resolve();
  await unavailable.prepareStablePrompt(() => stableSystemPrompt("test"), DEFAULT_MODEL_INTERACTION_PROFILE);
  context.select(unavailable, attempt);
  for (const count of [1, 16]) {
    for (let i = 1; i < count; i++) {
      history.push(
        { kind: "assistant", content: [{ type: "tool_use", id: `other-${i}`, name: "read", registrationId: "read", input: { path: `${i}` } }] },
        { kind: "toolResult", toolUseId: `other-${i}`, content: [{ type: "text", text: "retained output ".repeat(1000) }] },
      );
    }
    expect(context.active().toolHistoryProjection?.loweredToolUseIds).toHaveLength(count);
    history.push({ kind: "user", content: "continue" });
    expect(counted(() => context.active())).toBe(1);
  }
  context.select(surface, attempt);
  expect(context.active().messages[2]).toEqual(history[2]);
});

test("model switches recount history with the selected policy and appends preserve the sent snapshot", async () => {
  await prepareLocalTokenizer();
  const { client } = makeCaptureClient([]);
  const base = await client.plannedAttempt();
  let attempt: ServingAttempt = { ...base, model: "claude-opus-3", tokenizerIdentity: "ClaudeV3" };
  const first: ConversationMessage = { kind: "user", content: "token candidate ".repeat(100) };
  const history: ConversationMessage[] = [first];
  const context = createActiveRequestContext({
    messages: () => history,
    attempt: () => attempt,
    onEvent: () => {},
  });
  const surface = await new RequestToolMap().resolve();
  await surface.prepareStablePrompt(() => stableSystemPrompt("test"), DEFAULT_MODEL_INTERACTION_PROFILE);

  context.select(surface, attempt);
  expect(context.tokenPolicy().identity).toBe("local:ClaudeV3");
  expect(context.active().snapshot.messageTokens).toBe(estimateConversationTokens(history, tokenCountingPolicy(attempt.model, attempt.modelFamily, attempt.tokenizerIdentity)));

  attempt = { ...base, model: "claude-opus-5", tokenizerIdentity: "ClaudeV5" };
  context.select(surface, attempt);
  expect(context.tokenPolicy().identity).toBe("local:ClaudeV5");
  expect(context.active().snapshot.messageTokens).toBe(estimateConversationTokens(history, tokenCountingPolicy(attempt.model, attempt.modelFamily, attempt.tokenizerIdentity)));

  attempt = { ...base, model: "unmapped-model" };
  context.select(surface, attempt);
  expect(context.tokenPolicy().identity).toBe("heuristic:anthropic");
  const sent = context.active();
  expect(sent.snapshot.messageTokens).toBe(tokens(history));
  history.push({ kind: "assistant", content: "second" });
  const next = context.active();
  expect(sent.messages).toEqual([first]);
  expect(next.messages).toEqual(history);
  expect(next.snapshot.messageTokens).toBe(tokens(history));
  expect(context.active()).toBe(next);
});

test("manual compaction counts the full resumed history and checkpoint growth", async () => {
  const requests: StreamOptions[] = [];
  const events: StreamEvent[] = [];
  const canonical: ConversationMessage[] = [
    { kind: "user", content: "old task" },
    { kind: "assistant", content: [{ type: "tool_use", id: "old", name: "read", input: { path: "old.txt" } }] },
    { kind: "toolResult", toolUseId: "old", content: [{ type: "text", text: "old output ".repeat(5000) }] },
    ...Array.from({ length: 8 }, (_, i): ConversationMessage => ({ kind: "user", content: `follow up ${i}` })),
  ];
  const checkpoint = "substantial checkpoint ".repeat(1000);
  let compactQueued = false;
  const client = asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
    contextLimit: 40_000, outputLimit: 8000, supportsReasoning: false,
    toolPresentation: FUNCTION_TOOL_PRESENTATION,
    async *streamWithTools(request) {
      requests.push({ ...request, messages: [...request.messages] });
      yield { kind: "text_delta", text: compactQueued ? checkpoint : "ready", blockKey: "answer" } as const;
      if (requests.length === 2) {
        yield { kind: "tool_use", toolCall: { id: "checkpoint", name: "checkpoint_replace", input: { section: "currentState", value: "saved" } } } as const;
        yield { kind: "done", stopReason: "tool_use" } as const;
        return;
      }
      yield { kind: "done", stopReason: "end_turn" } as const;
    },
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  });
  let beforeHistory: ConversationMessage[] = [];
  const { tools, checkpoint: checkpointOwner } = withSessionNotes();
  await runAgentLoop({
    client, tools: await assemblyPinned(tools), checkpoint: checkpointOwner, systemPrompt: () => stableSystemPrompt("system prefix"), instruction: null,
    initialRequestContext: "request-only context ".repeat(100), executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "accounting", promptCacheKey: "accounting", artifactScopeId: "accounting", retrievalSessionId: "accounting",
    seed: { kind: "resume", priorMessages: [...canonical] },
    persistence: { history: { append: (message) => { canonical.push(message); } } },
    onEvent: (event) => {
      events.push(event);
      if (event.kind === "compaction_start") beforeHistory = [...canonical];
    },
    inputSource: { drainPending: () => {
      if (!compactQueued && requests.length === 1) { compactQueued = true; return compactInput(); }
      return null;
    } },
  });
  const report = events.find((event) => event.kind === "compaction_done");
  expect(report?.kind).toBe("compaction_done");
  if (report?.kind !== "compaction_done") throw new Error("missing compaction report");
  const checkpointRequest = requests[1]!;
  const expectedHistory = lowerToolHistoryById(beforeHistory, ["old"]);
  expect(report.tokensBefore).toBe(prefix(checkpointRequest) + tokens(expectedHistory));
  const afterRequest = requests.at(-1)!;
  expect(report.tokensAfter).toBe(prefix(afterRequest) + tokens(afterRequest.messages));
  const reportIndex = events.indexOf(report);
  const reset = events.slice(reportIndex + 1).find((event) => event.kind === "context_update");
  expect(reset?.kind === "context_update" ? reset.promptTokens : undefined).toBe(report.tokensAfter);
});

test("planning and sending materialize each unchanged candidate once", async () => {
  const { client } = makeCaptureClient([{ events: [
    { kind: "text_delta", text: "done", blockKey: "text" }, { kind: "done", stopReason: "end_turn" },
  ] }]);
  const tools = new RequestToolMap();
  let preparations = 0;
  await runAgentLoop({
    client, tools: {
      planSavedWork: () => tools.planSavedWork(),
      current: () => tools.current(),
      async resolve() {
        const surface = await tools.resolve();
        return { ...surface, prepareAttempt: (...args) => { preparations++; return surface.prepareAttempt(...args); } };
      },
    },
    systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "prepare-once", promptCacheKey: "prepare-once", artifactScopeId: "prepare-once", retrievalSessionId: "prepare-once",
    persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
  });
  expect(preparations).toBe(1);
});

test("proactive reset counts retained tool output and the next request including its prompt", async () => {
  const requests: StreamOptions[] = [];
  const events: StreamEvent[] = [];
  const history: ConversationMessage[] = [
    { kind: "user", content: "work" },
    { kind: "assistant", content: [{ type: "tool_use", id: "call", name: "read", input: { path: "a.txt" } }] },
    { kind: "toolResult", toolUseId: "call", content: [{ type: "text", text: "old output ".repeat(4000) }] },
    { kind: "assistant", content: "done" },
    { kind: "user", content: "continue" },
  ];
  let beforeHistory: ConversationMessage[] = [];
  const tools = withSessionNotes().tools;
  const client = asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
    contextLimit: 10_000, outputLimit: 8000, supportsReasoning: false,
    toolPresentation: NAMESPACED,
    async *streamWithTools(request) {
      requests.push({ ...request, messages: [...request.messages] });
      yield { kind: "text_delta", text: "checkpoint output ".repeat(200), blockKey: "text" } as const;
      if (requests.length === 1) {
        yield { kind: "tool_use", toolCall: { id: "save", name: "checkpoint_replace", input: { section: "currentState", value: "saved" } } } as const;
        yield { kind: "done", stopReason: "tool_use" } as const;
        return;
      }
      yield { kind: "done", stopReason: "end_turn" } as const;
    },
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  });
  await runAgentLoop({
    client, tools,
    systemPrompt: () => stableSystemPrompt("current system"), instruction: null,
    initialRequestContext: "request-only context", executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "background-accounting", promptCacheKey: "background-accounting", artifactScopeId: "background-accounting", retrievalSessionId: "background-accounting",
    seed: { kind: "resume", priorMessages: [...history] },
    checkpoint: withSessionNotes().checkpoint,
    onEvent: (event) => {
      events.push(event);
      if (event.kind === "compaction_start") beforeHistory = [...history];
    },
    persistence: { history: { append: (message) => { history.push(message); } } },
  });
  const report = events.find((event) => event.kind === "compaction_done");
  expect(report?.kind).toBe("compaction_done");
  if (report?.kind !== "compaction_done") throw new Error("missing compaction report");
  expect(requests).toHaveLength(2);
  expect(report.tokensBefore).toBe(prefix(requests[0]!, NAMESPACED) + tokens(presentToolHistory(lowerToolHistoryById(beforeHistory, ["call"]), NAMESPACED)));
  expect(report.tokensAfter).toBe(prefix(requests[1]!, NAMESPACED) + tokens(requests[1]!.messages));
});

test("the next request's estimate, which the output clamp reads, counts the thinking a reasoning response re-sends", async () => {
  const requests: StreamOptions[] = [];
  const history: ConversationMessage[] = [];
  const metadata = { api: "anthropic-messages", provider: "anthropic", model: "test-model", timestamp: 1 } as const;
  const { tools } = withSessionNotes(new RequestToolMap([["record", {
    name: "record", description: "Record", action: "file_read", isConcurrencySafe: true,
    inputSchema: { type: "object", properties: {} }, execute: async () => ({ content: "Recorded.", outcome: "ok" }),
  }]]));
  const responses: ProviderStreamEvent[][] = [
    [
      // Redacted thinking: no text, only a signature, so the text estimate sees nothing.
      { kind: "thinking_complete", thinking: "", signature: "sig", blockKey: "think" },
      { kind: "tool_use", toolCall: { id: "call-1", name: "record", input: { answer: "42" } } },
      { kind: "usage", final: true, inputTokens: 500, outputTokens: 4_766, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 4_716 },
      { kind: "done", stopReason: "tool_use", metadata },
    ],
    [{ kind: "text_delta", text: "done", blockKey: "text" }, { kind: "done", stopReason: "end_turn", metadata }],
  ];
  const client = asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
    contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: true,
    toolPresentation: FUNCTION_TOOL_PRESENTATION,
    async *streamWithTools(request) {
      requests.push({ ...request, messages: [...request.messages] });
      yield* responses[requests.length - 1] ?? [];
    },
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  });
  await runAgentLoop({
    client, tools: await assemblyPinned(tools), systemPrompt: () => stableSystemPrompt("system"), instruction: "work",
    executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "reasoning-estimate", promptCacheKey: "reasoning-estimate", artifactScopeId: "reasoning-estimate", retrievalSessionId: "reasoning-estimate",
    seed: { kind: "fresh" }, onEvent: () => {},
    persistence: { history: { append: (message) => { history.push(message); } } },
  });

  expect(requests).toHaveLength(2);
  const [first, second] = requests;
  if (!first || !second) throw new Error("expected two requests");
  expect(history.find((message) => message.kind === "assistant")).toMatchObject({ reasoningTokens: 4_716 });
  // The provider charged 500 for the first request; the second re-sends the
  // response, whose hidden thinking the provider reported as 4,716 tokens.
  expect(second.estimatedContextTokens).toBe(500 + tokens(second.messages) - tokens(first.messages) + 4_716);
});
