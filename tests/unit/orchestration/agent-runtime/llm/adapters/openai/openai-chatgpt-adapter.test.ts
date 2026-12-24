import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { preparedRequest } from "../../_provider-chain-harness.js";
import { Redacted } from "effect";
import { Log } from "../../../../../../../src/infra/diagnostics/log.js";
import { candidateProviderId, type AccessProviderId } from "../../../../../../../src/infra/providers/llm/access/access-provider.js";
import type { OpenAIAuth } from "../../../../../../../src/infra/providers/auth/openai/openai-auth-types.js";
import { createFailoverClient } from "../../../../../../../src/orchestration/agent-runtime/llm/routing/failover-client.js";
import { createRoutingDecisions } from "../../../../../../../src/orchestration/agent-runtime/llm/routing/routing-decisions.js";
import { testProviderSelection } from "../../../../../../helpers/provider-authority.js";
import { createProviderAvailability } from "../../../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability.js";
import { isFailoverFailure, ProviderAttemptFailure } from "../../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import {
  COST_INFO,
  collectStreamEvents,
  installChatGptAdapterModuleMocks,
  setMockResponseUsage,
  state,
  REASONING_INFO,
} from "./_openai-chatgpt-adapter-fixtures.js";

installChatGptAdapterModuleMocks();

// ---------------------------------------------------------------------------
// createOpenAIAdapter: auth routing
// ---------------------------------------------------------------------------

