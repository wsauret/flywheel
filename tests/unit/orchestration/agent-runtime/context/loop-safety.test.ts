import { describe, expect, test } from "bun:test";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import type { ProviderStreamEvent, StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { createHandoffTool } from "../../../../../src/orchestration/agent-runtime/tools/sessions/handoff.js";
import { budgetCaptureSurface, makeCaptureClient } from "./_loop-fixtures.js";
import { RequestToolMap, testBaseTools } from "../../../../helpers/request-tool-surface.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { estimateConversationTokens, tokenCountingPolicy } from "../../../../../src/orchestration/agent-runtime/compaction/token-counter.js";
import { createAgentRunTally } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-state.js";
import { ContentFilteredError, OutputLengthExceededError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { messageInput, type AgentLoopInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { projectFolders } from "../../../../helpers/directories.js";

const loopIdentity = { userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), providerSessionKey: "loop-safety", promptCacheKey: "loop-safety", artifactScopeId: "loop-safety", retrievalSessionId: "loop-safety" };

describe("agent loop safety limits", () => {
  test("a tool-free one-shot settles unsolicited calls without an exhausted-budget summary", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "Keep this answer.", blockKey: "answer" },
        { kind: "tool_use", toolCall: { id: "unsolicited", name: "bash", input: { command: "must not execute" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      { events: [{ kind: "done", stopReason: "end_turn" }] },
    ]);
    const written: ConversationMessage[] = [];
    const result = await runAgentLoop({
      ...loopIdentity, tools: new RequestToolMap(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "answer once", executionCwd: "/scratch",
      persistence: { history: { append: (message) => { written.push(message); } } },
      seed: { kind: "fresh" }, onEvent() {}, maxLLMCalls: 1,
    });
    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(1);
    const refusal = written.find((message) => message.kind === "toolResult");
    expect(refusal?.kind === "toolResult" && refusal.isError).toBe(true);
    expect(JSON.stringify(refusal)).toContain("Unknown tool");
    expect(JSON.stringify(written)).toContain("Keep this answer.");
  });

  test.each([
    ["a cut answer", new OutputLengthExceededError(), "OutputOverflow"],
    ["a refused answer", new ContentFilteredError("blocked"), "ContentFiltered"],
  ] as const)("a tool-free one-shot ends with its one request on %s", async (_name, error, tag) => {
    const { client, capturedMessages } = makeCaptureClient([], { onRequest: () => { throw normalizeProviderAttemptFailure(error); } });
    const run = runAgentLoop({
      ...loopIdentity, tools: new RequestToolMap(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "answer once", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent() {}, maxLLMCalls: 1,
    });
    await expect(run).rejects.toMatchObject({ _tag: tag });
    expect(capturedMessages).toHaveLength(1);
  });

  /** A tool whose call asks for `charges[n]` model requests of the budget on its n-th call. */
  function chargingTools(charges: readonly number[]) {
    const admitted: (boolean | undefined)[] = [];
    let charge: (() => boolean) | undefined;
    let call = 0;
    const tools = new RequestToolMap(testBaseTools());
    tools.set("handoff", createHandoffTool({ schema: { input: { type: "object", properties: { summary: { type: "string", description: "Summary" } }, required: ["summary"] } } }));
    tools.set("ask", {
      name: "ask", action: "file_read", description: "Asks.", isConcurrencySafe: true, inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input, context) => {
        charge = context.chargeModelRequest;
        for (let index = 0; index < (charges[call] ?? 0); index++) admitted.push(charge?.());
        call += 1;
        return { content: "asked", outcome: "ok" };
      },
    });
    return { tools, admitted, charge: () => charge?.() };
  }
  const asks = (id: string) => ({ events: [{ kind: "tool_use", toolCall: { id, name: "ask", input: {} } }, { kind: "done", stopReason: "tool_use" }] satisfies ProviderStreamEvent[] });
  const handsOff = { events: [{ kind: "tool_use", toolCall: { id: "tc_handoff", name: "handoff", input: { summary: "done" } } }, { kind: "done", stopReason: "tool_use" }] satisfies ProviderStreamEvent[] };

  test("a model request that a tool call makes counts in the turn's budget, and one over the budget is refused", async () => {
    const { tools, admitted } = chargingTools([7, 2]);
    const { client, capturedMessages } = makeCaptureClient([asks("tc_1"), asks("tc_2"), handsOff]);
    const tally = createAgentRunTally();
    const result = await runAgentLoop({
      ...loopIdentity, sessionId: "agent-session", tools, client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      handoff: { onContent: () => {} }, maxLLMCalls: 10, tally,
    });
    // Request 1 and seven charges use 8 of 10. Request 2 is the ninth, so one of the next two charges fits.
    expect(admitted).toEqual([...Array.from({ length: 8 }, () => true), false]);
    expect(JSON.stringify(capturedMessages[1])).toContain("[budget: 2 of 10 turns remain");
    expect(JSON.stringify(capturedMessages[2]!.at(-1))).toContain("Budget exhausted (10 LLM calls used)");
    expect(result.kind).toBe("budget_exhausted");
    expect(tally.requests).toBe(11);
  });

  test("a call that outlives its run charges the run that recovery started after it", async () => {
    const modelCalls = { started: 0 };
    const options = (tools: RequestToolMap, client: ReturnType<typeof makeCaptureClient>["client"]) => ({
      ...loopIdentity, sessionId: "agent-session", tools, client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" } as const, onEvent: () => {},
      handoff: { onContent: () => {} }, maxLLMCalls: 5, modelCalls,
    });
    const first = chargingTools([]);
    await runAgentLoop(options(first.tools, makeCaptureClient([asks("tc_1"), handsOff]).client));
    const second = chargingTools([2]);
    const { client, capturedMessages } = makeCaptureClient([asks("tc_2"), handsOff], { onRequest: () => { if (capturedMessages.length === 1) first.charge(); } });
    await runAgentLoop(options(second.tools, client));
    // Two requests, one of the second run, and one charge of the first run's call leave one of the five.
    expect(second.admitted).toEqual([true, false]);
  });

  test("a call that outlives its run is held to the budget that a Resume gave a later run of the turn", async () => {
    const modelCalls = { started: 0 };
    const options = (tools: RequestToolMap, client: ReturnType<typeof makeCaptureClient>["client"]) => ({
      ...loopIdentity, sessionId: "agent-session", tools, client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" } as const, onEvent: () => {},
      handoff: { onContent: () => {} }, maxLLMCalls: 2, modelCalls,
    });
    const first = chargingTools([]);
    await runAgentLoop(options(first.tools, makeCaptureClient([asks("tc_1"), handsOff]).client));
    expect(first.charge()).toBe(false);
    const second = chargingTools([]);
    await runAgentLoop({ ...options(second.tools, makeCaptureClient([handsOff]).client), turnBudgetOverride: () => ({ revision: 1, calls: 3 }) });
    // The Resume allows three requests after the first two, and the second run used one of them.
    expect([first.charge(), first.charge(), first.charge()]).toEqual([true, true, false]);
  });

  test("the budget summary keeps the tools and provider session of the capped requests", async () => {
    const requests: StreamOptions[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "bash", input: { command: "echo 1" } } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_2", name: "bash", input: { command: "echo 2" } } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_3", name: "bash", input: { command: "echo 3" } } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "text_delta", text: "Summary of progress.", blockKey: "text" },
          { kind: "done", stopReason: "end_turn" },
        ],
      },
    ], { onRequest: (options) => { requests.push(options); } });

    const result = await runAgentLoop({
      ...loopIdentity,
      sessionId: "agent-session",
      tools: testBaseTools(),
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "loop forever",
      executionCwd: "/scratch",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: () => {},
      maxLLMCalls: 3,
    });

    expect(result.kind).toBe("budget_exhausted");
    expect(capturedMessages.length).toBe(4);
    const finalCallMsgs = capturedMessages[3]!;
    const lastMsg = finalCallMsgs[finalCallMsgs.length - 1]!;
    expect(lastMsg.kind).toBe("user");
    expect(typeof lastMsg.content).toBe("string");
    expect(lastMsg.content).toContain("Budget exhausted");
    expect(requests.map((request) => request.providerSessionKey)).toEqual(Array.from({ length: 4 }, () => "loop-safety"));
    expect(requests[0]!.tools.length).toBeGreaterThan(0);
    expect(requests[3]!.tools).toEqual(requests[0]!.tools);
  });

  test("a budget that a Resume gives the running loop replaces its cap and counts from the calls it used", async () => {
    const toolTurn = (id: string) => ({ events: [{ kind: "tool_use", toolCall: { id, name: "bash", input: { command: `echo ${id}` } } }, { kind: "done", stopReason: "tool_use" }] satisfies ProviderStreamEvent[] });
    let override: { revision: number; calls: number | undefined } | undefined;
    const { client, capturedMessages } = makeCaptureClient([
      toolTurn("tc_1"), toolTurn("tc_2"), toolTurn("tc_3"), toolTurn("tc_4"),
      { events: [{ kind: "text_delta", text: "Summary of progress.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ], { onRequest: () => { override ??= { revision: 1, calls: 3 }; } });
    const result = await runAgentLoop({
      ...loopIdentity, tools: testBaseTools(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "continue", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      // The budget of 2 is replaced during call 1 by 3 more calls: calls 2 to 4, then the exhaustion turn.
      maxLLMCalls: 2, turnBudgetOverride: () => override,
    });
    expect(result.kind).toBe("budget_exhausted");
    expect(capturedMessages).toHaveLength(5);
    expect(JSON.stringify(capturedMessages[4]!.at(-1))).toContain("Budget exhausted (4 LLM calls used)");
  });

  test("a run that recovery starts again at the cap goes straight to the exhaustion step, which is the one call it starts", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "text_delta", text: "Summary of progress.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ]);
    const tally = createAgentRunTally();
    const result = await runAgentLoop({
      ...loopIdentity, tools: testBaseTools(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "continue", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      maxLLMCalls: 3, modelCalls: { started: 3 }, tally,
    });
    expect(result.kind).toBe("budget_exhausted");
    expect(capturedMessages).toHaveLength(1);
    expect(JSON.stringify(capturedMessages[0]!.at(-1))).toContain("Budget exhausted (3 LLM calls used)");
    expect(tally.requests).toBe(1);
  });

  test("the budget trailer of a recovered run counts the calls of the runs before it", async () => {
    const tools = new RequestToolMap(testBaseTools());
    tools.set("handoff", createHandoffTool({ schema: { input: { type: "object", properties: { summary: { type: "string", description: "Summary" } }, required: ["summary"] } } }));
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "tool_use", toolCall: { id: "tc_4", name: "bash", input: { command: "echo 4" } } }, { kind: "done", stopReason: "tool_use" }] },
      { events: [{ kind: "tool_use", toolCall: { id: "tc_handoff", name: "handoff", input: { summary: "recovered" } } }, { kind: "done", stopReason: "tool_use" }] },
    ]);
    const result = await runAgentLoop({
      ...loopIdentity, sessionId: "agent-session", tools, client,
      systemPrompt: stableSystemPrompt("test"), instruction: "continue", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      handoff: { onContent: () => {} },
      // Calls 1 to 3 ran before a provider fault; call 4 reaches the nudge stage of a 5-call budget.
      maxLLMCalls: 5, modelCalls: { started: 3 },
    });
    expect(result.kind).toBe("completed");
    expect(JSON.stringify(capturedMessages[1])).toContain("[budget: 1 of 5 turns remain");
  });

  test("a final-summary request that the provider rejects ends the run with that error after one request", async () => {
    let requestCount = 0;
    const rejected = Object.assign(new Error("400 invalid_request_error: the request was rejected"), { status: 400 });
    const written: ConversationMessage[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "bash", input: { command: "echo 1" } } }, { kind: "done", stopReason: "tool_use" }] },
    ], { onRequest: () => { if (requestCount++ >= 1) throw normalizeProviderAttemptFailure(rejected); } });
    const run = runAgentLoop({
      ...loopIdentity, sessionId: "agent-session", tools: testBaseTools(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: (message) => { written.push(message); } } }, seed: { kind: "fresh" }, onEvent: () => {},
      maxLLMCalls: 1,
    });
    // The walk's classified rejection, which needs a person: no later run can send it again.
    await expect(run).rejects.toMatchObject({ _tag: "ApiError", message: "400 invalid_request_error: the request was rejected", recovery: { kind: "none" } });
    expect(capturedMessages).toHaveLength(2);
    expect(JSON.stringify(written)).not.toContain("gave no final summary");
  });

  test("a batch notice queued after a rejected request does not send the request again", async () => {
    const rejected = Object.assign(new Error("400 invalid_request_error: the request was rejected"), { status: 400 });
    let requestCount = 0;
    const queue: AgentLoopInput[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "text_delta", text: "unused", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
      { events: [{ kind: "text_delta", text: "unused", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ], { onRequest: () => { if (requestCount++ === 0) throw normalizeProviderAttemptFailure(rejected); } });
    const run = runAgentLoop({
      ...loopIdentity, tools: testBaseTools(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      inputSource: {
        drainPending: () => queue.shift() ?? null,
        enqueueRuntimeNotice: (text) => { queue.push(messageInput({ text }, { origin: "silent-system", runtimeNotice: true })); },
      },
      lifecycle: { onToolBatchSettled: () => { queue.push(messageInput({ text: "budget low" }, { origin: "silent-system", runtimeNotice: true })); } },
    });
    await expect(run).rejects.toMatchObject({ _tag: "ApiError", recovery: { kind: "none" } });
    expect(capturedMessages).toHaveLength(1);
  });

  test("a person message resets repetition so only the third identical batch after it sends a notice", async () => {
    const sameBash = (n: number) => ({ events: [{ kind: "tool_use" as const, toolCall: { id: `tc_${n}`, name: "bash", input: { command: "bun run test" } } }, { kind: "done" as const, stopReason: "tool_use" as const }] });
    const finalAnswer = { events: [{ kind: "text_delta" as const, text: "Done.", blockKey: "text" }, { kind: "done" as const, stopReason: "end_turn" as const }] };

    const queue: AgentLoopInput[] = [];
    let batches = 0;
    const { client, capturedMessages } = makeCaptureClient([sameBash(1), sameBash(2), sameBash(3), sameBash(4), sameBash(5), finalAnswer]);
    await runAgentLoop({
      ...loopIdentity, tools: testBaseTools(), client,
      systemPrompt: stableSystemPrompt("test"), instruction: "work", executionCwd: "/scratch",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      inputSource: {
        drainPending: () => queue.shift() ?? null,
        enqueueRuntimeNotice: (text) => { queue.push(messageInput({ text }, { origin: "silent-system", runtimeNotice: true })); },
      },
      lifecycle: {
        onToolBatchSettled: () => {
          batches += 1;
          if (batches === 2) queue.push(messageInput({ text: "run the tests again" }));
        },
      },
    });
    expect(capturedMessages[2]?.at(-1)).toMatchObject({ kind: "user", content: "run the tests again" });
    const notices = capturedMessages.map((messages) => JSON.stringify(messages.at(-1)).includes("repetition_notice"));
    expect(notices).toEqual([false, false, false, false, false, true]);
  });

  test("a capped handoff run gets a budget trailer at 80%, runs every call to the cap, and hands off in the exhaustion turn", async () => {
    const bashTurn = (n: number) => ({
      events: [
        { kind: "tool_use", toolCall: { id: `tc_${n}`, name: "bash", input: { command: `echo ${n}` } } },
        { kind: "done", stopReason: "tool_use" },
      ] satisfies ProviderStreamEvent[],
    });
    const tools = new RequestToolMap(testBaseTools());
    tools.set("handoff", createHandoffTool({ schema: { input: { type: "object", properties: { summary: { type: "string", description: "Summary" } }, required: ["summary"] } } }));
    const capture = await budgetCaptureSurface(() => tools, [[
      bashTurn(1), bashTurn(2), bashTurn(3), bashTurn(4), bashTurn(5),
      { events: [{ kind: "done", stopReason: "end_turn" }] },
    ], [
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_handoff", name: "handoff", input: { summary: "capped" } } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
    ]], (requestCount) => {
      // The first exhaustion step answers with nothing; the next one captures a new surface.
      if (requestCount !== 6) return;
      tools.set("handoff", createHandoffTool({ schema: { input: { type: "object", properties: { summary: { type: "string", description: "Fresh summary" } }, required: ["summary"] } } }));
      capture.advance();
    });

    let handoffContent: { [key: string]: unknown } | undefined;
    const result = await runAgentLoop({
      ...loopIdentity,
      client: capture.client,
      sessionId: "agent-session",
      systemPrompt: (attempt, profile) => stableSystemPrompt(`${attempt.model} profile ${profile.id}`),
      instruction: "work",
      executionCwd: "/scratch",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffContent = content; } },
      onEvent: () => {},
      tools: capture.surface,
      requestAudit: capture.requestAudit,
      // Nudge stage from turn ceil(5 * 0.8) = 4.
      maxLLMCalls: 5,
    });

    expect(result.kind).toBe("budget_exhausted");
    expect(handoffContent).toEqual({ summary: "capped" });
    expect(capture.requests).toHaveLength(7);
    expect(capture.admissions).toEqual([
      ...Array.from({ length: 6 }, () => ({ generation: 0, uses: 1 })),
      { generation: 1, uses: 1 },
    ]);
    const summaryRequests = capture.requests.slice(5).map(({ options }) => options);
    expect(summaryRequests.map(({ providerSessionKey }) => providerSessionKey)).toEqual(["loop-safety", "loop-safety"]);
    expect(summaryRequests.map(({ providerOptions }) => providerOptions?.openai?.text_verbosity)).toEqual(["low", "high"]);
    // The exhaustion step keeps the agent's whole tool list; only its dispatch narrows to handoff.
    const toolNames = capture.requests[0]!.options.tools.map(({ name }) => name);
    expect(toolNames).toContain("handoff");
    expect(summaryRequests.map((request) => request.tools.map(({ name }) => name))).toEqual([toolNames, toolNames]);
    // A swapped output contract validates the input but never changes the schema the model sees, so the cached prefix holds.
    const handoffSchema = (request: StreamOptions | undefined) => request?.tools.find(({ name }) => name === "handoff")?.input_schema;
    expect(handoffSchema(summaryRequests[1])).toEqual(handoffSchema(summaryRequests[0]));
    expect(JSON.stringify(summaryRequests[1]?.tools)).not.toContain("Fresh summary");
    expect(capture.audits.slice(5).map(({ interactionProfileId }) => interactionProfileId)).toEqual(["default", "default"]);
    expect(capture.audits.slice(5).map(({ systemPrompt }) => systemPrompt)).toEqual(["claude-opus-3 profile default", "gpt-6-luna profile default"]);
    expect(capture.gates.at(-1)).toEqual({ generation: 1, tool: "handoff" });
    expect(capture.audits[6]!.estimatedContextTokens - capture.audits[6]!.attemptStaticTokens).toBe(
      estimateConversationTokens(summaryRequests[1]!.messages, tokenCountingPolicy("gpt-6-luna", "openai")),
    );
    const capturedMessages = capture.requests.map(({ options }) => options.messages);

    // Turn 4's request carries turn 3's results: below the nudge stage, no trailer.
    expect(JSON.stringify(capturedMessages[3])).not.toContain("[budget:");
    // Turn 5's request carries turn 4's results with the budget trailer.
    expect(JSON.stringify(capturedMessages[4])).toContain("[budget: 1 of 5 turns remain");
    // The budget never refuses work before the cap (PI-AGENT-138): turn 5's bash call ran, and at the cap the
    // exhaustion notice alone tells the agent what runs.
    const exhaustRequest = JSON.stringify(capturedMessages[5]);
    expect(exhaustRequest).not.toContain("denied");
    expect(exhaustRequest).not.toContain("[budget: 0 of 5");
    expect(exhaustRequest).toContain("Only handoff runs now");
  });
});

describe("budget boundaries", () => {
  function buildToolTurns(n: number): Array<{ events: ProviderStreamEvent[] }> {
    const out: Array<{ events: ProviderStreamEvent[] }> = [];
    for (let i = 0; i < n; i++) {
      out.push({
        events: [
          { kind: "tool_use", toolCall: { id: `tc_${i}`, name: "noop_tool", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      });
    }
    return out;
  }

  test("an uncapped loop runs past 200 calls with no injected wrap-up message", async () => {
    const responses = buildToolTurns(201);
    responses.push({
      events: [
        { kind: "text_delta", text: "wrapping up", blockKey: "text" },
        { kind: "done", stopReason: "end_turn" },
      ],
    });
    const { client, capturedMessages } = makeCaptureClient(responses);

    const result = await runAgentLoop({
      ...loopIdentity,
      tools: testBaseTools(),
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "long task",
      executionCwd: "/scratch",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: () => {},
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(202);
    // No runtime-injected budget message anywhere in the final request: the
    // soft budget warning was removed after it pressured workers into
    // premature handoffs while its telemetry event had no consumer.
    const finalCall = capturedMessages[capturedMessages.length - 1]!;
    expect(JSON.stringify(finalCall)).not.toContain("LLM calls");
  });

});

