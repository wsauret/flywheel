import { describe, expect, it } from "bun:test";
import type { ModelInfo } from "../../../../../src/infra/providers/llm/models/models.js";
import { clampReasoningEffort } from "../../../../../src/infra/providers/llm/models/model-compat.js";
import { buildOpenAIParams } from "../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-helpers.js";
import { prepareOpenAIResponsesRequest } from "../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-responses.js";
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";

const baseInfo = {
  provider: "openai",
  family: "openai",
  id: "gpt-test",
  name: "GPT Test",
  openWeights: false,
  reasoning: true,
  toolCall: true,
  attachment: false,
  temperature: true,
  contextLimit: 200_000,
  outputLimit: 16_384,
  cost: { input: 1, output: 1 },
  pricing: { status: "unavailable", reason: "missing-rate-card" },
  modalities: { input: ["text"], output: ["text"] },
} satisfies ModelInfo;

function options(cacheRetention?: StreamOptions["cacheRetention"]): StreamOptions {
  return { messages: [], tools: [], systemPrompt: stableSystemPrompt(""), cacheRetention };
}

function params(effort: StreamOptions["reasoningEffort"], info: ModelInfo, accessProvider: "chatgpt" | "openai_api") {
  return buildOpenAIParams("gpt-test", [], [], accessProvider === "chatgpt", effort ?? "medium", info, options(), accessProvider);
}

describe("provider reasoning effort boundaries", () => {
  it("keeps minimal in provider metadata without adding it to user reasoning effort", () => {
    const info = { ...baseInfo, reasoningEfforts: ["none", "minimal", "low", "medium"] as const };
    expect(clampReasoningEffort("low", info, ["low", "medium", "high"])).toBe("low");
    expect(params("low", info, "openai_api").reasoning).toMatchObject({ effort: "low" });
  });

  it("maps user off to provider none and otherwise selects the lowest declared tier", () => {
    const info = { ...baseInfo, reasoningEfforts: ["none", "minimal", "medium", "high"] as const };
    expect(params("off", info, "openai_api").reasoning).toMatchObject({ effort: "none" });
    expect(params("low", info, "openai_api").reasoning).toMatchObject({ effort: "minimal" });
  });

  it("always requests encrypted reasoning for ChatGPT reasoning models", () => {
    const info = { ...baseInfo, reasoningEfforts: ["none", "minimal", "medium"] as const };
    expect(params("off", info, "chatgpt").include).toEqual(["reasoning.encrypted_content"]);
    expect(params("medium", info, "chatgpt").include).toEqual(["reasoning.encrypted_content"]);
  });

  it("maps saved Ultra to the highest available OpenAI effort on requests and replay", () => {
    const info = { ...baseInfo, id: "gpt-6.2-sol", reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] as const };
    expect(params("ultra", info, "chatgpt").reasoning).toMatchObject({ effort: "max" });
    expect(params("ultra", { ...info, reasoningEfforts: ["high", "ultra"] }, "openai_api").reasoning).toMatchObject({ effort: "high" });
    const answer = (reasoningEffort: "low" | "ultra") => ({
      kind: "assistant", content: "answer", accessProvider: "chatgpt", provider: "openai",
      api: "openai-responses", model: info.id, timestamp: 1, stopReason: "end_turn", reasoningEffort,
    } as const);
    const ask = { kind: "user", content: "question" } as const;
    const request = prepareOpenAIResponsesRequest({
      accessProvider: "chatgpt", model: info.id, info, isChatGPT: true,
      options: { ...options(), messages: [ask, answer("low"), ask, answer("ultra"), ask], reasoningEffort: "high" },
    });
    expect(request.params.input).toContainEqual({ type: "configuration_update", reasoning: { effort: "max" } });
  });

  it("sends prompt-cache options only to direct OpenAI models with positive cache-write cost", () => {
    const capable = { ...baseInfo, reasoning: false, cost: { ...baseInfo.cost, cacheWrite: 1 } };
    const incapable = { ...baseInfo, reasoning: false, cost: { ...baseInfo.cost, cacheWrite: 0 } };
    for (const cacheRetention of ["none", "1h", "in_memory", "24h"] as const) {
      const direct = buildOpenAIParams("gpt-test", [], [], false, "off", capable, options(cacheRetention), "openai_api");
      const chatgpt = buildOpenAIParams("gpt-test", [], [], true, "off", capable, options(cacheRetention), "chatgpt");
      const noWrite = buildOpenAIParams("gpt-test", [], [], false, "off", incapable, options(cacheRetention), "openai_api");
      // An uncached request opts out explicitly; a cached one asks for the provider default lifetime, so that the
      // response states it. A model that takes the options never gets the older retention policy field, which only an
      // older model on the API path gets. The ChatGPT backend rejects every cache field but the key.
      expect(direct.prompt_cache_options).toEqual(cacheRetention === "none" ? { mode: "explicit" } : { ttl: "30m" });
      expect(direct).not.toHaveProperty("prompt_cache_retention");
      expect(chatgpt).not.toHaveProperty("prompt_cache_options");
      expect(chatgpt).not.toHaveProperty("prompt_cache_retention");
      expect(chatgpt).not.toHaveProperty("prompt_cache_breakpoint");
      expect(noWrite).not.toHaveProperty("prompt_cache_options");
      expect(noWrite.prompt_cache_retention).toBe(cacheRetention === "in_memory" || cacheRetention === "24h" ? cacheRetention : undefined);
    }
  });
});
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