describe("createOpenAIAdapter", () => {
  let createOpenAIAdapter: typeof import("../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai.js").createOpenAIAdapter;

  beforeEach(async () => {
    state.streamEvents = [];
    state.webSocketStreamEvents = undefined;
    state.lastResponsesCreateParams = undefined;
    state.invocationOrder = [];
    state.ensureFreshCalls = [];
    state.ensureFreshImpl = undefined;
    const mod = await import("../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai.js");
    createOpenAIAdapter = mod.createOpenAIAdapter;
  });

  it("records value-free request fields for a provider rejection inside an HTTP 200 stream", async () => {
    state.streamEvents = [{ type: "error", error: { code: "unsupported_parameter", message: "input.content is unsupported" } }];
    const warning = spyOn(Log.create({ service: "llm-openai-chatgpt" }), "warn").mockImplementation(() => {});
    try {
      const client = await createOpenAIAdapter({
        kind: "chatgpt",
        accessToken: Redacted.make("test-access"),
        refreshToken: Redacted.make("test-refresh"),
        expiresAtMs: Date.now() + 3_600_000,
      }, "gpt-5.4", REASONING_INFO);
      const failure = await collectStreamEvents(client, {
        messages: [{ kind: "user", content: "private-prompt-marker" }],
      }).catch((error) => error);
      expect(failure).toBeInstanceOf(ProviderAttemptFailure);
      if (!(failure instanceof ProviderAttemptFailure)) throw new TypeError("expected provider attempt failure");
      expect(failure.failure._tag).toBe("InvalidRequestFailure");
      const diagnostic = warning.mock.calls.find(([message]) => message === "ChatGPT backend request rejected");
      expect(diagnostic).toBeDefined();
      expect(diagnostic?.[1]).toMatchObject({ transport: "http", requestFields: { input: { count: 1 } } });
      expect(JSON.stringify(diagnostic)).not.toContain("private-prompt-marker");
    } finally {
      warning.mockRestore();
    }
  });

  it("returns an external attempt failure when request-time refresh is rejected without notice or model dispatch", async () => {
    const originalFetch = globalThis.fetch;
    let modelDispatches = 0;
    globalThis.fetch = Object.assign(async () =>
      new Response(JSON.stringify({ error: { code: "refresh_token_expired", message: "expired" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }), { preconnect: () => {} });
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("expired-access"),
      refreshToken: Redacted.make("expired-refresh"),
      expiresAtMs: 1,
      accountId: "account-a",
    };

    try {
      const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO, {
        oauthPersistence: "memory-only",
      });
      const failure = await collectStreamEvents(client, {
        onDispatch: () => { modelDispatches += 1; },
      }).catch((error) => error);

      expect(failure).toBeInstanceOf(ProviderAttemptFailure);
      expect(modelDispatches).toBe(0);
      expect(state.invocationOrder).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("priceFor charges reasoning_tokens once because output_tokens already include them", async () => {
    setMockResponseUsage();
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO);
    expect(client).toMatchObject({ accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 1_050_000 });

    const events = await collectStreamEvents(client);
    const usageEvent = events.find((event) => event.kind === "usage");
    const cost = client.priceFor({
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 50,
    });

    expect(usageEvent).toMatchObject({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 50,
    });
    expect(cost.status).toBe("priced");
    if (cost.status === "priced") expect(cost.amountUsd).toBeCloseTo((1000 * 2.5 + 200 * 15) / 1_000_000, 10);
  });

  it("streams OpenAI reasoning summary deltas as live thinking deltas", async () => {
    state.streamEvents = [
      { type: "response.created", response: { id: "resp_test" } },
      // A proxy can stream an item at another output_index than its position in the completed response.
      { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 1, delta: "Inspecting " },
      { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 1, delta: "events" },
      { type: "response.reasoning_summary_part.done", item_id: "rs_1", output_index: 1 },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
          output: [{ type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [{ type: "summary_text", text: "Inspecting events" }] }],
        },
      },
    ];
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", { ...COST_INFO, reasoning: true });

    const events = await collectStreamEvents(client);

    expect(events.flatMap((event) => event.kind === "thinking_delta" ? [event.text] : [])).toEqual(["Inspecting ", "events", "\n\n"]);
    const draft = events.find((event) => event.kind === "thinking_complete");
    expect(draft).toMatchObject({
      kind: "thinking_complete",
      thinking: "Inspecting events\n\n",
    });
    // The persisted item names the row its summary streamed into, so that row settles to it.
    expect(events.find((event) => event.kind === "reasoning")).toMatchObject({ kind: "reasoning", id: "rs_1", blockKey: draft?.kind === "thinking_complete" ? draft.blockKey : "missing" });
  });

  it("marks reasoning active when an OpenAI reasoning item starts", async () => {
    state.streamEvents = [
      { type: "response.created", response: { id: "resp_test" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_test", summary: [] } },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
          output: [],
        },
      },
    ];
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("[redacted secret]") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", { ...COST_INFO, reasoning: true });

    const events = await collectStreamEvents(client);

    const responseStartedIndex = events.findIndex((event) => event.kind === "provider_response_started");
    expect(events[responseStartedIndex + 1]).toEqual({
      kind: "thinking_delta",
      text: "",
      blockKey: expect.any(String),
    });
    expect(events.filter((event) => event.kind === "thinking_delta")).toHaveLength(1);
  });

  it("skips provider keepalive heartbeats without treating them as response progress", async () => {
    state.streamEvents = [
      { type: "keepalive" },
      { type: "response.created", response: { id: "resp_test" } },
      { type: "keepalive" },
      { type: "response.output_text.delta", delta: "hi" },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 } },
          output: [],
        },
      },
    ];
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("[redacted secret]") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO);

    const events = await collectStreamEvents(client);

    // Heartbeats are skipped; real events still drive the stream normally.
    expect(events.filter((event) => event.kind === "provider_response_started")).toHaveLength(1);
    expect(events.flatMap((event) => event.kind === "text_delta" ? [event.text] : [])).toEqual(["hi"]);
    expect(events.find((event) => event.kind === "usage")).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });


  it("records a WebSocket quota failure so a later automatic chain request skips ChatGPT", async () => {
    const resetsAtSeconds = Math.floor(Date.now() / 1000) + 3_600;
    state.webSocketStreamEvents = [
      {
        type: "response.failed",
        response: {
          id: "resp_ws",
          status: "failed",
          error: { code: "usage_limit_reached", message: "You have hit your ChatGPT usage limit.", resets_at: resetsAtSeconds },
        },
      },
    ];
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("test-access"),
      refreshToken: Redacted.make("test-refresh"),
      expiresAtMs: Date.now() + 3_600_000,
    };
    // This test's own account binding: nothing it observes reaches another test.
    const availability = createProviderAvailability().forCandidates("default", [{ kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" }]);
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO, { availability, candidate: { kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" } });

    await expect(collectStreamEvents(client)).rejects.toThrow("You have hit your ChatGPT usage limit.");
    expect(availability.chatGptStanding({ kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" })).toMatchObject({ kind: "suppressed", exhaustion: { resetsAtMs: resetsAtSeconds * 1000 } });

    const chain = await createFailoverClient({
      model: "gpt-5.4",
      family: "openai",
      routing: createRoutingDecisions(),
      candidateAttributions: [{ candidate: { kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" }, wireModelId: "gpt-5.4", dataUse: "standard" }, { candidate: { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, wireModelId: "gpt-5.4", dataUse: "standard" }],
      build: async ({ candidate }) => {
        const adapter = await createOpenAIAdapter(
          candidateProviderId(candidate) === "chatgpt" ? auth : { kind: "apiKey", apiKey: Redacted.make("[redacted secret]") },
          "gpt-5.4",
          COST_INFO,
          { availability, candidate },
        );
        return { attempt: adapter, connect: async () => adapter };
      },
      availability,
      shortName: testProviderSelection().shortName,
    });

    // A ModelClient names no provider of its own; the planned attempt does.
    expect((await chain.plannedAttempt()).accessProvider).toBe("openai_api");
  });

  it("falls back to the API and suppresses ChatGPT until the WebSocket quota resets", async () => {
    const resetsAtSeconds = Math.floor(Date.now() / 1000) + 3_600;
    state.webSocketStreamEvents = [
      { type: "error", code: "usage_limit_reached", message: "You have hit your ChatGPT usage limit.", resets_at: resetsAtSeconds },
    ];
    setMockResponseUsage();
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("test-access"),
      refreshToken: Redacted.make("test-refresh"),
      expiresAtMs: Date.now() + 3_600_000,
    };
    const availability = createProviderAvailability().forCandidates("default", [{ kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" }]);
    const built: AccessProviderId[] = [];
    const chain = await createFailoverClient({
      model: "gpt-5.4",
      family: "openai",
      routing: createRoutingDecisions(),
      candidateAttributions: [{ candidate: { kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" }, wireModelId: "gpt-5.4", dataUse: "standard" }, { candidate: { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, wireModelId: "gpt-5.4", dataUse: "standard" }],
      build: async ({ candidate }) => {
        const provider = candidateProviderId(candidate);
        built.push(provider);
        const client = await createOpenAIAdapter(
          provider === "chatgpt" ? auth : { kind: "apiKey", apiKey: Redacted.make("[redacted secret]") },
          "gpt-5.4",
          COST_INFO,
          { availability, candidate },
        );
        return { attempt: client, connect: async () => client };
      },
      availability,
      shortName: testProviderSelection().shortName,
    });

    const events = await (await chain.admitRequest()).run({
      prepare: preparedRequest,
      execute: async ({ client: adapter }) => {
        try {
          return { kind: "success", value: await collectStreamEvents(adapter) };
        } catch (error) {
          if (!(error instanceof ProviderAttemptFailure) || !isFailoverFailure(error.failure)) throw error;
          return { kind: "provider_failure", failure: error.failure };
        }
      },
    });
    expect(events).toContainEqual(expect.objectContaining({ kind: "done" }));
    expect(built).toEqual(["chatgpt", "openai_api"]);
    expect(availability.chatGptStanding({ kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" })).toMatchObject({ kind: "suppressed", exhaustion: { resetsAtMs: resetsAtSeconds * 1000 } });
  });

  it("streams OpenAI raw reasoning text deltas as live thinking deltas", async () => {
    state.streamEvents = [
      { type: "response.created", response: { id: "resp_test" } },
      { type: "response.reasoning_text.delta", output_index: 0, delta: "Raw " },
      { type: "response.reasoning_text.delta", output_index: 0, delta: "thought" },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
          output: [],
        },
      },
    ];
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", { ...COST_INFO, reasoning: true });

    const events = await collectStreamEvents(client);

    expect(events.flatMap((event) => event.kind === "thinking_delta" ? [event.text] : [])).toEqual(["Raw ", "thought"]);
    expect(events.find((event) => event.kind === "thinking_complete")).toMatchObject({
      kind: "thinking_complete",
      thinking: "Raw thought",
    });
  });

  it("reserves both transports but records one dispatch when WebSocket setup falls back to SSE", async () => {
    setMockResponseUsage();
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("test-access"),
      refreshToken: Redacted.make("test-refresh"),
      expiresAtMs: Date.now() + 3_600_000,
    };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO, {
      reserveTransportRequest: () => { state.invocationOrder.push("reserve"); },
    });
    state.webSocketStreamEvents = null;
    let dispatches = 0;

    await collectStreamEvents(client, { onDispatch: () => { dispatches += 1; } });

    expect(state.invocationOrder).toEqual(["reserve", "websocket", "reserve", "sse"]);
    expect(dispatches).toBe(1);
  });

  it("sends the system prompt as the first developer item for ChatGPT backend streaming requests", async () => {
    setMockResponseUsage();
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("test-access"),
      refreshToken: Redacted.make("test-refresh"),
      expiresAtMs: Date.now() + 3_600_000,
    };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO);
    expect(client).toMatchObject({ accessProvider: "chatgpt", modelFamily: "openai", model: "gpt-5.4" });

    await collectStreamEvents(client, { systemPrompt: stableSystemPrompt("Follow Flywheel QA instructions.") });

    expect(state.lastResponsesCreateParams).toMatchObject({ store: false });
    expect(state.lastResponsesCreateParams).not.toHaveProperty("instructions");
    const input = state.lastResponsesCreateParams?.input;
    expect(Array.isArray(input) ? input[0] : undefined).toEqual({ role: "developer", content: [{ type: "input_text", text: "Follow Flywheel QA instructions." }] });
  });

  it("preflights ChatGPT auth once with the turn signal before streaming", async () => {
    setMockResponseUsage();
    const signal = new AbortController().signal;
    state.ensureFreshImpl = async () => ({
      accessToken: Redacted.make("chatgpt-access-token"),
      refreshToken: Redacted.make("chatgpt-refresh-token"),
      expiresAtMs: Date.now() + 3_600_000,
    });
    const auth: OpenAIAuth = {
      kind: "chatgpt",
      accessToken: Redacted.make("test-access"),
      refreshToken: Redacted.make("test-refresh"),
      expiresAtMs: Date.now() - 1,
    };
    const tokenAccessor = {
      fresh: async (options: Parameters<NonNullable<typeof state.ensureFreshImpl>>[1]) => {
        state.ensureFreshCalls.push({ signal: options?.signal });
        const tokens = await state.ensureFreshImpl?.(auth, options);
        if (!tokens) throw new Error("expected refreshed ChatGPT tokens");
        return tokens;
      },
    };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO, { tokenAccessor });

    const events = await collectStreamEvents(client, { signal });

    expect(state.ensureFreshCalls).toEqual([{ signal }]);
    expect(events.find((event) => event.kind === "usage")).toBeDefined();
  });

  it("uses the higher GPT-5.4 rate when prompt usage crosses 200k tokens", async () => {
    setMockResponseUsage({
      inputTokens: 220_000,
      outputTokens: 200,
      cachedTokens: 60_000,
      reasoningTokens: 50,
    });
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO);

    const events = await collectStreamEvents(client);
    const usageEvent = events.find((event) => event.kind === "usage");
    const cost = client.priceFor({
      input: 160_000,
      output: 200,
      cacheRead: 60_000,
      cacheWrite: 0,
      reasoning: 50,
    });

    expect(usageEvent).toMatchObject({
      inputTokens: 160_000,
      outputTokens: 200,
      cacheReadTokens: 60_000,
      reasoningTokens: 50,
    });
    expect(cost.status).toBe("priced");
    if (cost.status === "priced") expect(cost.amountUsd).toBeCloseTo((160_000 * 5 + 200 * 22.5 + 60_000 * 0.5) / 1_000_000, 10);
  });

  it("applies agent runtime OpenAI Responses provider options", async () => {
    setMockResponseUsage();
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", { ...COST_INFO, reasoning: true });

    await collectStreamEvents(client, {
      systemPrompt: stableSystemPrompt("Follow Flywheel QA instructions."),
      cacheRetention: "24h",
      reasoningEffort: "high",
      tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
      speed: "fast",
      providerOptions: {
        openai: {
          parallel_tool_calls: true,
          text_verbosity: "medium",
          reasoning_summary: "concise",
          service_tier: "flex",
          extra_body: { metadata: { source: "test" }, store: true },
        },
      },
    });

    expect(state.lastResponsesCreateParams).toMatchObject({
      prompt_cache_retention: "24h",
      parallel_tool_calls: true,
      text: { verbosity: "medium" },
      reasoning: { effort: "high", summary: "concise" },
      service_tier: "flex",
      metadata: { source: "test" },
      store: false,
    });
    expect(state.lastResponsesCreateParams).not.toHaveProperty("instructions");
    const input = state.lastResponsesCreateParams?.input;
    expect(Array.isArray(input) ? input[0] : undefined).toEqual({ role: "developer", content: [{ type: "input_text", text: "Follow Flywheel QA instructions." }] });
  });

  const CHATGPT_AUTH: OpenAIAuth = {
    kind: "chatgpt",
    accessToken: Redacted.make("test-access"),
    refreshToken: Redacted.make("test-refresh"),
    expiresAtMs: Date.now() + 3_600_000,
  };
  const FAST_INFO = { ...COST_INFO, fast: { pricing: { status: "available", rateCard: { input: 6, output: 40 }, provenance: { source: "models.dev", catalog: "live", provider: "openai", model: "gpt-5.4" } } } } as const;

  // The API reports the tier that it billed. The ChatGPT backend reports "default" for every request, so its requested
  // tier counts.
  it.each([
    { route: "the OpenAI API", auth: { kind: "apiKey", apiKey: Redacted.make("test-openai-key") }, sent: "fast", reported: "fast", served: "fast" },
    { route: "the OpenAI API under the tier's former name", auth: { kind: "apiKey", apiKey: Redacted.make("test-openai-key") }, sent: "fast", reported: "priority", served: "fast" },
    { route: "the OpenAI API that fell back to standard", auth: { kind: "apiKey", apiKey: Redacted.make("test-openai-key") }, sent: "fast", reported: "default", served: undefined },
    { route: "ChatGPT", auth: CHATGPT_AUTH, sent: "priority", reported: "default", served: "fast" },
  ] as const)("a fast request on $route sends the route's tier and is priced at the served one", async ({ auth, sent, reported, served }) => {
    setMockResponseUsage({ serviceTier: reported });
    const client = await createOpenAIAdapter(auth, "gpt-5.4", FAST_INFO);

    const events = await collectStreamEvents(client, { speed: "fast" });

    expect(state.lastResponsesCreateParams).toMatchObject({ service_tier: sent });
    const usage = events.find((event) => event.kind === "usage");
    expect(usage?.servedTier).toBe(served);
    const cost = client.priceFor({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, usage?.servedTier);
    expect(cost.status === "priced" && cost.amountUsd).toBeCloseTo((served === "fast" ? 1000 * 6 + 200 * 40 : 1000 * 2.5 + 200 * 15) / 1_000_000, 10);
  });

  it.each([
    { route: "the OpenAI API", auth: { kind: "apiKey", apiKey: Redacted.make("test-openai-key") } },
    { route: "ChatGPT", auth: CHATGPT_AUTH },
  ] as const)("a model without Fast on $route gets a standard request", async ({ auth }) => {
    setMockResponseUsage({ serviceTier: "default" });
    const client = await createOpenAIAdapter(auth, "gpt-5.4", COST_INFO);

    const events = await collectStreamEvents(client, { speed: "fast" });

    expect(state.lastResponsesCreateParams).not.toHaveProperty("service_tier");
    expect(events.find((event) => event.kind === "usage")).not.toHaveProperty("servedTier");
  });

  it("omits unspecified verbosity and disabled reasoning summaries", async () => {
    setMockResponseUsage();
    const auth: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-openai-key") };
    const client = await createOpenAIAdapter(auth, "gpt-5.4", { ...COST_INFO, reasoning: true });

    await collectStreamEvents(client, {
      reasoningEffort: "medium",
      providerOptions: { openai: { reasoning_summary: "off" } },
    });

    expect(state.lastResponsesCreateParams).toMatchObject({
      reasoning: { effort: "medium" },
    });
    expect(state.lastResponsesCreateParams).not.toHaveProperty("text");
    expect(state.lastResponsesCreateParams?.reasoning).not.toHaveProperty("summary");
  });
});
import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
