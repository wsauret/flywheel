import { describe, expect, it, spyOn } from "bun:test";
import { Redacted } from "effect";
import OpenAI from "openai";
import * as transport from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/transport.js";
import { createOpenAIAdapter } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai.js";
import { collectStreamEvents, REASONING_INFO } from "./_openai-chatgpt-adapter-fixtures.js";
import { wireResponse } from "../../_wire-fixtures.js";
import { buildWebSocketHeaders } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/request.js";
import { buildOpenAIParams } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-helpers.js";
import { openAISessionAffinityHeaders } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-prompt-cache.js";
import type { StreamOptions } from "../../../../../../../src/orchestration/agent-runtime/llm/types.js";

function streamOptions(overrides: Partial<StreamOptions>): StreamOptions {
  return { messages: [], tools: [], systemPrompt: stableSystemPrompt(""), ...overrides };
}

describe("openAISessionAffinityHeaders", () => {
  it("uses the first 64 code points of the identity for every ChatGPT header without a cache group", () => {
    const identity = "k".repeat(63) + "\u{10400}";
    const headers = openAISessionAffinityHeaders(streamOptions({ providerSessionKey: identity + "tail" }), true);
    expect(headers).toEqual({ "session-id": identity, session_id: identity, "x-client-request-id": identity });
  });

  it("omits sessionless headers", () => {
    expect(openAISessionAffinityHeaders(streamOptions({}), true)).toEqual({});
    expect(openAISessionAffinityHeaders(streamOptions({ cacheRetention: "none" }), false)).toEqual({});
  });
});

describe("prompt-cache key and session identity", () => {
  it("sends the request's cache group as the prompt-cache key and the runner's identity in the headers", () => {
    const options = streamOptions({ providerSessionKey: "subagent-conversation", promptCacheKey: "tree-root", cacheRetention: "1h" });
    const params = buildOpenAIParams("gpt-5.4", [], [], false, "medium", { ...REASONING_INFO, reasoning: false }, options, "openai_api");
    expect(params.prompt_cache_key).toBe("tree-root");
    expect(openAISessionAffinityHeaders(options, false)).toEqual({ session_id: "subagent-conversation", "x-client-request-id": "subagent-conversation" });
  });

  // ChatGPT groups its prompt cache by the session header and ignores the body key, so the
  // header carries the tree's cache group; the request id keeps the conversation identity.
  it("sends the cache group and request identity through the ChatGPT WebSocket handshake", async () => {
    const options = streamOptions({ providerSessionKey: "subagent-conversation", promptCacheKey: "tree-root", cacheRetention: "1h" });
    const params = buildOpenAIParams("gpt-5.4", [], [], true, "medium", { ...REASONING_INFO, reasoning: false }, options, "chatgpt");
    expect(params.prompt_cache_key).toBe("tree-root");
    const affinity = openAISessionAffinityHeaders(options, true);
    expect(affinity).toEqual({ "session-id": "tree-root", session_id: "tree-root", "x-client-request-id": "subagent-conversation" });
    const headers = await buildWebSocketHeaders("acct-123", Redacted.make("token"), affinity);
    expect(headers.get("session-id")).toBe("tree-root");
    expect(headers.get("session_id")).toBe("tree-root");
    expect(headers.get("x-client-request-id")).toBe("subagent-conversation");
  });
});

describe("cache-disabled session-backed requests", () => {
  it("omits prompt-cache keys and retention without dropping OpenAI API identity", () => {
    const options = streamOptions({ providerSessionKey: "compaction-session", promptCacheKey: "tree-root", cacheRetention: "none", reasoningEffort: "max" });
    const params = buildOpenAIParams("gpt-5.4", [], [], false, "max", { ...REASONING_INFO, reasoning: false }, options, "openai_api");
    expect(params).not.toHaveProperty("prompt_cache_key");
    expect(params).not.toHaveProperty("prompt_cache_retention");
    expect(params).not.toHaveProperty("previous_response_id");
    expect(openAISessionAffinityHeaders(options, false)).toMatchObject({ session_id: "compaction-session", "x-client-request-id": "compaction-session" });
  });

  it("passes compaction identity to WebSocket selection and SSE fallback", async () => {
    const selectTransport = spyOn(transport, "tryChatGptAdapterTransport").mockResolvedValue(null);
    const requests: Request[] = [];
    const fetch = spyOn(OpenAI.prototype, "fetchWithTimeout").mockImplementation(async (input, init) => {
      requests.push(new Request(input, init));
      return wireResponse([{ type: "response.completed", response: { id: "resp-1", status: "completed", output: [] } }]);
    });
    try {
      const client = await createOpenAIAdapter({
        kind: "chatgpt", accessToken: Redacted.make("test-access"), refreshToken: Redacted.make("test-refresh"),
        expiresAtMs: Date.now() + 3_600_000,
      }, "gpt-5.4", REASONING_INFO);
      await collectStreamEvents(client, { providerSessionKey: "compaction-session", promptCacheKey: "tree-root", cacheRetention: "none", reasoningEffort: "max" });
      expect(selectTransport.mock.calls[0]?.[0]).toMatchObject({ providerSessionKey: "compaction-session", promptCacheKey: "tree-root", cacheRetention: "none" });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers.get("session-id")).toBe("compaction-session");
      expect(requests[0]?.headers.get("session_id")).toBe("compaction-session");
      expect(requests[0]?.headers.get("x-client-request-id")).toBe("compaction-session");
      const body = await requests[0]?.json();
      expect(body).not.toHaveProperty("prompt_cache_key");
      expect(body).not.toHaveProperty("prompt_cache_retention");
      expect(body).not.toHaveProperty("previous_response_id");
    } finally {
      selectTransport.mockRestore();
      fetch.mockRestore();
    }
  });
});

import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
