/**
 * Chat-completions request assembly for OpenRouter and Copilot.
 *
 * OpenRouter needs the Anthropic cache_control markers for anthropic/ models
 * (as the upstream adapter sends them), a nested reasoning
 * object with an explicit off (`:784-793`), and `tools: []` when the history
 * carries tool traffic (`:730-733`). Usage reads the cache-write and
 * reasoning-token fields (`:1326-1362`), and an unexpected finish_reason
 * throws instead of finalizing a broken turn as success (`:1364-1388`).
 */

import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import type { ModelInfo } from "../../../../../../../src/infra/providers/llm/models/models.js";
import { createChatCompletionsAdapter } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions.js";
import { openRouterReportedChargeUsd } from "../../../../../../../src/orchestration/modules/provider-openrouter/usage-charge.js";

/** The provider module passes the wire id it resolved from its catalog; the
 *  adapter never folds one itself. */
const OPENROUTER = { accessProvider: "openrouter", wireModelId: "anthropic/claude-opus-4.8", reportedChargeUsd: openRouterReportedChargeUsd } as const;
import type { LLMClient, ProviderStreamEvent, StreamOptions } from "../../../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { ProviderAttemptFailure } from "../../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { LlmStreamError } from "../../../../../../../src/orchestration/agent-runtime/llm/errors.js";

interface UnknownRecord { [key: string]: unknown }
import { wireClient, wireResponse } from "../../_wire-fixtures.js";
import { Redacted } from "effect";
import { providerModelInfo } from "../../../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import type { AccessProviderBuild } from "../../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { openrouterModule } from "../../../../../../../src/orchestration/modules/provider-openrouter/module.js";
import { fakeAvailability } from "../../_provider-chain-harness.js";
import { testProviderSessionLifetime } from "../../../../../../helpers/provider-authority.js";

const REASONING_INFO: ModelInfo = {
  provider: "openrouter",
  family: "anthropic",
  id: "claude-opus-4-8",
  name: "Claude Opus 4.8",
  reasoning: true,
  toolCall: true,
  attachment: false,
  temperature: true,
  openWeights: false,
  cost: { input: 0, output: 0 },
  pricing: { status: "unavailable", reason: "missing-rate-card" },
  modalities: { input: ["text"], output: ["text"] },
  contextLimit: 200_000,
  outputLimit: 64_000,
};

interface Capture { params?: UnknownRecord; invocationOrder?: string[]; iteratorError?: Error }

function capturingClient(capture: Capture, chunks: Array<UnknownRecord>): OpenAI {
  return wireClient(chunks, (params) => {
    capture.invocationOrder?.push("sdk");
    capture.params = params;
  }, capture.iteratorError);
}

const FINISH_CHUNK = {
  id: "chatcmpl_1",
  choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 10 },
};

