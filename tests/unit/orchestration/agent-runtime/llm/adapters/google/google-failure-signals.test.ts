/**
 * Google adapter failure signals and tool-result assembly.
 *
 * Stream fixtures cover Vertex argument fragments and the original adapter cases:
 * duplicate functionCall id regeneration (`google-generative-ai.ts:185-191`),
 * missing finish reason (`:266-268`), error-class finish reasons (`:269-274`),
 * a prompt block (`promptFeedback.blockReason` with no candidates, per the
 * @google/genai response types),
 * and the tool-result image wire shape (`google-shared.ts:81-87,:188-231`,
 * Google multimodal functionResponse documentation: images ride inside
 * `functionResponse.parts` on Gemini 3+).
 */

import { describe, expect, it, beforeEach, jest } from "bun:test";
import { Redacted } from "effect";
import { GenerateContentResponse } from "@google/genai";
import type { ModelInfo } from "../../../../../../../src/infra/providers/llm/models/models.js";
import { toGoogleGenerativeAiRequest } from "../../../../../../../src/orchestration/agent-runtime/llm/conversions/google-generative-ai.js";
import { createGoogleAdapter } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/google/google.js";
import type { LLMClient, ProviderStreamEvent, StreamOptions } from "../../../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { isFailoverFailure, ProviderAttemptFailure } from "../../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { ContentRefusedError } from "../../../../../../../src/orchestration/agent-runtime/llm/errors.js";

interface UnknownRecord {
  [key: string]: unknown;
}

const MODEL_INFO: ModelInfo = {
  provider: "google",
  family: "google",
  id: "gemini-3-pro",
  name: "Gemini 3 Pro",
  reasoning: true,
  toolCall: true,
  attachment: false,
  temperature: true,
  openWeights: false,
  cost: { input: 0, output: 0 },
  pricing: { status: "unavailable", reason: "missing-rate-card" },
  modalities: { input: ["text"], output: ["text"] },
  contextLimit: 1_000_000,
  outputLimit: 64_000,
};


let streamChunks: Array<UnknownRecord> = [];
let streamError: Error | undefined;
let invocationOrder: string[] = [];
let lastRequest: UnknownRecord | undefined;
/** Runs before the stream yields chunk `index`; a test that models provider silence advances time here. */
let beforeChunk: ((index: number) => void) | undefined;

function throwError(error: Error): never {
  throw error;
}

const fakeGoogleClient: NonNullable<NonNullable<Parameters<typeof createGoogleAdapter>[3]>["client"]> = {
  async generateContentStream(request) {
    invocationOrder.push("sdk");
    lastRequest = { ...request };
    return (async function* () {
      for (const [index, chunk] of streamChunks.entries()) {
        beforeChunk?.(index);
        yield Object.assign(new GenerateContentResponse(), chunk);
      }
      if (streamError) throwError(streamError);
    })();
  },
  apiErrorStatus: (error: unknown) => error instanceof TestApiError ? error.status : undefined,
};

class TestApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function createTestGoogleAdapter(vertexProject?: string): Promise<LLMClient> {
  return createGoogleAdapter(Redacted.make("test-key"), "gemini-3-pro", MODEL_INFO, { client: fakeGoogleClient, vertexProject });
}

async function collectWithError(client: LLMClient, options?: Partial<StreamOptions>): Promise<{ events: ProviderStreamEvent[]; error: Error | undefined }> {
  const events: ProviderStreamEvent[] = [];
  try {
    for await (const event of client.streamWithTools({
      messages: [{ kind: "user", content: "hi" }],
      tools: [],
      systemPrompt: stableSystemPrompt("sys"),
      ...options,
    })) {
      events.push(event);
    }
    return { events, error: undefined };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { events, error };
  }
}

const USAGE = { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 0 };
const RECORD = { name: "record", description: "Record data.", input_schema: { type: "object" } };

function callFrame(functionCall: UnknownRecord, thoughtSignature?: string) {
  return { candidates: [{ content: { parts: [{ functionCall, thoughtSignature }] } }] };
}

