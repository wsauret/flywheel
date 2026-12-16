import { describe, expect, test } from "bun:test";
import { wireClient } from "../../_wire-fixtures.js";
import type { ModelInfo } from "../../../../../../../src/infra/providers/llm/models/models.js";
import { createChatCompletionsAdapter } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions.js";


function modelInfo(id: string, reasoning = false): ModelInfo {
  return { provider: "openrouter", family: "chat-completions", id, name: id, reasoning, toolCall: true, attachment: false, temperature: true, contextLimit: 1000, outputLimit: 100, openWeights: false, cost: { input: 0, output: 0 }, pricing: { status: "unavailable", reason: "missing-rate-card" }, modalities: { input: ["text"], output: ["text"] } };
}

const finishChunk = {
  id: "chatcmpl_1",
  choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

describe("OpenRouter outbound wire model", () => {
  test.each([
    ["o3-mini", "openai/o3-mini", true, "developer"],
    ["o3-mini", "openai/o3-mini", false, "system"],
    ["claude-opus-4-8", "anthropic/claude-opus-4.8", true, "system"],
  ] as const)("sends %s as %s with reasoning=%s and the %s prompt role", async (model, wireModelId, reasoning, role) => {
    const requests: unknown[] = [];
    const client = wireClient([finishChunk], (params) => { requests.push(params); });
    const adapter = await createChatCompletionsAdapter(client, model, modelInfo(model, reasoning), {
      accessProvider: "openrouter", wireModelId,
    });

    for await (const _event of adapter.streamWithTools({ messages: [], tools: [], systemPrompt: stableSystemPrompt("instructions") })) { /* drain */ }

    expect(requests).toMatchObject([{ model: wireModelId, messages: [{ role }] }]);
    expect(adapter.model).toBe(model);
  });

  test("non-OpenRouter access providers send the model unchanged", async () => {
    const models: unknown[] = [];
    const client = wireClient([finishChunk], (params) => { models.push(params.model); });
    const adapter = await createChatCompletionsAdapter(client, "gpt-5.5", modelInfo("gpt-5.5"), {
      accessProvider: "github_copilot",
    });
    for await (const _event of adapter.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("") })) { /* drain */ }
    expect(models).toEqual(["gpt-5.5"]);
  });
});
import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