async function drain(
  client: LLMClient,
  overrides: Partial<StreamOptions> = {},
): Promise<{ events: ProviderStreamEvent[]; error: Error | undefined }> {
  const events: ProviderStreamEvent[] = [];
  try {
    for await (const event of client.streamWithTools({
      messages: [{ kind: "user", content: "hi" }],
      tools: [],
      systemPrompt: stableSystemPrompt("sys"),
      ...overrides,
    })) {
      events.push(event);
    }
    return { events, error: undefined };
  } catch (error) {
    return { events, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

async function drainRequest(client: LLMClient, requests: UnknownRecord[], overrides: Partial<StreamOptions>): Promise<UnknownRecord> {
  expect((await drain(client, overrides)).error).toBeUndefined();
  const count = requests.length;
  const request = requests.shift();
  if (request === undefined || count !== 1) throw new Error(`Expected one SDK request, got ${count}`);
  return request;
}

test("OpenAI Completions settles dispatch before SDK invocation and rejection prevents invocation", async () => {
  const capture: Capture = { invocationOrder: [] };
  const adapter = await createChatCompletionsAdapter(capturingClient(capture, [FINISH_CHUNK]), "claude-opus-4-8", REASONING_INFO, OPENROUTER);

  await drain(adapter, { onDispatch: async () => { capture.invocationOrder?.push("settled"); } });
  expect(capture.invocationOrder).toEqual(["settled", "sdk"]);

  capture.invocationOrder = [];
  const result = await drain(adapter, { onDispatch: async () => { throw new Error("dispatch rejected"); } });
  expect(result.error?.message).toBe("dispatch rejected");
  expect(capture.invocationOrder).toEqual([]);
});

test("Copilot projects apply_patch through the chat-completions function presenter and wire serializer", async () => {
  const capture: Capture = {};
  const adapter = await createChatCompletionsAdapter(
    capturingClient(capture, [FINISH_CHUNK]),
    "claude-opus-4-8",
    REASONING_INFO,
    { accessProvider: "github_copilot" },
  );
  const applyPatch = {
    name: "apply_patch",
    description: "A FREEFORM tool",
    input_schema: { type: "object", properties: { input: { type: "string" } } },
    wire: { kind: "custom" as const, grammar: { syntax: "lark" as const, definition: "start: \"*** Begin Patch\"" }, functionDescription: "Put the patch in the input string" },
  };

  expect(adapter.toolPresentation.present(applyPatch)).toEqual({ kind: "function", description: "Put the patch in the input string", inputFormat: applyPatch.input_schema });
  await drain(adapter, { tools: [applyPatch] });
  expect(capture.params?.tools).toEqual([expect.objectContaining({
    type: "function",
    function: { name: "apply_patch", description: "Put the patch in the input string", parameters: applyPatch.input_schema },
  })]);
});

describe("OpenRouter anthropic cache_control", () => {
  test.each(["1h", "5m"] as const)("marks the prompt, last tool and last message for anthropic/ models with lifetime %s", async (cacheRetention) => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    await drain(adapter, {
      tools: [
        { name: "list", description: "list files", input_schema: { type: "object" } },
        { name: "read", description: "read a file", input_schema: { type: "object" } },
      ],
      cacheRetention,
    });

    const marker = cacheRetention === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    expect(capture.params?.messages).toEqual([
      { role: "system", content: [{ type: "text", text: "sys", cache_control: marker }] },
      { role: "user", content: [{ type: "text", text: "hi", cache_control: marker }] },
    ]);
    expect(capture.params?.tools).toEqual([
      { type: "function", function: expect.objectContaining({ name: "list" }) },
      { type: "function", function: expect.objectContaining({ name: "read" }), cache_control: marker },
    ]);
  });

  test("sends no markers for a non-anthropic OpenRouter model", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "gemini-3.5-flash",
      { ...REASONING_INFO, id: "gemini-3.5-flash" },
      { ...OPENROUTER, wireModelId: "google/gemini-3.5-flash" },
    );

    await drain(adapter);

    expect(JSON.stringify(capture.params)).not.toContain("cache_control");
  });

  test("sends no markers when caching is disabled", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    await drain(adapter, { cacheRetention: "none" });

    expect(JSON.stringify(capture.params)).not.toContain("cache_control");
  });
});