it("Google settles dispatch before SDK invocation and rejection prevents invocation", async () => {
  invocationOrder = [];
  streamChunks = [{ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }], usageMetadata: USAGE }];
  const client = await createTestGoogleAdapter();

  for await (const _event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("sys"), onDispatch: async () => { invocationOrder.push("settled"); } })) {}
  expect(invocationOrder).toEqual(["settled", "sdk"]);

  invocationOrder = [];
  const rejected = (async () => {
    for await (const _event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("sys"), onDispatch: async () => { throw new Error("dispatch rejected"); } })) {}
  })();
  await expect(rejected).rejects.toThrow("dispatch rejected");
  expect(invocationOrder).toEqual([]);
});

// A short-form tool's open object root (ARCH-CONTEXT-038) reaches Google unchanged.
it("declares a short-form tool's open object schema to Google unchanged", async () => {
  streamChunks = [{ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }], usageMetadata: USAGE }];
  const schema = { type: "object", properties: {}, additionalProperties: true };
  const client = await createTestGoogleAdapter();

  for await (const _event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [{ name: "web", description: "Research the web.", input_schema: schema }], systemPrompt: stableSystemPrompt("sys") })) {}

  expect(lastRequest?.config).toMatchObject({ tools: [{ functionDeclarations: [{ name: "web", parametersJsonSchema: schema }] }] });
});

it("declares a custom-wire tool to Google with the description it declares for the function wire", async () => {
  streamChunks = [{ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }], usageMetadata: USAGE }];
  const applyPatch = {
    name: "apply_patch",
    description: "A FREEFORM tool",
    input_schema: { type: "object", properties: { input: { type: "string" } } },
    wire: { kind: "custom" as const, grammar: { syntax: "lark" as const, definition: "start: \"*** Begin Patch\"" }, functionDescription: "Put the patch in the input string" },
  };
  const client = await createTestGoogleAdapter();

  for await (const _event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [applyPatch], systemPrompt: stableSystemPrompt("sys") })) {}

  expect(lastRequest?.config).toMatchObject({ tools: [{ functionDeclarations: [{ name: "apply_patch", description: "Put the patch in the input string" }] }] });
});

// Gemini 3 and later take a thinking level, and Gemini 4 refuses a thinking budget and the minimal level, so it gets
// the low level when thinking is off (each refusal observed live on Vertex).
it("sends each Gemini generation the thinking setting that it accepts", async () => {
  streamChunks = [{ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }], usageMetadata: USAGE }];
  const client = await createTestGoogleAdapter();
  const thinking = async (model: string, reasoningEffort: "off" | "medium") => {
    for await (const _event of client.streamWithTools({ model, reasoningEffort, messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("sys") })) {}
    const config: unknown = lastRequest?.config;
    return typeof config === "object" && config !== null && "thinkingConfig" in config ? config.thinkingConfig : undefined;
  };

  expect(await thinking("gemini-4-neon", "medium")).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" });
  expect(await thinking("gemini-4-neon", "off")).toEqual({ thinkingLevel: "LOW" });
  expect(await thinking("gemini-3-flash", "off")).toEqual({ thinkingLevel: "MINIMAL" });
  expect(await thinking("gemini-2.5-flash", "medium")).toEqual({ includeThoughts: true, thinkingBudget: 8192 });
});

// Gemini 4 takes the XHIGH level, which the SDK's ThinkingLevel enum does not name (Gemini 4 Neon developer guide).
it("sends XHIGH only to a model whose catalog declares it, and clamps the efforts above it", async () => {
  streamChunks = [{ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }], usageMetadata: USAGE }];
  const thinkingLevel = async (reasoningEfforts: ModelInfo["reasoningEfforts"], reasoningEffort: "high" | "xhigh" | "max" | "ultra") => {
    const client = await createGoogleAdapter(Redacted.make("test-key"), "gemini-4-neon", { ...MODEL_INFO, id: "gemini-4-neon", reasoningEfforts }, { client: fakeGoogleClient });
    for await (const _event of client.streamWithTools({ reasoningEffort, messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("sys") })) {}
    const config: unknown = lastRequest?.config;
    return typeof config === "object" && config !== null && "thinkingConfig" in config ? config.thinkingConfig : undefined;
  };
  const declared = ["low", "medium", "high", "xhigh"] as const;

  expect(await thinkingLevel(declared, "xhigh")).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
  expect(await thinkingLevel(declared, "max")).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
  expect(await thinkingLevel(declared, "ultra")).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
  expect(await thinkingLevel(declared, "high")).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
  expect(await thinkingLevel(["low", "medium", "high"], "xhigh")).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
  expect(await thinkingLevel(["low", "medium", "high"], "max")).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
});

