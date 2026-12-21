import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { Redacted } from "effect";
import type { AccessProviderId } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { providerModelInfo } from "../../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { createAnthropicAdapter, operationsFromAnthropicClient } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic.js";
import { streamAssistantTurn } from "../../../../../../src/orchestration/agent-runtime/loop/turn/assistant-turn-stream.js";
import type { ModelClient, ProviderStreamEvent } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ProviderRequestAuditWriter } from "../../../../../../src/orchestration/agent-runtime/llm/provider-request-audit.js";
import { DEFAULT_MODEL_INTERACTION_PROFILE } from "../../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import { chain, fakeAvailability, fakeClient, textDelta } from "../_provider-chain-harness.js";
import { wireResponse } from "../_wire-fixtures.js";

function recordingAudit() {
  const requests: Array<{ requestId: string; accessProvider: AccessProviderId }> = [];
  const responses: Array<{ requestId: string; outcome: string; tag: string | undefined }> = [];
  const requestAudit: ProviderRequestAuditWriter = {
    recordRequest(input) {
      const requestId = input.requestId;
      requests.push({ requestId, accessProvider: input.attribution.accessProvider });
      return { requestId, turn: input.turn };
    },
    recordResponse(handle, input) {
      responses.push({ requestId: handle.requestId, outcome: input.outcome, tag: input.error?.tag });
    },
    recordUsage() {},
    recordStreamStarted() {},
    recordStreamEvent() {},
    recordStreamCompleted() {},
  };
  return { requestAudit, requests, responses };
}

function runTurn(client: ModelClient, requestAudit: ProviderRequestAuditWriter, messages: ConversationMessage[] = []): ReturnType<typeof streamAssistantTurn> {
  return streamAssistantTurn({
    client,
    executionCwd: "/scratch",
    interactionProfile: DEFAULT_MODEL_INTERACTION_PROFILE,
    messages,
    tools: [],
    systemPrompt: stableSystemPrompt("s"),
    reasoningEffort: undefined,
    signal: undefined,
    cacheRetention: "1h",
    providerSessionKey: undefined, promptCacheKey: undefined,
    providerOptions: undefined,
    requestAudit,
    staleMasking: undefined,
    turn: 1,
    messageCount: messages.length,
    estimatedContextTokens: 0,
    onEvent: () => {},
  });
}

function doneStream(text: string): () => AsyncGenerator<ProviderStreamEvent> {
  return async function* () {
    yield textDelta(text);
    yield { kind: "done", stopReason: "end_turn" };
  };
}