describe("OpenRouter reasoning params", () => {
  test("switches nested reasoning from high to explicit off for default-on mirrors", async () => {
    const requests: UnknownRecord[] = [];
    const adapter = await createChatCompletionsAdapter(
      wireClient([FINISH_CHUNK], (body) => { requests.push(body); }),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const high = await drainRequest(adapter, requests, { reasoningEffort: "high" });
    expect(high.reasoning).toEqual({ effort: "high" });
    expect(high.reasoning_effort).toBeUndefined();

    const off = await drainRequest(adapter, requests, { reasoningEffort: "off" });
    expect(off.reasoning).toEqual({ effort: "none" });
  });

  test("omits reasoning entirely for an always-thinking model", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "claude-fable-5",
      { ...REASONING_INFO, id: "claude-fable-5" },
      { ...OPENROUTER, wireModelId: "anthropic/claude-fable-5" },
    );

    await drain(adapter, { reasoningEffort: "off" });

    expect(capture.params).toBeDefined();
    expect(capture.params).not.toHaveProperty("reasoning");
  });

  test("non-OpenRouter endpoints keep the flat reasoning_effort field", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "gpt-5.5",
      { ...REASONING_INFO, provider: "openai", id: "gpt-5.5" },
      { accessProvider: "openai_api" },
    );

    await drain(adapter, { reasoningEffort: "high" });

    expect(capture.params?.reasoning_effort).toBe("high");
    expect(capture.params?.reasoning).toBeUndefined();
  });

  test("a model that declares its tiers gets the nearest declared tier, so max stays max", async () => {
    const deepseek = { ...REASONING_INFO, provider: "opencode-go", id: "deepseek-v4.1-flash", reasoningEfforts: ["low", "high", "max"] } as const;
    const requests: UnknownRecord[] = [];
    const adapter = await createChatCompletionsAdapter(
      wireClient([FINISH_CHUNK], (body) => { requests.push(body); }),
      "deepseek-v4.1-flash",
      deepseek,
      { accessProvider: "opencode_go" },
    );
    const sent = async (reasoningEffort: "max" | "ultra" | "xhigh") => {
      const request = await drainRequest(adapter, requests, { reasoningEffort });
      return request.reasoning_effort;
    };

    expect(await sent("max")).toBe("max");
    expect(await sent("ultra")).toBe("max");
    // A tie rounds down, as on the Responses path.
    expect(await sent("xhigh")).toBe("high");
  });

  test.each([
    { label: "OMP Pass states off for a model that declares none", accessProvider: "omp_pass", reasoningEfforts: ["none", "low", "high", "max"], off: "none" },
    { label: "OMP Pass omits off for a model that always reasons", accessProvider: "omp_pass", reasoningEfforts: ["low", "high"], off: undefined },
    { label: "Fireworks Nexus states off for a model that declares none", accessProvider: "fireworks_nexus", reasoningEfforts: ["none", "low", "high", "max"], off: "none" },
    { label: "another flat endpoint omits off although the model declares none", accessProvider: "opencode_go", reasoningEfforts: ["none", "low", "high", "max"], off: undefined },
  ] as const)("$label", async ({ accessProvider, reasoningEfforts, off }) => {
    const requests: UnknownRecord[] = [];
    const adapter = await createChatCompletionsAdapter(
      wireClient([FINISH_CHUNK], (body) => { requests.push(body); }),
      "deepseek-v4.1-flash",
      { ...REASONING_INFO, id: "deepseek-v4.1-flash", reasoningEfforts },
      { accessProvider },
    );

    expect((await drainRequest(adapter, requests, { reasoningEffort: "off" })).reasoning_effort).toBe(off);
    expect((await drainRequest(adapter, requests, { reasoningEffort: "high" })).reasoning_effort).toBe("high");
  });
});

