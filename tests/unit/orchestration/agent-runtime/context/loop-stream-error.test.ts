import { describe, expect, test } from "bun:test";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { fromStreamError } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js";
import { ContentFilteredError, ContentRefusedError, LlmStreamError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type ProviderStreamEvent, type StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { asModelClient, ownHistoryTarget } from "../_model-client.js";
import { assemblyPinned, RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { compactInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { projectFolders } from "../../../../helpers/directories.js";


describe("agent loop stream_error recovery", () => {
  test("does not run a queued compaction after a failed checkpoint turn", async () => {
    let streamCalls = 0;
    let drainCalls = 0;
    const client: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "test-model",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
        streamCalls++;
        throw fromStreamError(new LlmStreamError("checkpoint failed", "overload"));
      },
      priceFor() {
        return { status: "unavailable", reason: "missing-rate-card" };
      },
    };

    await expect(runAgentLoop({
      client: asModelClient(client),
      tools: await assemblyPinned(new RequestToolMap()),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "failed-checkpoint", promptCacheKey: "failed-checkpoint",
      artifactScopeId: "failed-checkpoint",
      retrievalSessionId: "failed-checkpoint",
      onEvent: () => {},
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      inputSource: {
        drainPending: () => {
          drainCalls++;
          return drainCalls === 1 ? compactInput() : null;
        },
      },
    })).rejects.toMatchObject({ _tag: "ApiOverloaded" });

    expect(streamCalls).toBe(1);
  });

  test.each([
    { label: "typed content filter", policy: false, output: [{ kind: "text_delta", text: "partial", blockKey: "text" }] },
    { label: "policy stop during thinking", policy: true, output: [{ kind: "thinking_delta", text: "partial thought", blockKey: "thinking" }] },
    { label: "policy stop as a reasoning item opens", policy: true, output: [{ kind: "thinking_delta", text: "", blockKey: "thinking" }] },
    { label: "policy stop during tool input", policy: true, output: [
      { kind: "reasoning", id: "reasoning", encryptedContent: "cipher", blockKey: "thinking" },
      { kind: "tool_use", toolCall: { id: "kept", name: "read", input: { path: "kept" } } },
      { kind: "tool_input_start", toolUseId: "draft", name: "read" },
      { kind: "tool_input_delta", toolUseId: "draft", partialJson: '{"path":"draft argument' },
    ] },
  ] satisfies Array<{ label: string; policy: boolean; output: ProviderStreamEvent[] }>)("$label continues privately without repeating the declined action", async ({ policy, output }) => {
    const requests: ConversationMessage[][] = [];
    const events: string[] = [];
    const shown: string[] = [];
    const echoed: Array<string | object[]> = [];
    const providerMessage = "provider boilerplate";
    let executions = 0;
    const client: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
      contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      async *streamWithTools(request: StreamOptions): AsyncGenerator<ProviderStreamEvent> {
        requests.push([...request.messages]);
        if (requests.length === 1) {
          yield* output;
          throw normalizeProviderAttemptFailure(policy
            ? new ContentRefusedError("OpenAI", new Error(providerMessage), { reason: providerMessage, part: undefined, policy: "policy" })
            : new ContentFilteredError(providerMessage));
        }
        yield { kind: "text_delta", text: "done", blockKey: "text" };
        yield { kind: "done", stopReason: "end_turn" };
      },
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    };

    await expect(runAgentLoop({
      client: asModelClient(client),
      tools: await assemblyPinned(new RequestToolMap([["read", {
        name: "read", description: "Read", action: "file_read", isConcurrencySafe: true,
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        execute: async () => { executions++; return { content: "read", outcome: "ok" }; },
      }]])),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "content-filter", promptCacheKey: "content-filter",
      artifactScopeId: "content-filter",
      retrievalSessionId: "content-filter",
      onEvent: (event) => { events.push(event.kind); },
      onSystemMessage: (message) => { shown.push(message); },
      onUserMessage: (content) => { echoed.push(content); },
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
    })).resolves.toEqual({ kind: "completed" });

    expect(requests).toHaveLength(2);
    const next = requests[1]!;
    if (!policy) expect(next.some((message) => message.kind === "assistant" && JSON.stringify(message.content).includes("partial"))).toBe(true);
    const nudge = next.at(-1);
    expect(nudge).toMatchObject({ kind: "user", origin: "system" });
    expect(JSON.stringify(nudge)).toContain("permitted approach");
    if (output.some((event) => event.kind === "tool_input_start")) expect(JSON.stringify(nudge)).toContain("read");
    expect(JSON.stringify(next)).not.toContain("draft argument");
    expect(JSON.stringify(next)).not.toContain(providerMessage);
    expect(events).toContain("stream_abandoned");
    const completedCall = output.some((event) => event.kind === "tool_use");
    expect(events.filter((kind) => kind === "tool_use")).toHaveLength(completedCall ? 1 : 0);
    if (completedCall) expect(next.find((message) => message.kind === "toolResult" && message.toolUseId === "kept"))
      .toMatchObject({ kind: "toolResult", content: [{ type: "text", text: "read" }] });
    expect(executions).toBe(completedCall ? 1 : 0);
    expect(shown).toEqual([]);
    expect(echoed).toEqual(["work"]);
  });

  describe("content refusal substitution", () => {
    const PROVIDER_MESSAGE = "400 invalid_request_error: Could not process image";
    const REASON = "Could not process image";
    const image = { type: "image" as const, mediaType: "image/png", data: "aGVsbG8=" };
    const readCall = (id: string) => ({ type: "tool_use" as const, id, name: "read", registrationId: "read", input: { path: `${id}.png` } });
    type Refusal = { part?: { toolUseId: string; partIndex: number; kind: "text" | "image" } };

    /** Runs a resumed loop whose fake provider refuses, as an adapter does, while `refuse` returns a refusal, and
     *  otherwise answers "done". */
    async function runRefusingLoop(priorMessages: ConversationMessage[], refuse: (messages: readonly ConversationMessage[]) => Refusal | undefined) {
      const requests: ConversationMessage[][] = [];
      const appended: ConversationMessage[] = [];
      const shown: string[] = [];
      const client: LLMClient = { historyTarget: ownHistoryTarget,
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
        contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        toolPresentation: FUNCTION_TOOL_PRESENTATION,
        async *streamWithTools(request: StreamOptions): AsyncGenerator<ProviderStreamEvent> {
          requests.push([...request.messages]);
          const refusal = refuse(request.messages);
          if (refusal) {
            yield { kind: "provider_response_started" };
            throw normalizeProviderAttemptFailure(new ContentRefusedError("Anthropic", new Error(PROVIDER_MESSAGE), { reason: REASON, part: refusal.part, ...(refusal.part ? {} : { policy: "policy" }) }));
          }
          yield { kind: "text_delta", text: "done", blockKey: "text" };
          yield { kind: "done", stopReason: "end_turn" };
        },
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      };
      const run = runAgentLoop({
        client: asModelClient(client), tools: await assemblyPinned(new RequestToolMap([["read", {
          name: "read", description: "Read", action: "file_read", isConcurrencySafe: true,
          inputSchema: { type: "object", properties: {} }, execute: async () => ({ content: "unused", outcome: "ok" }),
        }]])),
        systemPrompt: stableSystemPrompt("test"), instruction: null,
        executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
        providerSessionKey: "content-refusal", promptCacheKey: "content-refusal", artifactScopeId: "content-refusal", retrievalSessionId: "content-refusal",
        onEvent: () => {},
        onSystemMessage: (message) => { shown.push(message); },
        persistence: { history: { append: (message) => { appended.push(message); } } },
        seed: { kind: "resume", priorMessages },
      });
      return { run, requests, appended, shown };
    }

    const firstImage = (messages: readonly ConversationMessage[]): Refusal | undefined => {
      for (const message of messages) {
        if (message.kind !== "toolResult") continue;
        const partIndex = message.content.findIndex((part) => part.type === "image");
        if (partIndex >= 0) return { part: { toolUseId: message.toolUseId, partIndex, kind: "image" } };
      }
      return undefined;
    };
    const decisions = (messages: readonly ConversationMessage[]) => messages.filter((message): message is Extract<ConversationMessage, { kind: "system" }> => message.kind === "system" && message.contentRepair !== undefined);
    const toolUseIds = (messages: readonly ConversationMessage[]) => messages.flatMap((message) =>
      message.kind === "assistant" && typeof message.content !== "string" ? message.content.flatMap((block) => block.type === "tool_use" ? [block.id] : []) : []);

    test("resumes an earlier withhold and privately records each new image refusal", async () => {
      const ids = Array.from({ length: 7 }, (_, index) => `call-${index}`);
      const { run, requests, appended, shown } = await runRefusingLoop([
        { kind: "user", content: "look at the screenshots" },
        { kind: "assistant", content: [readCall("earlier"), ...ids.map(readCall)] },
        { kind: "toolResult", toolUseId: "earlier", content: [image] },
        ...ids.map((id): ConversationMessage => ({ kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "(1920x1080)" }, image] })),
        { kind: "system", content: "[earlier withhold]", contentRepair: { kind: "withhold", toolUseId: "earlier", partIndex: 0, partKind: "image" } },
        { kind: "user", content: "Describe what the screenshots showed." },
      ], firstImage);

      await expect(run).resolves.toEqual({ kind: "completed" });

      expect(requests).toHaveLength(8);
      const withholds = decisions(appended);
      expect(withholds.map((decision) => decision.kind === "system" && decision.contentRepair)).toEqual(ids.map((id) => ({ kind: "withhold", toolUseId: id, partIndex: 1, partKind: "image" })));
      expect(shown).toEqual([]);
      const last = requests[7]!;
      expect(last.find((message) => message.kind === "toolResult" && message.toolUseId === "earlier")?.content).toEqual([{ type: "text", text: "[earlier withhold]" }]);
      expect(last.some((message) => message.kind === "toolResult" && message.content.some((part) => part.type === "image"))).toBe(false);
      for (const [index, id] of ids.entries()) {
        const result = last.find((message) => message.kind === "toolResult" && message.toolUseId === id);
        expect(result?.kind === "toolResult" && result.content[1]).toEqual({ type: "text", text: withholds[index]!.content });
      }
    });

    test("does not withhold a named part twice or remove unrelated calls", async () => {
      const { run, requests, appended } = await runRefusingLoop([
        { kind: "user", content: "look" },
        { kind: "assistant", content: [readCall("call-a"), readCall("call-b")] },
        { kind: "toolResult", toolUseId: "call-a", content: [{ type: "text", text: "(1x1)" }, image] },
        { kind: "toolResult", toolUseId: "call-b", content: [image] },
        { kind: "system", content: "[withheld]", contentRepair: { kind: "withhold", toolUseId: "call-a", partIndex: 1, partKind: "image" } },
      ], (messages) => toolUseIds(messages).length > 0 ? { part: { toolUseId: "call-a", partIndex: 1, kind: "image" } } : undefined);

      await expect(run).rejects.toMatchObject({ _tag: "ContentRefused" });

      expect(requests).toHaveLength(1);
      expect(decisions(appended)).toEqual([]);
    });

    test("a second pathless refusal after the removal ends the run with the provider's message", async () => {
      const { run, requests, appended } = await runRefusingLoop([
        { kind: "user", content: "look" },
        { kind: "assistant", content: [readCall("call-a")] },
        { kind: "toolResult", toolUseId: "call-a", content: [image] },
      ], () => ({}));

      await expect(run).rejects.toMatchObject({ _tag: "ContentRefused", message: PROVIDER_MESSAGE });

      expect(requests).toHaveLength(2);
      expect(toolUseIds(requests[1]!)).toEqual([]);
      expect(requests[1]!.some((message) => message.kind === "toolResult")).toBe(false);
      const [removal, ...rest] = decisions(appended);
      expect(rest).toEqual([]);
      expect(requests[1]!.some((message) => message.kind === "user" && message.origin === "system" && message.content === removal!.content)).toBe(true);
    });

    const removable: ConversationMessage[] = [
      { kind: "user", content: "look" },
      { kind: "assistant", content: [readCall("call-a")] },
      { kind: "toolResult", toolUseId: "call-a", content: [image] },
      { kind: "assistant", content: [readCall("call-b")] },
      { kind: "toolResult", toolUseId: "call-b", content: [{ type: "text", text: "listing" }] },
      { kind: "assistant", content: "I have the listing." },
      { kind: "user", content: "continue", origin: "human" },
    ];
    const locatedAfterPathless = (messages: readonly ConversationMessage[]): Refusal => toolUseIds(messages).includes("call-b") ? {} : { part: { toolUseId: "call-a", partIndex: 0, kind: "image" } };

    test("a marker-only refusal removes the latest tool exchange once and later withholds a newly located part", async () => {
      const { run, requests, appended } = await runRefusingLoop([...removable], (messages) =>
        toolUseIds(messages).includes("call-b") || firstImage(messages) ? locatedAfterPathless(messages) : undefined);

      await expect(run).resolves.toEqual({ kind: "completed" });

      expect(requests).toHaveLength(3);
      expect(decisions(appended).map((decision) => decision.contentRepair?.kind)).toEqual(["remove", "withhold"]);
      expect(toolUseIds(requests[2]!)).toEqual(["call-a"]);
      expect(firstImage(requests[2]!)).toBeUndefined();
    });

    test("a run resumed after a removal can still withhold a newly located part", async () => {
      const { run, requests, appended } = await runRefusingLoop([
        ...removable,
        { kind: "system", content: "[removed]", contentRepair: { kind: "remove", toolUseIds: ["call-b"] } },
      ], firstImage);

      await expect(run).resolves.toEqual({ kind: "completed" });

      expect(requests).toHaveLength(2);
      expect(decisions(appended)).toMatchObject([{ contentRepair: { kind: "withhold", toolUseId: "call-a" } }]);
    });

    test("a pathless refusal with no tool calls to remove ends the run at once", async () => {
      const { run, requests, appended } = await runRefusingLoop([
        { kind: "user", content: "look" },
        { kind: "assistant", content: "nothing to call" },
        { kind: "user", content: "again" },
      ], () => ({}));

      await expect(run).rejects.toMatchObject({ _tag: "ContentRefused", message: PROVIDER_MESSAGE });

      expect(requests).toHaveLength(1);
      expect(decisions(appended)).toEqual([]);
    });
  });
});