describe("per-attempt audit attribution", () => {
  test.each(["recover", "repeat", "after output", "no replay"] as const)("a thinking prefix mismatch gives only an unanswered replay one audited continuation: %s", async (scenario) => {
    const model = "claude-opus-4-8";
    const info = providerModelInfo({ provider: "anthropic", id: model, reasoning: true });
    const origin = { accessProvider: "anthropic_api", api: "anthropic-messages", provider: "anthropic", model: scenario === "no replay" ? "another" : model } as const;
    const history = [
      { kind: "user", content: "What did you find?" },
      { kind: "assistant", ...origin, content: [
        { type: "thinking", thinking: "[Reasoning redacted]", signature: "opaque", redacted: true },
        { type: "text", text: "Two files." },
      ] },
      { kind: "user", content: "Read both." },
      { kind: "assistant", accessProvider: "openai_api", api: "openai-responses", provider: "openai", model: "gpt-5", content: [
        { type: "reasoning", id: "rs_1", encrypted_content: "foreign" },
        { type: "tool_use", id: "first", name: "read", input: { path: "a" } },
      ] },
      { kind: "toolResult", toolUseId: "first", content: [{ type: "text", text: "masked" }] },
      { kind: "assistant", ...origin, content: [
        { type: "thinking", thinking: "private", signature: "sig" },
        { type: "thinking", thinking: "Checking b.", signature: "progress", presentation: "progress" },
        { type: "tool_use", id: "second", name: "read", input: { path: "b" } },
      ] },
      { kind: "toolResult", toolUseId: "second", content: [{ type: "text", text: "answer" }] },
    ] satisfies [ConversationMessage, ...ConversationMessage[]];
    const before = structuredClone(history);
    const requests: Parameters<ProviderRequestAuditWriter["recordRequest"]>[0][] = [];
    const audit = recordingAudit();
    const wire: string[] = [];
    const error = { type: "error", error: { type: "invalid_request_error", message: "messages.5.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation." } };
    const sdk = new Anthropic({ apiKey: "test-key", maxRetries: 0, fetch: async (_url, init) => {
      wire.push(String(init?.body));
      if (scenario === "after output") return wireResponse([
        { type: "message_start", message: { id: "partial" } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello." } },
        error,
      ]);
      if (wire.length === 1 || scenario === "repeat") return Response.json(error, { status: 400 });
      return wireResponse([{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }]);
    } });
    const client = chain({
      candidates: ["anthropic_api"], family: "anthropic", model, availability: fakeAvailability({}).availability,
      build: async () => createAnthropicAdapter(Redacted.make("key"), model, info, { operations: operationsFromAnthropicClient(sdk) }),
    });
    const result = await runTurn(client, {
      ...audit.requestAudit,
      recordRequest(input) { requests.push(input); return audit.requestAudit.recordRequest(input); },
    }, history);
    const count = scenario === "repeat" || scenario === "recover" ? 2 : 1;
    expect(wire).toHaveLength(count);
    expect(new Set(requests.map((request) => request.requestId)).size).toBe(count);
    expect(audit.responses.map(({ requestId }) => requestId)).toEqual(requests.map(({ requestId }) => requestId));
    expect(result.outcome).toMatchObject(scenario === "recover" ? { kind: "ok" } : { kind: "stream_error", error: { _tag: "ApiError" } });
    expect(history).toEqual(before);
    if (count === 1) return;
    expect(wire[0]).toContain("private");
    expect(wire[0]).toContain("opaque");
    expect(wire[0]).toContain("drop_block");
    expect(wire[1]).not.toContain("drop_block");
    expect(wire[1]).not.toContain("opaque");
    expect(wire[1]).not.toContain("private");
    expect(wire[1]).not.toContain("foreign");
    expect(wire[1]).toContain("Checking b.");
    expect(wire[1]).toContain("answer");
    expect(requests[1]?.historyLowering?.edits).toEqual([
      { at: 1, block: 0, reason: "thinking-prefix-mismatch" },
      { at: 3, block: 0, reason: "foreign-deliberation" },
      { at: 5, block: 0, reason: "thinking-prefix-mismatch" },
      { at: 5, block: 1, reason: "progress-as-text" },
    ]);
    expect(requests[1]?.messages).toEqual([
      history[0], { ...history[1], content: [{ type: "text", text: "Two files." }] }, history[2],
      { ...history[3], content: [{ type: "tool_use", id: "first", name: "read", input: { path: "a" } }] }, history[4],
      { ...history[5], content: [{ type: "text", text: "Checking b." }, { type: "tool_use", id: "second", name: "read", input: { path: "b" } }] }, history[6],
    ]);
  });

  test("a candidate the account cannot pay for costs the request no record: only the provider that sends it gets one", async () => {
    const audit = recordingAudit();
    const now = Date.now();
    const client = chain({
      build: async (provider) => fakeClient(provider, doneStream(provider)),
      availability: fakeAvailability({
        chatGpt: { exhaustedAtMs: now, resetsAtMs: now + 60_000, hold: { kind: "usage_limit", stated: true } },
      }).availability,
    });
    const result = await runTurn(client, audit.requestAudit);
    if ("turn" in result) throw new Error("expected a completed assistant turn");

    expect(result.outcome).toEqual({ kind: "ok", stopReason: "end_turn" });
    expect(audit.requests).toEqual([{ requestId: expect.any(String), accessProvider: "openai_api" }]);
    expect(audit.responses).toEqual([{ requestId: audit.requests[0]!.requestId, outcome: "ok", tag: undefined }]);
  });
});
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