describe("DeepSeek thinking params", () => {
  const deepseek = { ...REASONING_INFO, provider: "deepseek", id: "deepseek-v4-pro", reasoningEfforts: ["low", "high", "max"] } as const;
  const sent = async (overrides: Partial<StreamOptions>) => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(capturingClient(capture, [FINISH_CHUNK]), "deepseek-v4-pro", deepseek, { accessProvider: "deepseek" });
    await drain(adapter, overrides);
    return capture.params;
  };
  const record = { name: "record", description: "Record a number", input_schema: { type: "object" } };

  test("automatic tool choice keeps thinking enabled at the nearest declared tier", async () => {
    const params = await sent({ reasoningEffort: "medium", tools: [record] });
    expect(params?.thinking).toEqual({ type: "enabled" });
    expect(params?.reasoning_effort).toBe("low");
    expect(params?.tool_choice).toBe("auto");
  });

  test("effort off sends an explicit disable, because DeepSeek thinks by default", async () => {
    const params = await sent({ reasoningEffort: "off" });
    expect(params?.thinking).toEqual({ type: "disabled" });
    expect(params?.reasoning_effort).toBeUndefined();
  });

  test.each([
    ["a named tool", { type: "tool", name: "record" } as const],
    ["any tool", "any" as const],
  ])("forcing %s disables thinking whatever the effort", async (_label, toolChoice) => {
    const params = await sent({ reasoningEffort: "low", tools: [record], toolChoice });
    expect(params?.thinking).toEqual({ type: "disabled" });
    expect(params?.reasoning_effort).toBeUndefined();
  });

  test("sends the output cap as max_tokens", async () => {
    const params = await sent({ outputTokenLimit: 1_500 });
    expect(params?.max_tokens).toBe(1_500);
    expect(params?.max_completion_tokens).toBeUndefined();
  });
});

describe("OpenRouter provider routing", () => {
  const routing = {
    allow_fallbacks: true,
    data_collection: "deny" as const,
    order: ["Anthropic"],
    sort: { by: "price", partition: null },
    max_price: { prompt: "1", completion: 2 },
    preferred_min_throughput: { p90: 20 },
    preferred_max_latency: 500,
  };

  test("maps routing to the provider field and omits tools without tool traffic", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]), "claude-opus-4-8", REASONING_INFO,
      OPENROUTER,
    );

    await drain(adapter, { providerOptions: { openrouter: routing } });

    expect(capture.params?.provider).toEqual(routing);
    expect(capture.params?.tools).toBeUndefined();
  });

  test("does not map OpenRouter routing for another access provider", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]), "gpt-5.5",
      { ...REASONING_INFO, provider: "openai", id: "gpt-5.5" },
      { accessProvider: "openai_api" },
    );

    await drain(adapter, { providerOptions: { openrouter: routing } });

    expect(capture.params?.provider).toBeUndefined();
  });

  test("transmits the provider-owned output cap used by admission", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]), "claude-opus-4-8", REASONING_INFO,
      { ...OPENROUTER, providerOutputCap: 12_345 },
    );

    await drain(adapter);

    expect(capture.params?.max_completion_tokens).toBe(12_345);
  });
});

describe("chat-completions request invariants", () => {
  test("sends tools:[] when history carries tool traffic but no tools are offered", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [FINISH_CHUNK]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );
    const messages: ConversationMessage[] = [
      { kind: "user", content: "go" },
      { kind: "assistant", content: [{ type: "tool_use", id: "c1", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "c1", content: [{ type: "text", text: "ok" }] },
    ];

    await drain(adapter, { messages });

    expect(capture.params?.tools).toEqual([]);
  });
});

