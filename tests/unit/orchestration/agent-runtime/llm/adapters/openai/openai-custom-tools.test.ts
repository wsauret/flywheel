import { beforeEach, describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { z } from "zod";
import type { OpenAIAuth } from "../../../../../../../src/infra/providers/auth/openai/openai-auth-types.js";
import { createOpenAITools } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-adapter-helpers.js";
import { OPENAI_RESPONSES_TOOL_PRESENTATION } from "../../../../../../../src/orchestration/agent-runtime/llm/provider-description.js";
import { FUNCTION_TOOL_PRESENTATION, type StreamEvent } from "../../../../../../../src/orchestration/agent-runtime/llm/types.js";
import { collectStreamEvents, installChatGptAdapterModuleMocks, state, REASONING_INFO } from "./_openai-chatgpt-adapter-fixtures.js";

installChatGptAdapterModuleMocks();

const API_KEY_AUTH: OpenAIAuth = { kind: "apiKey", apiKey: Redacted.make("test-key") };
const PATCH = "*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End Patch";
const APPLY_PATCH = {
  name: "apply_patch",
  description: "Apply a patch",
  input_schema: {
    type: "object",
    properties: { input: { type: "string" } },
    required: ["input"],
    additionalProperties: false,
  },
  wire: { kind: "custom" as const, grammar: { syntax: "lark" as const, definition: "start: \"*** Begin Patch\"" }, functionDescription: "Put the patch in the input string" },
};
const ECHO = {
  name: "echo",
  description: "Echo text",
  input_schema: { type: "object", properties: { text: { type: "string" } } },
};

describe("OpenAI Responses custom tools", () => {
  let createOpenAIAdapter: typeof import("../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai.js").createOpenAIAdapter;

  beforeEach(async () => {
    state.streamEvents = [];
    state.webSocketStreamEvents = undefined;
    state.lastResponsesCreateParams = undefined;
    const mod = await import("../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai.js");
    createOpenAIAdapter = mod.createOpenAIAdapter;
  });

  it("presents apply_patch as a grammar-constrained custom tool and leaves other tools as functions", () => {
    const [applyPatch, echo] = createOpenAITools([APPLY_PATCH, ECHO], OPENAI_RESPONSES_TOOL_PRESENTATION) ?? [];
    if (!applyPatch || !echo) throw new Error("expected apply_patch and echo tools");
    expect(applyPatch).toMatchObject({
      type: "custom",
      name: "apply_patch",
      description: "Apply a patch",
      format: { type: "grammar", syntax: "lark" },
    });
    expect(JSON.stringify(applyPatch)).toContain("*** Begin Patch");
    expect(echo).toEqual({
      type: "function",
      name: "echo",
      description: "Echo text",
      parameters: ECHO.input_schema,
      strict: false,
    });
  });

  it("sends a custom-wire tool as a function with the description it declares for the function wire", () => {
    expect(createOpenAITools([APPLY_PATCH], FUNCTION_TOOL_PRESENTATION)).toEqual([{
      type: "function",
      name: "apply_patch",
      description: "Put the patch in the input string",
      parameters: APPLY_PATCH.input_schema,
      strict: false,
    }]);
  });

  // xAI refuses the whole request on a custom tool: 422 "unknown variant `custom`".
  it.each([
    ["gpt-5", "custom"], ["gpt-5.4-mini", "custom"], ["gpt-6.1-sol", "custom"],
    ["grok-4.7", "function"], ["gpt-4.1", "function"], ["gpt-4o-2024-11-20", "function"], ["gpt-oss-120b", "function"], ["chat-latest", "function"],
  ])("sends a grammar tool to %s as a %s tool", async (model, type) => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_form", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, model, REASONING_INFO);

    await collectStreamEvents(client, { tools: [APPLY_PATCH] });

    expect(String(client.toolPresentation.present(APPLY_PATCH).kind)).toBe(type);
    expect(state.lastResponsesCreateParams?.tools).toEqual([expect.objectContaining({ type, name: "apply_patch" })]);
  });

  // An earlier release sent every model the custom form, so a chat can hold such a call of the model that now takes functions.
  it("replays a custom call that the same model recorded earlier as a function call", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_earlier", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "grok-4.7", REASONING_INFO, { accessProvider: "opencode_go" });
    const messages = [
      { kind: "assistant" as const, provider: "openai" as const, api: "openai-responses" as const, model: "grok-4.7", accessProvider: "opencode_go" as const, content: [{ type: "tool_use" as const, id: "earlier", providerCallId: "call_earlier", providerItemId: "ctc_earlier", name: "apply_patch", input: { input: PATCH } }] },
      { kind: "toolResult" as const, toolUseId: "earlier", content: [{ type: "text" as const, text: "Done" }] },
    ];

    await collectStreamEvents(client, { messages, tools: [APPLY_PATCH] });

    // The same model replays item ids, and a function call takes no `ctc_` id.
    expect(state.lastResponsesCreateParams?.input).toContainEqual({ type: "function_call", id: expect.stringMatching(/^fc_/), call_id: "call_earlier", name: "apply_patch", arguments: JSON.stringify({ input: PATCH }) });
  });

  it("replays a custom call of another model of the route as a function call on a model without grammar tools", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_switch", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "grok-4.7", REASONING_INFO, { accessProvider: "opencode_go" });
    const messages = [
      { kind: "assistant" as const, provider: "openai" as const, api: "openai-responses" as const, model: "gpt-6-luna", accessProvider: "opencode_go" as const, content: [{ type: "tool_use" as const, id: "earlier", providerCallId: "call_earlier", providerItemId: "ctc_earlier", name: "apply_patch", input: { input: PATCH } }] },
      { kind: "toolResult" as const, toolUseId: "earlier", content: [{ type: "text" as const, text: "Done" }] },
      { kind: "user" as const, content: "continue" },
    ];

    await collectStreamEvents(client, { messages, tools: [APPLY_PATCH] });

    expect(state.lastResponsesCreateParams?.input).toContainEqual({ type: "function_call", call_id: "call_earlier", name: "apply_patch", arguments: JSON.stringify({ input: PATCH }) });
    expect(state.lastResponsesCreateParams?.input).toContainEqual({ type: "function_call_output", call_id: "call_earlier", output: "Done" });
  });

  it("replays each call in a form that GPT takes when the person switches back to it", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_back", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-6-luna", REASONING_INFO, { accessProvider: "opencode_go" });
    const turn = (model: string, accessProvider: "opencode_go" | "supergrok", id: string, providerItemId: string) => [
      { kind: "assistant" as const, provider: "openai" as const, api: "openai-responses" as const, model, accessProvider, content: [{ type: "tool_use" as const, id, providerCallId: `call_${id}`, providerItemId, name: "apply_patch", input: { input: PATCH } }] },
      { kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: `Done ${id}` }] },
    ];
    const messages = [
      ...turn("gpt-6-luna", "opencode_go", "gpt", "ctc_gpt"),
      ...turn("grok-4.7", "opencode_go", "grok", "fc_grok"),
      ...turn("grok-4.7", "supergrok", "supergrok", "fc_supergrok"),
      { kind: "user" as const, content: "continue" },
    ];

    await collectStreamEvents(client, { messages, tools: [APPLY_PATCH] });

    const input = z.array(z.looseObject({ type: z.string().optional() })).parse(state.lastResponsesCreateParams?.input);
    expect(input.filter((item) => item.type?.includes("call"))).toEqual([
      { type: "custom_tool_call", id: "ctc_gpt", call_id: "call_gpt", name: "apply_patch", input: PATCH },
      { type: "custom_tool_call_output", call_id: "call_gpt", output: "Done gpt" },
      { type: "function_call", call_id: "call_grok", name: "apply_patch", arguments: JSON.stringify({ input: PATCH }) },
      { type: "function_call_output", call_id: "call_grok", output: "Done grok" },
      expect.objectContaining({ type: "custom_tool_call", name: "apply_patch", input: PATCH }),
      expect.objectContaining({ type: "custom_tool_call_output", output: "Done supergrok" }),
    ]);
  });

  it("keeps canonical input in function form when the current presentation is not custom", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_fn", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);
    const messages = [
      { kind: "assistant" as const, provider: "openai" as const, api: "openai-responses" as const, model: "gpt-5.4", content: [{ type: "tool_use" as const, id: "call_echo", name: "echo", input: { text: "hello" } }] },
      { kind: "toolResult" as const, toolUseId: "call_echo", content: [{ type: "text" as const, text: "hello" }] },
      { kind: "user" as const, content: "continue" },
    ];

    await collectStreamEvents(client, { messages, tools: [ECHO] });

    expect(state.lastResponsesCreateParams?.input).toContainEqual(expect.objectContaining({ type: "function_call", name: "echo", arguments: JSON.stringify({ text: "hello" }) }));
    expect(state.lastResponsesCreateParams?.input).toContainEqual(expect.objectContaining({ type: "function_call_output", output: "hello" }));
  });

  it.each([true, false])("closes split custom input exactly once (input.done=%s)", async (inputDone) => {
    const input = PATCH.replace("hello", '"hello"\\world');
    const chunks = [input.slice(0, 20), input.slice(20)];
    const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "apply_patch", input };
    state.streamEvents = [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
      ...chunks.map((delta) => ({ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_1", delta })),
      ...(inputDone ? [{ type: "response.custom_tool_call_input.done", output_index: 0, item_id: "ctc_1", input }] : []),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item] } },
    ];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);

    const events = await collectStreamEvents(client, { tools: [APPLY_PATCH] });
    const deltas = events.filter((event) => event.kind === "tool_input_delta");
    expect(deltas).toEqual([
      { kind: "tool_input_delta", toolUseId: "call_1", partialJson: '{"input":"', generationText: "" },
      ...chunks.map((generationText) => ({
        kind: "tool_input_delta" as const, toolUseId: "call_1", partialJson: JSON.stringify(generationText).slice(1, -1), generationText,
      })),
      { kind: "tool_input_delta", toolUseId: "call_1", partialJson: '"}', generationText: "" },
    ]);
    expect(deltas.map((event) => event.partialJson).join("")).toBe(JSON.stringify({ input }));
    expect(events.filter((event) => event.kind === "tool_use")).toEqual([
      expect.objectContaining({ toolCall: expect.objectContaining({ id: "call_1", name: "apply_patch", input: { input } }) }),
    ]);
  });

  it("folds terminal-only custom calls into canonical input", async () => {
    const item = { type: "custom_tool_call", id: "ctc_2", call_id: "call_2", name: "apply_patch", input: PATCH };
    state.streamEvents = [{
      type: "response.completed",
      response: { id: "resp_2", status: "completed", output: [item] },
    }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);

    const events = await collectStreamEvents(client, { tools: [APPLY_PATCH] });

    expect(events.filter((event) => event.kind === "tool_input_delta")).toEqual([]);
    expect(events.find((event) => event.kind === "tool_use")).toMatchObject({ toolCall: { input: { input: PATCH } } });
  });

  it("replays recorded native custom calls when the current request has no tools", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_empty", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);
    const messages = [
      { kind: "assistant" as const, provider: "openai" as const, api: "openai-responses" as const, model: "gpt-5.4", accessProvider: "openai_api" as const, content: [{ type: "tool_use" as const, id: "historical", providerCallId: "call_historical", providerItemId: "ctc_historical", name: "apply_patch", input: { input: PATCH } }] },
      { kind: "toolResult" as const, toolUseId: "historical", content: [{ type: "text" as const, text: "Done" }] },
    ];

    await collectStreamEvents(client, { messages, tools: [] });

    expect(state.lastResponsesCreateParams?.input).toContainEqual({ type: "custom_tool_call", id: "ctc_historical", call_id: "call_historical", name: "apply_patch", input: PATCH });
    expect(state.lastResponsesCreateParams?.input).toContainEqual({ type: "custom_tool_call_output", call_id: "call_historical", output: "Done" });
  });

  it("replays a code call recorded with the earlier `source` input as its raw source on the custom wire", async () => {
    state.streamEvents = [{ type: "response.completed", response: { id: "resp_legacy", status: "completed", output: [] } }];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);
    const code = { ...APPLY_PATCH, name: "code" };
    const messages = [
      { kind: "assistant" as const, provider: "anthropic" as const, api: "anthropic-messages" as const, model: "claude-x", content: [{ type: "tool_use" as const, id: "toolu_legacy", name: "code", input: { source: "return 1 + 1" } }] },
      { kind: "toolResult" as const, toolUseId: "toolu_legacy", content: [{ type: "text" as const, text: "2" }] },
    ];

    await collectStreamEvents(client, { messages, tools: [code] });

    expect(state.lastResponsesCreateParams?.input).toContainEqual(expect.objectContaining({ type: "custom_tool_call", name: "code", input: "return 1 + 1" }));
  });

  it("emits an interrupted custom call with its accumulated canonical input", async () => {
    const controller = new AbortController();
    const cancellation = new Error("cancelled by caller");
    state.streamEvents = [
      { type: "response.created", response: { id: "resp_3" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "custom_tool_call", id: "ctc_3", call_id: "call_3", name: "apply_patch", input: "" } },
      { type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_3", delta: PATCH },
    ];
    const client = await createOpenAIAdapter(API_KEY_AUTH, "gpt-5.4", REASONING_INFO);
    const events: StreamEvent[] = [];
    let error: unknown;
    try {
      for await (const event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [APPLY_PATCH], systemPrompt: stableSystemPrompt(""), signal: controller.signal })) {
        events.push(event);
        if (event.kind === "tool_input_delta" && event.partialJson.includes("Begin Patch")) controller.abort(cancellation);
      }
    } catch (caught) {
      error = caught;
    }

    expect(error).toBe(cancellation);
    expect(events.find((event) => event.kind === "tool_use")).toMatchObject({ toolCall: { input: { input: PATCH } } });
  });
});
import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