// The SDK sums promptTokenCount over the continuation hops of a long decode; the request's context is the first hop's.
it("bills the summed prompt of a long decode and reports the first hop's prompt as its context", async () => {
  streamChunks = [{
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }],
    usageMetadata: { promptTokenCount: 67_000, initialPromptTokenCount: 1_000, cachedContentTokenCount: 600, candidatesTokenCount: 65_500, thoughtsTokenCount: 0 },
  }];
  const client = await createTestGoogleAdapter();

  const { events } = await collectWithError(client);

  expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({
    inputTokens: 66_400,
    cacheReadTokens: 600,
    contextInputTokens: 1_000,
  })]);
});

describe("Google failure signals", () => {
  beforeEach(() => {
    streamChunks = [];
    streamError = undefined;
    lastRequest = undefined;
    beforeChunk = undefined;
  });

  it("requests streamed arguments only for compatible Vertex tools on the selected wire model", async () => {
    streamChunks = [{ candidates: [{ finishReason: "STOP" }] }];
    const vertex = await createTestGoogleAdapter("123");
    const api = await createTestGoogleAdapter();
    const config = async (client: LLMClient, options: Partial<StreamOptions> = {}) => {
      const { error } = await collectWithError(client, { tools: [RECORD], ...options });
      expect(error).toBeUndefined();
      return lastRequest?.config;
    };
    expect(await config(vertex)).toMatchObject({
      automaticFunctionCalling: { disable: true },
      toolConfig: { functionCallingConfig: { streamFunctionCallArguments: true } },
    });
    expect(await config(vertex, { model: "gemini-4-carbon", toolChoice: { type: "tool", name: "record" } })).toMatchObject({
      toolConfig: { functionCallingConfig: { streamFunctionCallArguments: true, mode: "ANY", allowedFunctionNames: ["record"] } },
    });
    expect(await config(api)).not.toHaveProperty("toolConfig");
    expect(await config(vertex, { tools: [] })).not.toHaveProperty("toolConfig");
    expect(await config(vertex, { toolChoice: "none" })).toHaveProperty("toolConfig", { functionCallingConfig: { mode: "NONE" } });
    for (const model of ["gemini-2.5-flash", "gemini-3.1-flash-lite-preview", "gemma-4"]) {
      expect(await config(vertex, { model })).not.toHaveProperty("toolConfig");
    }
    const dotted = { type: "object", properties: { rows: { type: "array", items: { properties: { "a.b": { type: "string" } } } } } };
    expect(await config(vertex, { tools: [{ ...RECORD, input_schema: dotted }] })).not.toHaveProperty("toolConfig");
  });

  it("previews each Vertex fragment before the next frame and completes each signed or parallel call only once", async () => {
    const first = "line\n\"λ\\".repeat(4000);
    const more = { willContinue: true };
    streamChunks = [
      callFrame({ id: "dup", name: "record", ...more }, "sig"),
      callFrame({ partialArgs: [{ jsonPath: "$.memo", stringValue: first, ...more }], ...more }),
      callFrame({ partialArgs: [{ jsonPath: "$.memo", stringValue: "end", ...more }], ...more }),
      callFrame({ partialArgs: [{ jsonPath: "$.memo" }, { jsonPath: "$.rows[0].count", numberValue: 0 }, { jsonPath: "$.rows[0].flag", boolValue: false }], ...more }),
      callFrame({ partialArgs: [{ jsonPath: "$.rows[0]{}" }, { jsonPath: "$.rows[1]{}" }, { jsonPath: "$.tags[0]", stringValue: "" }], ...more }),
      callFrame({ partialArgs: [{ jsonPath: "$.tags[]" }, { jsonPath: "$.other", nullValue: null }, { jsonPath: "$.list[]" }] }),
      callFrame({ id: "dup", name: "record", partialArgs: [{ jsonPath: "$.x-y", stringValue: "b", ...more }], ...more }),
      callFrame({ partialArgs: [{ jsonPath: "$.x-y", stringValue: "" }], ...more }),
      callFrame({}),
      { candidates: [{ finishReason: "STOP" }], usageMetadata: USAGE },
    ];
    const client = await createTestGoogleAdapter("123");
    const starts: string[] = [];
    const previews = new Map<string, string>();
    const completed = [];
    let frame = 0;
    beforeChunk = (index) => {
      frame = index;
      if (index === 1) expect(starts).toEqual(["dup"]);
      if (index === 2) expect(previews.get("dup")).toContain("line\\n");
      if (index === 3) expect(previews.get("dup")).toEndWith("end");
    };
    for await (const event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [RECORD], systemPrompt: stableSystemPrompt("sys") })) {
      if (event.kind === "tool_input_start") starts.push(event.toolUseId);
      if (event.kind === "tool_input_delta") {
        previews.set(event.toolUseId, (previews.get(event.toolUseId) ?? "") + event.partialJson);
      }
      if (event.kind === "tool_use") {
        completed.push({ frame, ...event.toolCall });
        expect(JSON.parse(previews.get(event.toolCall.id) ?? "")).toEqual(event.toolCall.input);
      }
    }
    expect(completed).toEqual([
      { frame: 5, id: "dup", name: "record", thoughtSignature: "sig", input: { memo: `${first}end`, rows: [{ count: 0, flag: false }, {}], tags: [""], other: null, list: [] } },
      { frame: 8, id: expect.any(String), name: "record", input: { "x-y": "b" } },
    ]);
    expect(starts).toEqual(completed.map((call) => call.id));
    expect(new Set(starts).size).toBe(2);
  });

  it("keeps punctuation in map keys distinct from paths through nested objects", async () => {
    const input_schema = { type: "object", properties: {
      files: { type: "object", additionalProperties: { type: "string" } },
      rows: { type: "array", items: { type: "object", additionalProperties: { type: "number" } } },
    } };
    streamChunks = [
      callFrame({ name: "record", willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.files.src/lib.ts", stringValue: "first\n", willContinue: true }], willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.files.src/lib.ts", stringValue: "last" }], willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.files{}" }, { jsonPath: "$.rows[0].cache.hits", numberValue: 1 }], willContinue: true }),
      callFrame({}),
      { candidates: [{ finishReason: "STOP" }] },
    ];
    const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [{ ...RECORD, input_schema }] });
    expect(error).toBeUndefined();
    expect(events.flatMap((event) => event.kind === "tool_use" ? [event.toolCall.input] : [])).toEqual([
      { files: { "src/lib.ts": "first\nlast" }, rows: [{ "cache.hits": 1 }] },
    ]);
    const deltas = events.filter((event) => event.kind === "tool_input_delta");
    expect(deltas.map((event) => event.generationText ?? event.partialJson).join("")).toBe("first\nlast1");
  });

  it("keeps complete and zero-argument calls on Vertex and treats streamed property names as data", async () => {
    streamChunks = [
      callFrame({ name: "record", args: { value: true } }),
      callFrame({ name: "record" }),
      callFrame({ name: "record", partialArgs: [{ jsonPath: "$.__proto__.value", numberValue: 1 }], willContinue: false }, "sig"),
      { candidates: [{ finishReason: "STOP" }] },
    ];
    const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [RECORD] });
    expect(error).toBeUndefined();
    const calls = events.flatMap((event) => event.kind === "tool_use" ? [event.toolCall] : []);
    expect(calls.map((call) => call.input)).toEqual([{ value: true }, {}, { ["__proto__"]: { value: 1 } }]);
    expect(calls[2]?.thoughtSignature).toBe("sig");
    expect(events.at(-1)).toMatchObject({ kind: "done", stopReason: "tool_use" });
  });

  it.each([
    { name: "output cap", reason: "MAX_TOKENS", tail: [], failure: "OutputOverflowFailure" },
    { name: "unclosed call", reason: "STOP", tail: [], failure: "TransientNetworkFailure" },
    { name: "unclosed string", reason: "STOP", tail: [callFrame({})], failure: "TransientNetworkFailure" },
    { name: "changed path", reason: "STOP", tail: [callFrame({ partialArgs: [{ jsonPath: "$.other", numberValue: 1 }] })], failure: "TransientNetworkFailure" },
  ])("never dispatches an unfinished string: $name", async ({ reason, tail, failure }) => {
    streamChunks = [
      callFrame({ name: "record", partialArgs: [{ jsonPath: "$.memo", stringValue: "partial", willContinue: true }], willContinue: true }),
      ...tail,
      { candidates: [{ finishReason: reason }], usageMetadata: USAGE },
    ];
    const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [RECORD] });
    expect(events.some((event) => event.kind === "tool_use" || event.kind === "done")).toBe(false);
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({ final: true })]);
    expect(error).toMatchObject({ failure: { _tag: failure } });
  });

  it("keeps lower-bound usage but never dispatches a call interrupted between fields", async () => {
    streamChunks = [{ ...callFrame({ name: "record", partialArgs: [{ jsonPath: "$.memo", stringValue: "complete" }], willContinue: true }), usageMetadata: USAGE }];
    streamError = new Error("socket hang up");
    const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [RECORD] });
    expect(events.some((event) => event.kind === "tool_use" || event.kind === "done")).toBe(false);
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({ final: false })]);
    expect(error).toMatchObject({ failure: { _tag: "TransientNetworkFailure" } });
  });

  it.each([
    { name: "skipped array index", partialArgs: [{ jsonPath: "$.items[1]", boolValue: true }] },
    { name: "duplicate key", partialArgs: [{ jsonPath: "$.memo", boolValue: true }, { jsonPath: "$.memo", boolValue: false }] },
    { name: "mismatched marker", partialArgs: [{ jsonPath: "$.items[0]", numberValue: 2 }, { jsonPath: "$.items{}" }] },
  ])("rejects malformed paths instead of inventing or replacing values: $name", async ({ partialArgs }) => {
    streamChunks = [callFrame({ name: "record", partialArgs }), { candidates: [{ finishReason: "STOP" }] }];
    const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [RECORD] });
    expect(events.some((event) => event.kind === "tool_use" || event.kind === "done")).toBe(false);
    expect(error).toMatchObject({ failure: { _tag: "TransientNetworkFailure" } });
  });

  it("counts Vertex argument frames as progress when composition exceeds the idle deadline", async () => {
    streamChunks = [
      callFrame({ name: "record", willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.memo", stringValue: "a", willContinue: true }], willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.memo", stringValue: "b", willContinue: true }], willContinue: true }),
      callFrame({ partialArgs: [{ jsonPath: "$.memo", stringValue: "c" }] }),
      { candidates: [{ finishReason: "STOP" }] },
    ];
    beforeChunk = (index) => { if (index > 0) jest.advanceTimersByTime(120_000); };
    jest.useFakeTimers();
    try {
      const { events, error } = await collectWithError(await createTestGoogleAdapter("123"), { tools: [RECORD] });
      expect(error).toBeUndefined();
      expect(events.flatMap((event) => event.kind === "tool_use" ? [event.toolCall.input] : [])).toEqual([{ memo: "abc" }]);
    } finally {
      jest.useRealTimers();
    }
  });

  // A route without streamed arguments still gets the patient deadline (ARCH-PROVIDERS-093).
  it("waits through a long silence while Gemini composes a large functionCall", async () => {
    streamChunks = [
      { candidates: [{ content: { parts: [{ text: "Writing the handoff." }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { id: "h", name: "handoff", args: { summary: "x".repeat(20_000) } } }] }, finishReason: "STOP" }], usageMetadata: USAGE },
    ];
    beforeChunk = (index) => { if (index === 1) jest.advanceTimersByTime(120_000); };
    jest.useFakeTimers();
    try {
      const client = await createTestGoogleAdapter();

      const { events, error } = await collectWithError(client);

      expect(error).toBeUndefined();
      expect(events.flatMap((event) => (event.kind === "tool_use" ? [event.toolCall.name] : []))).toEqual(["handoff"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("regenerates a duplicated functionCall id so both parallel calls dispatch", async () => {
    streamChunks = [{
      candidates: [{
        content: { parts: [
          { functionCall: { id: "dup", name: "read", args: { path: "a" } } },
          { functionCall: { id: "dup", name: "read", args: { path: "b" } } },
        ] },
        finishReason: "STOP",
      }],
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error).toBeUndefined();
    const ids = events.flatMap((event) => (event.kind === "tool_use" ? [event.toolCall.id] : []));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toBe("dup");
  });

  it("throws transient when the stream ends without any finish reason", async () => {
    streamChunks = [{
      candidates: [{ content: { parts: [{ text: "partial" }] } }],
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error?.message).toContain("without a finish reason");
    expect(error).toMatchObject({ failure: { _tag: "TransientNetworkFailure" } });
    expect(events.some((event) => event.kind === "done")).toBe(false);
    // Billing still lands before the failure propagates, as lower bounds: no chunk ended the response.
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({ final: false })]);
  });

  it("refuses a blocked prompt as conversation content, never a retryable stream tear", async () => {
    streamChunks = [{
      promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "The prompt was blocked." },
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    if (!(error instanceof ProviderAttemptFailure)) return;
    expect(error.failure._tag).toBe("InvalidRequestFailure");
    expect(isFailoverFailure(error.failure)).toBe(false);
    expect(error.cause).toBeInstanceOf(ContentRefusedError);
    if (!(error.cause instanceof ContentRefusedError)) return;
    expect(error.cause.reason).toBe("PROHIBITED_CONTENT");
    expect(error.cause.policy).toBe("PROHIBITED_CONTENT");
    expect(error.cause.part).toBeUndefined();
    expect(error.cause.cause.message).toBe("Google blocked the prompt: PROHIBITED_CONTENT: The prompt was blocked.");
    // The block is the provider's terminal answer, so its usage is the final report.
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({ final: true })]);
  });

  it("emits the latest cumulative usage before an iterator failure", async () => {
    streamChunks = [{ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, thoughtsTokenCount: 3 } }];
    streamError = new Error("prompt is too long");
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error).toBeDefined();
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({
      final: false,
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 3,
    })]);
  });

  it("emits no usage when a failed stream reports no usage metadata", async () => {
    streamError = new Error("prompt is too long");
    const client = await createTestGoogleAdapter();

    const { events } = await collectWithError(client);

    expect(events.filter((event) => event.kind === "usage")).toHaveLength(0);
  });

  it("surfaces MALFORMED_FUNCTION_CALL with the raw reason instead of a silent success", async () => {
    streamChunks = [{
      candidates: [{ content: { parts: [{ text: "garbled" }] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error?.message).toContain("MALFORMED_FUNCTION_CALL");
    expect(events.some((event) => event.kind === "done")).toBe(false);
  });

  // The SDK resumes a CONTINUATION that carries a token; without one the response stopped at its output cap and
  // cannot resume, so a retry of the same request would stop there again.
  it("reports a CONTINUATION without a continuation token as an output overflow, not a retryable tear", async () => {
    streamChunks = [{
      candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "CONTINUATION" }],
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error).toMatchObject({ failure: { _tag: "OutputOverflowFailure" } });
    expect(error?.message).toContain("without a continuation token");
    expect(events.some((event) => event.kind === "done")).toBe(false);
  });

  it("keeps SAFETY as a content_filter done, not an error", async () => {
    streamChunks = [{
      candidates: [{ content: { parts: [{ text: "cut" }] }, finishReason: "SAFETY" }],
      usageMetadata: USAGE,
    }];
    const client = await createTestGoogleAdapter();

    const { events, error } = await collectWithError(client);

    expect(error).toBeUndefined();
    expect(events.find((event) => event.kind === "done")).toMatchObject({ stopReason: "content_filter" });
    expect(events.filter((event) => event.kind === "usage")).toEqual([expect.objectContaining({ final: true })]);
  });

  it("classifies a terminal quota-exceeded stream as chain-failover evidence", async () => {
    streamError = new Error("429 RESOURCE_EXHAUSTED: token quota_exceeded for this billing account");
    const client = await createTestGoogleAdapter();

    const { error } = await collectWithError(client);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    expect(error).toMatchObject({ failure: { _tag: "QuotaExhaustedFailure" } });
    expect(lastRequest?.retryOptions).toBeUndefined();
  });


  it("keeps a RESOURCE_EXHAUSTED request-rate throttle retryable", async () => {
    streamError = new Error("429 RESOURCE_EXHAUSTED: request rate limit exceeded");
    const client = await createTestGoogleAdapter();

    const { error } = await collectWithError(client);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    expect(error).toMatchObject({ failure: { _tag: "RateLimitFailure" } });
  });

  it("classifies an SDK 402 as terminal quota, not a retryable blip", async () => {
    streamError = new TestApiError("Payment required", 402);
    const client = await createTestGoogleAdapter();

    const { error } = await collectWithError(client);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    expect(error).toMatchObject({ failure: { _tag: "QuotaExhaustedFailure" } });
  });

  it("classifies a spent-quota 429 body the local vocabulary does not name", async () => {
    streamError = new Error("429 Too Many Requests: insufficient_quota for this project");
    const client = await createTestGoogleAdapter();

    const { error } = await collectWithError(client);

    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    expect(error).toMatchObject({ failure: { _tag: "QuotaExhaustedFailure" } });
  });

  it.each([
    {
      name: "terminal payment refusal",
      accessProvider: "google_api" as const,
      status: 402,
      message: "Payment required",
      code: "PAYMENT_REQUIRED",
      failure: "QuotaExhaustedFailure",
    },
    {
      name: "Vertex model refusal with 503 inside the project number",
      accessProvider: "google_vertex" as const,
      status: 404,
      message: "Publisher model `projects/412275039031/locations/us-central1/publishers/google/models/gemini-flash-latest` was not found or your project does not have access to it. Ensure you are using a valid model name and that the model is available in the specified region. For more information, see: https://docs.cloud.google.com/...",
      code: "NOT_FOUND",
      failure: "ModelAccessFailure",
    },
    {
      name: "AI Studio model refusal",
      accessProvider: "google_api" as const,
      status: 404,
      message: "models/gemini-flash-latest is not found for API version v1beta",
      code: "NOT_FOUND",
      failure: "ModelAccessFailure",
    },
    {
      name: "non-model 404 with rate-limit and overload text",
      accessProvider: "google_vertex" as const,
      status: 404,
      message: "projects/429503 was not found; unavailable rate limit settings",
      code: "NOT_FOUND",
      failure: "InvalidRequestFailure",
    },
    {
      name: "429 without rate-limit text",
      accessProvider: "google_api" as const,
      status: 429,
      message: "RESOURCE_EXHAUSTED",
      code: "RESOURCE_EXHAUSTED",
      failure: "RateLimitFailure",
    },
    {
      name: "503 with 429 inside a project number",
      accessProvider: "google_vertex" as const,
      status: 503,
      message: "projects/412274299031 request failed",
      code: "UNAVAILABLE",
      failure: "OverloadedFailure",
    },
  ])("uses the real SDK transport once for $name", async ({ accessProvider, status, message, code, failure }) => {
    const { error, urls } = await failureThroughSdk(accessProvider, status, { error: { code: status, message, status: code } });

    // Vertex names the key's project in the global location, where every model it serves is reachable (ARCH-PROVIDERS-082).
    expect(urls).toEqual([accessProvider === "google_vertex"
      ? "https://aiplatform.googleapis.com/v1beta1/projects/412275039031/locations/global/publishers/google/models/gemini-3-pro:streamGenerateContent?alt=sse"
      : "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse"]);
    expect(error).toBeInstanceOf(ProviderAttemptFailure);
    expect(error).toMatchObject({ failure: { _tag: failure } });
    expect(error?.message).toContain(message);
    if (failure === "ModelAccessFailure") {
      expect(error?.cause).toMatchObject({ name: "ModelAccessRefusedError", refusal: { kind: "model" } });
    }
  });

  // Gemini states a per-minute and a per-day limit in the same words; only the quota id and the retry delay differ.
  it("classifies a Gemini per-minute quota as a rate limit with its retry delay, and a per-day quota as spent", async () => {
    const geminiQuota = (quotaId: string, retryIn: string, retryDelay: string) => ({
      error: {
        code: 429,
        message: `You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, model: gemini-2.5-flash\nPlease retry in ${retryIn}.`,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Learn more about Gemini API quotas", url: "https://ai.google.dev/gemini-api/docs/rate-limits" }] },
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId, quotaDimensions: { location: "global", model: "gemini-2.5-flash" }, quotaValue: "10" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
        ],
      },
    });

    const perMinute = await failureThroughSdk("google_api", 429, geminiQuota("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "52.719223156s", "52s"));
    expect(perMinute.error).toMatchObject({ failure: { _tag: "RateLimitFailure", retryAfterMs: 52_000 } });
    const perDay = await failureThroughSdk("google_api", 429, geminiQuota("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "9.5s", "9s"));
    expect(perDay.error).toMatchObject({ failure: { _tag: "QuotaExhaustedFailure" } });
  });
});

/** Runs one request through the real Google SDK transport against a fetch that answers `body` with `status`. */
async function failureThroughSdk(accessProvider: "google_api" | "google_vertex", status: number, body: UnknownRecord): Promise<{ error: Error | undefined; urls: string[] }> {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = Object.assign(async (request: string | URL | Request) => {
    urls.push(request instanceof Request ? request.url : String(request));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }, { preconnect: originalFetch.preconnect });
  try {
    const client = await createGoogleAdapter(Redacted.make("test-key"), "gemini-3-pro", MODEL_INFO, accessProvider === "google_vertex" ? { vertexProject: "412275039031" } : undefined);
    const { error } = await collectWithError(client);
    return { error, urls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const PNG = { type: "image" as const, mediaType: "image/png", data: "AAA" };

function toolResultHistory(): ConversationMessage[] {
  return [
    { kind: "user", content: "go" },
    { kind: "assistant", content: [{ type: "tool_use", id: "c1", name: "shot", input: {} }], provider: "google", model: "gemini-3-pro", api: "google-generative-ai", timestamp: 1 },
    { kind: "toolResult", toolUseId: "c1", content: [PNG] },
  ];
}

describe("Google tool-result image wire shape", () => {
  it("nests images inside functionResponse.parts on Gemini 3+", () => {
    const contents = toGoogleGenerativeAiRequest({ accessProvider: "google_api", provider: "google", model: "gemini-3-pro", supportsImages: true }, toolResultHistory());
    const responseTurn = contents.at(-1);
    const fnPart = responseTurn?.parts?.find((p) => p.functionResponse);

    expect(fnPart?.functionResponse?.response).toEqual({ output: "(see attached image)\n[image id img-96a296d224f2]" });
    expect(fnPart?.functionResponse?.parts).toHaveLength(1);
    expect(responseTurn?.parts?.some((p) => p.inlineData)).toBe(false);
  });

  it("sends a separate labeled user turn on Gemini < 3", () => {
    const contents = toGoogleGenerativeAiRequest({ accessProvider: "google_api", provider: "google", model: "gemini-2.5-pro", supportsImages: true }, toolResultHistory());
    const imageTurn = contents.at(-1);
    const responseTurn = contents.at(-2);

    expect(responseTurn?.parts?.some((p) => p.functionResponse)).toBe(true);
    expect(responseTurn?.parts?.some((p) => p.inlineData)).toBe(false);
    expect(imageTurn?.parts?.[0]).toEqual({ text: "Tool result image:" });
    expect(imageTurn?.parts?.slice(1)).toEqual([{ text: "[image id img-96a296d224f2]" }, { inlineData: { mimeType: "image/png", data: "AAA" } }]);
  });

  it("gives a non-vision model the omitted-image placeholder in user content", () => {
    const contents = toGoogleGenerativeAiRequest(
      { accessProvider: "google_api", provider: "google", model: "gemini-3-pro", supportsImages: false },
      [{ kind: "user", content: [{ type: "text", text: "look" }, PNG] }],
    );

    const text = JSON.stringify(contents);
    expect(text).not.toContain("inlineData");
    expect(text).toContain("image/png");
  });
});
import { stableSystemPrompt } from "../../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