describe("chat-completions usage and finish reasons", () => {
  test("normalizes an iterator failure at the provider attempt boundary", async () => {
    const capture: Capture = { iteratorError: new Error("socket hang up") };
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, []),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events, error } = await drain(adapter);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    if (!(error instanceof ProviderAttemptFailure)) throw new TypeError("expected ProviderAttemptFailure");
    expect(error.failure._tag).toBe("TransientNetworkFailure");
    expect(error.cause).toBe(capture.iteratorError);
    expect(events.filter((event) => event.kind === "usage")).toHaveLength(0);
  });

  test("reports cache writes and reasoning tokens without inventing a missing charge", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [{
        id: "chatcmpl_1",
        choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 },
          completion_tokens_details: { reasoning_tokens: 40 },
        },
      }]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events } = await drain(adapter);

    const usage = events.find((event) => event.kind === "usage");
    expect(usage).not.toHaveProperty("reportedChargeUsd");
    expect(usage).toMatchObject({
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 200,
      cacheCreateTokens: 300,
      reasoningTokens: 40,
    });
  });

  test.each([
    { label: "the charge the response reports", usage: { cost: 0.0012, is_byok: false, cost_details: { upstream_inference_cost: 0.0011 } }, reportedChargeUsd: 0.0012 },
    { label: "the fee plus the upstream cost when the request used the account's own provider key", usage: { cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } }, reportedChargeUsd: 0.0021 },
    { label: "a charge of zero for a request that cost nothing", usage: { cost: 0, is_byok: false }, reportedChargeUsd: 0 },
  ])("the usage event carries $label", async ({ usage, reportedChargeUsd }) => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [{ ...FINISH_CHUNK, usage: { ...FINISH_CHUNK.usage, ...usage } }]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events } = await drain(adapter);

    const usageEvent = events.find((event) => event.kind === "usage");
    if (usageEvent?.kind !== "usage") throw new Error("expected a usage event");
    expect(usageEvent.reportedChargeUsd).toBeCloseTo(reportedChargeUsd, 12);
  });

  test("finish_reason length is an output overflow, not a completed max_tokens turn", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [
        { id: "c", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_cut", function: { name: "write", arguments: "{\"path\":\"a.ts\",\"content\":\"cut" } }] }, finish_reason: null }] },
        { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
      ]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events, error } = await drain(adapter);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    if (!(error instanceof ProviderAttemptFailure)) throw new TypeError("expected ProviderAttemptFailure");
    expect(error.failure._tag).toBe("OutputOverflowFailure");
    // The cut call is still observed, but refused: its input is empty and
    // carries the parse error the dispatcher answers with.
    const toolUse = events.find((event) => event.kind === "tool_use");
    expect(toolUse).toMatchObject({ toolCall: { providerCallId: "call_cut", input: {} } });
    expect(toolUse && "toolCall" in toolUse ? toolUse.toolCall.inputParseError : undefined).toContain("incomplete JSON");
    expect(events.some((event) => event.kind === "done")).toBe(false);
  });

  test("an unexpected finish_reason throws instead of finalizing as end_turn", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [{
        id: "chatcmpl_1",
        choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        usage: { prompt_tokens: 1, completion_tokens: 0 },
      }]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events, error } = await drain(adapter);

    expect(error?.message).toContain("unexpected finish_reason");
    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    if (!(error instanceof ProviderAttemptFailure)) throw new TypeError("expected ProviderAttemptFailure");
    expect(error.cause).toBeInstanceOf(LlmStreamError);
    expect(events.some((event) => event.kind === "done")).toBe(false);
  });
});

describe("chat-completions tool-call delta assembly", () => {
  test("assembles a tool call from deltas that carry no index", async () => {
    const capture: Capture = {};
    const adapter = await createChatCompletionsAdapter(
      capturingClient(capture, [
        { id: "c", choices: [{ index: 0, delta: { tool_calls: [{ id: "call_x", function: { name: "read", arguments: "{}" } }] }, finish_reason: null }] },
        { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
      ]),
      "claude-opus-4-8",
      REASONING_INFO,
      OPENROUTER,
    );

    const { events, error } = await drain(adapter);

    expect(error).toBeUndefined();
    expect(events.filter((event) => event.kind === "tool_use")).toHaveLength(1);
    expect(events.find((event) => event.kind === "tool_use")).toMatchObject({ toolCall: { providerCallId: "call_x", name: "read" } });
  });
});
import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { projectFolders } from "../../../../../../helpers/directories.js";

test("the OpenRouter module sends each request with the output cap of that request's own live listing over one connection", async () => {
  const metadata = providerModelInfo({ provider: "openai", id: "gpt-6.1-sol", contextLimit: 400_000, outputLimit: 64_000 });
  const candidate = { kind: "singleton", providerId: "openrouter", spendMode: "aggregator" } as const;
  const listed = (cap: number) => ({ candidate, wireModelId: `openai/${metadata.id}`, dataUse: "standard", resolvedModelMetadata: metadata, catalogProvenance: "live", catalogMetadata: { top_provider: { max_completion_tokens: cap } } } as const);
  const build: AccessProviderBuild = {
    notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(),
    candidate, providerIdentity: { name: "OpenRouter API Key", credential: "api_key" },
    model: metadata.id, wireModelId: `openai/${metadata.id}`, family: "chat-completions",
    modelsClient: { async refresh() {}, getProviderCatalog: () => [], getTokenizerIdentity: () => undefined },
    connection: {
      id: "connection", profileId: "default", authDir: "/scratch/auth", oauthPersistence: "memory-only",
      auth: { providers: new Map([["openrouter", { kind: "api_key", key: Redacted.make("sk-or-test") }]]), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map(),
    },
    classifySlot: () => "metered", availability: fakeAvailability({}).availability, ...projectFolders("/scratch"),
    attribution: listed(64_000),
    recordModelRefusal: () => {},
  };
  const sent: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (_url: string | URL | Request, init?: RequestInit) => {
    const body: { max_completion_tokens?: unknown } = JSON.parse(String(init?.body));
    sent.push(body.max_completion_tokens);
    return new Response(JSON.stringify({ error: { message: "recorded", code: 400 } }), { status: 400, headers: { "content-type": "application/json" } });
  }, { preconnect: originalFetch.preconnect });
  const options = { messages: [{ kind: "user", origin: "human", content: "Hi." }], tools: [], systemPrompt: { stable: "", session: "", conversation: "" } } satisfies StreamOptions;
  try {
    // The listing that opened the connection allows 64,000 output tokens; a later listing of the same route allows 8,000.
    const adapter = await openrouterModule.contributions[0].value.createClient(build);
    for (const attribution of [listed(64_000), listed(8_000)]) {
      const client = await (await adapter.stage({ attribution, accountOfferings: [] })).connect();
      try {
        for await (const _event of client.streamWithTools(options)) { /* The recorded refusal ends the stream. */ }
      } catch { /* The recorded refusal fails the request after its body was sent. */ }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(sent).toEqual([64_000, 8_000]);
});

const flash = "deepseek-v4.1-flash-1214";
const flashInfo = {
  ...REASONING_INFO, id: flash, reasoningEfforts: ["low", "high", "max"],
  fast: { pricing: { status: "available", rateCard: { input: 0.3, output: 1.2 }, provenance: { source: "provider-api", provider: "opencode", model: "deepseek-v4.1-flash-fast" } } },
} as const satisfies ModelInfo;

test("OpenRouter requests priority only with the offer and switch, preserves filters, and counts the reported tier and cost", async () => {
  const filters = { only: ["modal"], allow_fallbacks: false };
  const wireModelId = `deepseek/${flash}`;
  const options = { providerOptions: { openrouter: filters }, reasoningEffort: "high" } as const;
  for (const service_tier of ["priority", "default"]) {
    const requests: UnknownRecord[] = [];
    const client = wireClient([
      { service_tier, choices: [] },
      { ...FINISH_CHUNK, usage: { ...FINISH_CHUNK.usage, cost: 0.003 } },
    ], (body) => { requests.push(body); });
    const adapter = await createChatCompletionsAdapter(client, flash, { ...flashInfo, fast: {} }, { ...OPENROUTER, wireModelId });
    const result = await drain(adapter, { ...options, speed: "fast" });
    expect(result.error).toBeUndefined();
    expect(requests.shift()).toMatchObject({ model: wireModelId, provider: filters, reasoning: { effort: "high" }, service_tier: "priority" });
    const usage = result.events.find((event) => event.kind === "usage");
    expect(usage?.reportedChargeUsd).toBe(0.003);
    expect(usage?.servedTier).toBe(service_tier === "priority" ? "fast" : undefined);
    expect(await drainRequest(adapter, requests, options)).not.toHaveProperty("service_tier");
    expect(await drainRequest(adapter.withModelInfo(REASONING_INFO), requests, { ...options, speed: "fast" })).not.toHaveProperty("service_tier");
  }
});

test("Go switches only the request wire, never history, and bills the served wire at its own rates", async () => {
  const wire = "deepseek-v4.1-flash";
  const requests: UnknownRecord[] = [];
  const adapter = await createChatCompletionsAdapter(wireClient([FINISH_CHUNK], (body) => { requests.push(body); }), wire, flashInfo, {
    accessProvider: "opencode_go", fastWireModelId: `${wire}-fast`,
  });
  const result = await drain(adapter, { speed: "fast", reasoningEffort: "high" });
  const body = requests.shift();
  expect(body).toMatchObject({ model: `${wire}-fast`, reasoning_effort: "high" });
  expect(body).not.toHaveProperty("service_tier");
  expect(result.events.find((event) => event.kind === "done")?.metadata?.model).toBe(wire);
  const usage = result.events.find((event) => event.kind === "usage");
  expect(usage?.servedTier).toBe("fast");
  expect(adapter.priceFor({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, usage?.servedTier)).toMatchObject({ amountUsd: 0.3 });
  expect((await drainRequest(adapter, requests, {})).model).toBe(wire);
  expect((await drainRequest(adapter.withModelInfo(REASONING_INFO), requests, { speed: "fast" })).model).toBe(wire);
});

test.each([
  { status: 429, message: "Priority tier rate limit reached", fallback: true },
  { status: 429, message: "Account rate limit reached", fallback: false },
  { status: 402, message: "Insufficient credits", fallback: false },
  { status: 400, message: "Invalid messages", fallback: false },
])("Fast retries only a tier refusal before output: $message", async ({ status, message, fallback }) => {
  const requests: UnknownRecord[] = [];
  const client = new OpenAI({ apiKey: "test", maxRetries: 0, fetch: async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1 ? Response.json({ error: { message } }, { status }) : wireResponse([FINISH_CHUNK]);
  } });
  const adapter = await createChatCompletionsAdapter(client, flash, flashInfo, { ...OPENROUTER, wireModelId: `deepseek/${flash}` });
  const result = await drain(adapter, { speed: "fast" });
  expect(requests.map((body) => body.service_tier)).toEqual(fallback ? ["priority", undefined] : ["priority"]);
  expect(result.error === undefined).toBe(fallback);
  expect(result.events.find((event) => event.kind === "usage")?.servedTier).toBeUndefined();
});

test("Go retries a Fast limit on the standard wire once, but never after the response starts", async () => {
  const wire = "deepseek-v4.1-flash";
  const fastWireModelId = `${wire}-fast`;
  for (const started of [false, true]) {
    const models: string[] = [];
    const client = new OpenAI({ apiKey: "test", maxRetries: 0, fetch: async (_input, init) => {
      const body: { model: string } = JSON.parse(String(init?.body));
      models.push(body.model);
      if (models.length > 1) return wireResponse([FINISH_CHUNK]);
      return started
        ? wireResponse([{ choices: [{ delta: { content: "partial" } }] }, { error: { code: 429, message: "Fast rate limit reached" } }])
        : Response.json({ error: { code: "fast_rate_limit_exceeded", message: "Try again later" } }, { status: 429 });
    } });
    const adapter = await createChatCompletionsAdapter(client, wire, flashInfo, { accessProvider: "opencode_go", fastWireModelId });
    const result = await drain(adapter, { speed: "fast" });
    expect(models).toEqual(started ? [fastWireModelId] : [fastWireModelId, wire]);
    expect(result.error !== undefined).toBe(started);
    if (!started) expect(result.events.find((event) => event.kind === "usage")?.servedTier).toBeUndefined();
  }
});
