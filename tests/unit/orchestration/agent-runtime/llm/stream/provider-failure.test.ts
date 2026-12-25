import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, setSystemTime, test } from "bun:test";
import OpenAI from "openai";
import { providerModelInfo } from "../../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { classifyAnthropicError } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-adapter-helpers.js";
import { createChatCompletionsAdapter } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions.js";
import { classifyOpenAIStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-helpers.js";
import { ContextLengthExceededError, LlmStreamError, ModelAccessRefusedError, OutputLengthExceededError, ProviderRequestValidationError, QuotaCoordinationError, QuotaExhaustedError, StreamIdleTimeoutError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { ChatGptAdapterApiError } from "../../../../../../src/orchestration/agent-runtime/llm/chatgpt-adapter-error.js";
import {
  classifyProviderFailure,
  isFailoverFailure,
  isProviderAttributedFailure,
  normalizeProviderAttemptFailure,
  ProviderAuthenticationError,
  type ProviderFailure,
} from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { ThinkingStallError } from "../../../../../../src/orchestration/agent-runtime/llm/stream/thinking-stall.js";
import { DegenerateRepetitionError } from "../../../../../../src/orchestration/agent-runtime/llm/stream/reasoning-repetition.js";

interface StringRecord { [key: string]: string }

function statusError(status: number, headers?: StringRecord): Error {
  return Object.assign(new Error(`status ${status}`), {
    status,
    ...(headers ? { headers: new Headers(headers) } : {}),
  });
}

function tagOf(error: unknown): ProviderFailure["_tag"] {
  return classifyProviderFailure(error)._tag;
}
function retryAfterMs(error: unknown): number | undefined {
  const failure = classifyProviderFailure(error);
  return "retryAfterMs" in failure ? failure.retryAfterMs : undefined;
}

describe("classifyProviderFailure classification table", () => {
  test("pre-classified LlmStreamError kinds map 1:1", () => {
    expect(classifyProviderFailure(new LlmStreamError("throttled", "rate_limit", 5_000))).toMatchObject({ _tag: "RateLimitFailure", retryAfterMs: 5_000 });
    expect(tagOf(new LlmStreamError("saturated", "overload"))).toBe("OverloadedFailure");
    expect(tagOf(new LlmStreamError("blip", "transient"))).toBe("TransientNetworkFailure");
    expect(tagOf(new LlmStreamError("mystery", "unknown"))).toBe("UnknownProviderFailure");
  });

  test("overflow errors are terminal", () => {
    expect(tagOf(new ContextLengthExceededError())).toBe("ContextOverflowFailure");
    expect(tagOf(new OutputLengthExceededError())).toBe("OutputOverflowFailure");
  });

  test.each([
    { name: "typed quota", error: new QuotaExhaustedError("You have hit your usage limit") },
    { name: "HTTP 402", error: Object.assign(new Error("Payment required"), { status: 402 }) },
    { name: "HTTP 400 depleted credit", error: Object.assign(new Error("Your credit balance is too low"), { status: 400 }) },
    { name: "HTTP 429 quota message", error: Object.assign(new Error("You have hit your usage limit"), { status: 429 }) },
    { name: "HTTP 429 quota code", error: Object.assign(new Error("Request denied"), { status: 429, code: "insufficient_quota" }) },
    { name: "statusless quota code", error: Object.assign(new Error("You exceeded your current quota. Add credits."), { code: "insufficient_quota" }) },
  ])("a wrapped quota failure advances without marking an outage ($name)", ({ error }) => {
    const outer = new Error("SDK request failed", { cause: error });
    const { cause, failure } = normalizeProviderAttemptFailure(outer);
    expect(cause).toBe(outer);
    expect(failure._tag).toBe("QuotaExhaustedFailure");
    expect(failure.cause).toBe(error);
    expect(isFailoverFailure(failure)).toBe(true);
    expect(isProviderAttributedFailure(failure)).toBe(false);
  });

  test.each([{ kind: "model" }, { kind: "extended-context", contextLimit: 200_000 }] as const)("a refused model access hands the request on without a retry or a mark (%o)", (refusal) => {
    const error = new ModelAccessRefusedError("Usage credits required for 1M context", refusal);
    const failure = normalizeProviderAttemptFailure(new Error("SDK request failed", { cause: error })).failure;
    expect(failure._tag).toBe("ModelAccessFailure");
    expect(failure.cause).toBe(error);
    expect(isFailoverFailure(failure)).toBe(true);
    expect(isProviderAttributedFailure(failure)).toBe(false);
  });

  test("aborts are terminal", () => {
    expect(tagOf(new DOMException("aborted", "AbortError"))).toBe("RequestAbortedFailure");
  });

  test("status-less ChatGPT authentication failures are authentication failures", () => {
    expect(tagOf(new ProviderAuthenticationError("The ChatGPT access token expired and no refresh token is saved."))).toBe("AuthFailure");
  });

  test("HTTP status mapping", () => {
    expect(tagOf(statusError(400))).toBe("InvalidRequestFailure");
    expect(tagOf(statusError(401))).toBe("AuthFailure");
    expect(tagOf(statusError(403))).toBe("AuthFailure");
    expect(tagOf(statusError(404))).toBe("InvalidRequestFailure");
    expect(tagOf(statusError(429))).toBe("RateLimitFailure");
    expect(tagOf(statusError(529))).toBe("OverloadedFailure");
  });

  test("HTTP status overrides conflicting quota, service and network codes", () => {
    expect(tagOf(Object.assign(statusError(400), { code: "insufficient_quota" }))).toBe("InvalidRequestFailure");
    expect(tagOf(Object.assign(statusError(401), { code: "rate_limit_exceeded" }))).toBe("AuthFailure");
    expect(tagOf(Object.assign(statusError(501), { type: "overloaded_error" }))).toBe("InvalidRequestFailure");
    expect(tagOf(Object.assign(statusError(418), { code: "ECONNRESET" }))).toBe("UnknownProviderFailure");
  });

  test("5xx statuses are transient upstream failures, except 501 which states a permanent condition", () => {
    expect(tagOf(statusError(500))).toBe("TransientNetworkFailure");
    expect(tagOf(statusError(530))).toBe("TransientNetworkFailure");
    expect(tagOf(statusError(501))).toBe("InvalidRequestFailure");
  });

  test.each(["502", 504])("a statusless error whose code is HTTP status %p fails as that status", (code) => {
    const failure = classifyProviderFailure(Object.assign(new Error("Provider timed out"), { code }));
    expect(failure._tag).toBe("TransientNetworkFailure");
    expect("status" in failure ? failure.status : undefined).toBe(Number(code));
    expect(isProviderAttributedFailure(failure)).toBe(true);
  });

  test("a declared wait reaches the retry for every retryable failure, also when an adapter wrapped the wire error without it", () => {
    for (const status of [429, 503, 529]) {
      const wire = statusError(status, { "retry-after": "12" });
      expect(retryAfterMs(wire)).toBe(12_000);
      for (const kind of ["rate_limit", "overload", "transient"] as const) expect(retryAfterMs(new LlmStreamError("busy", kind, undefined, { cause: wire }))).toBe(12_000);
    }
    expect(retryAfterMs(new LlmStreamError("busy", "rate_limit", 7_000, { cause: statusError(429, { "retry-after": "12" }) }))).toBe(7_000);
  });

  test("429 carries retry-after headers, preferring millisecond resolution, and stays throttling however long its wait", () => {
    expect(retryAfterMs(statusError(429, { "retry-after": "3" }))).toBe(3_000);
    expect(retryAfterMs(statusError(429, { "retry-after-ms": "250", "retry-after": "3" }))).toBe(250);
    // Only a provider adapter that knows its service states a spent window as a long wait reads it as spent usage.
    expect(classifyProviderFailure(statusError(429, { "retry-after": "120" }))).toMatchObject({ _tag: "RateLimitFailure", retryAfterMs: 120_000 });
  });

  describe("a declared wait", () => {
    const NOW = Date.parse("2026-01-01T00:00:00Z");
    const inTwelveSeconds = new Date(NOW + 12_000).toUTCString();
    const frozen = (read: () => void): void => {
      setSystemTime(NOW);
      try { read(); } finally { setSystemTime(); }
    };
    const kinds = [
      { kind: "rate_limit", status: 429, tag: "RateLimitFailure" },
      { kind: "overload", status: 529, tag: "OverloadedFailure" },
      { kind: "transient", status: 503, tag: "TransientNetworkFailure" },
    ] as const;

    test.each(kinds)("delays a $tag, from the adapter's delay or else from the wire error's header", ({ kind, status, tag }) => {
      frozen(() => {
        for (const value of ["12", inTwelveSeconds]) {
          const wire = statusError(status, { "retry-after": value });
          expect(classifyProviderFailure(wire)).toMatchObject({ _tag: tag, retryAfterMs: 12_000 });
          expect(classifyProviderFailure(new LlmStreamError("busy", kind, undefined, { cause: wire }))).toMatchObject({ _tag: tag, retryAfterMs: 12_000 });
          expect(classifyProviderFailure(new LlmStreamError("busy", kind, 7_000, { cause: wire }))).toMatchObject({ _tag: tag, retryAfterMs: 7_000 });
        }
      });
    });

    // Bun's `Date.parse` reads "-2050" as the year 2050.
    test.each(["-5", "-2050", "0", "NaN", "1e999", "soon", new Date(NOW - 12_000).toUTCString()])("that states no time to come counts as none (retry-after: %s)", (value) => {
      frozen(() => { for (const { status } of kinds) expect(retryAfterMs(statusError(status, { "retry-after": value }))).toBeUndefined(); });
    });

    test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("that an adapter parsed as %p leaves the header to decide", (delay) => {
      expect(retryAfterMs(new LlmStreamError("busy", "rate_limit", delay))).toBeUndefined();
      expect(retryAfterMs(new LlmStreamError("busy", "rate_limit", delay, { cause: statusError(429, { "retry-after": "12" }) }))).toBe(12_000);
    });

    const answer = (status: number) => Response.json({ error: { message: "busy", type: "api_error" } }, { status, headers: { "retry-after": "12" } });
    const wires = [
      { wire: "Anthropic", fail: async (status: number) => {
        const sdk = new Anthropic({ apiKey: "test-key", maxRetries: 0, fetch: async () => answer(status) });
        await sdk.messages.create({ model: "m", max_tokens: 1, messages: [] }).catch((error: unknown) => { throw classifyAnthropicError(error); });
      } },
      { wire: "Responses", fail: async (status: number) => {
        const sdk = new OpenAI({ apiKey: "test-key", maxRetries: 0, fetch: async () => answer(status) });
        await sdk.responses.create({ model: "m", input: "hi" }).catch(classifyOpenAIStreamError);
      } },
      { wire: "Chat Completions", fail: async (status: number) => {
        const sdk = new OpenAI({ apiKey: "test-key", maxRetries: 0, fetch: async () => answer(status) });
        const client = await createChatCompletionsAdapter(sdk, "gpt-4o", providerModelInfo({ provider: "openai", id: "gpt-4o" }));
        for await (const _event of client.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt("system") })) { /* drain */ }
      } },
    ];
    test.each(wires.flatMap((wire) => [429, 500, 503].map((status) => ({ ...wire, status }))))("reaches the retry from a $status on the $wire wire", async ({ fail, status }) => {
      const thrown = await fail(status).then(() => undefined, (error: unknown) => error);
      expect(normalizeProviderAttemptFailure(thrown).failure).toMatchObject({ status, retryAfterMs: 12_000 });
    });
  });

  test("x-should-retry false below 500 is a terminal request defect, except a refused credential, which only a login clears", () => {
    expect(tagOf(statusError(422, { "x-should-retry": "false" }))).toBe("InvalidRequestFailure");
    expect(tagOf(statusError(401, { "x-should-retry": "false" }))).toBe("AuthFailure");
    expect(tagOf(statusError(403, { "x-should-retry": "false" }))).toBe("AuthFailure");
  });

  test("x-should-retry true keeps a terminal status out of the request-defect and authentication classes", () => {
    expect(tagOf(statusError(400, { "x-should-retry": "true" }))).toBe("UnknownProviderFailure");
    expect(tagOf(statusError(401, { "x-should-retry": "true" }))).toBe("UnknownProviderFailure");
  });

  test("network patterns and torn streams are transient", () => {
    expect(tagOf(new Error("socket hang up"))).toBe("TransientNetworkFailure");
    expect(tagOf(new SyntaxError("Unexpected end of JSON input"))).toBe("TransientNetworkFailure");
    expect(tagOf(Object.assign(new Error("closed"), { code: "ERR_STREAM_PREMATURE_CLOSE" }))).toBe("TransientNetworkFailure");
    // The runtime's fetch ends a response that stays silent for 300 s with this error, also after the first bytes.
    expect(tagOf(new DOMException("The operation timed out.", "TimeoutError"))).toBe("TransientNetworkFailure");
  });

  test("unrecognized errors are unknown provider failures", () => {
    expect(tagOf(new Error("what even is this"))).toBe("UnknownProviderFailure");
    expect(tagOf(new Error("insufficient_quota"))).toBe("UnknownProviderFailure");
    expect(tagOf(Object.assign(new Error("Unknown error"), { code: "unrecognized_quota_code" }))).toBe("UnknownProviderFailure");
  });

  test("thinking stalls are outage-shaped: transient, failover-eligible, never attributed", () => {
    const failure = classifyProviderFailure(new ThinkingStallError({ elapsedMs: 1 }));
    expect(failure._tag).toBe("TransientNetworkFailure");
    expect(isFailoverFailure(failure)).toBe(true);
    expect(isProviderAttributedFailure(failure)).toBe(false);
  });

  test("a repeating response is its own kind: not a network failure, never failover, never attributed", () => {
    const failure = classifyProviderFailure(new DegenerateRepetitionError({ ratio: 0.01, windowChars: 8192, reasoningChars: 20_224 }));
    expect(failure).toMatchObject({ _tag: "DegenerateRepetitionFailure", ratio: 0.01, windowChars: 8192, reasoningChars: 20_224 });
    expect(isFailoverFailure(failure)).toBe(false);
    expect(isProviderAttributedFailure(failure)).toBe(false);
  });
});

describe("normalizeProviderAttemptFailure", () => {
  test("attributes a statusless overload by its provider type", () => {
    const error = Object.assign(new Error("Overloaded"), { type: "overloaded_error" });
    const normalized = normalizeProviderAttemptFailure(error);
    expect(normalized.failure._tag).toBe("OverloadedFailure");
    expect(normalized.failure.cause).toBe(error);
    expect(isProviderAttributedFailure(normalized.failure)).toBe(true);
  });

  test("retains unknown thrown values as the original cause", () => {
    const original = { providerPayload: "unrecognized" };
    const normalized = normalizeProviderAttemptFailure(original);

    expect(normalized.cause).toBe(original);
    expect(normalized.failure._tag).toBe("UnknownProviderFailure");
    expect(normalized.failure.cause).toBe(original);
  });

  test("nested abort and quota coordination failures remain strict stops", () => {
    const abort = new DOMException("cancelled", "AbortError");
    const coordination = new QuotaCoordinationError({
      message: "meter unavailable",
      provider: "openai",
      reason: "locked",
    });

    for (const strict of [abort, coordination]) {
      const quota = Object.assign(new Error("Provider rejected request", {
        cause: new Error("transport wrapper", { cause: strict }),
      }), { status: 429, code: "insufficient_quota" });
      expect(() => normalizeProviderAttemptFailure(new Error("SDK wrapper", { cause: quota }))).toThrow(strict);
    }
  });

  test("does not re-wrap an existing attempt failure", () => {
    const normalized = normalizeProviderAttemptFailure(new Error("socket hang up"));
    expect(normalizeProviderAttemptFailure(normalized)).toBe(normalized);
  });
});

describe("isProviderAttributedFailure: durable suppression requires positive evidence", () => {
  function attributed(error: unknown): boolean {
    return isProviderAttributedFailure(classifyProviderFailure(error));
  }

  test("provider-stated failures are attributed: statuses, declared backoff, wrapped status errors, backend error frames", () => {
    expect(attributed(statusError(502))).toBe(true);
    expect(attributed(statusError(429, { "retry-after": "3" }))).toBe(true);
    expect(attributed(new LlmStreamError("throttled", "rate_limit", 5_000))).toBe(true);
    expect(attributed(new LlmStreamError("502 bad gateway", "transient", undefined, { cause: statusError(502) }))).toBe(true);
    expect(attributed(new LlmStreamError("overloaded", "overload", undefined, { cause: new ChatGptAdapterApiError("Our servers are currently overloaded.", { code: "server_error" }) }))).toBe(true);
  });

  test("a connection that went away is not attributed: the provider stated nothing", () => {
    expect(attributed(new LlmStreamError("WebSocket closed 1006 Connection ended", "transient", undefined, { cause: new Error("WebSocket closed 1006 Connection ended") }))).toBe(false);
    expect(attributed(new LlmStreamError("upstream reset", "transient", undefined, { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }))).toBe(false);
    expect(attributed(new Error("socket hang up"))).toBe(false);
    expect(attributed(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(attributed(new DOMException("The operation timed out.", "TimeoutError"))).toBe(false);
  });

  test("adapter inferences from silence or closure are not attributed", () => {
    expect(attributed(new StreamIdleTimeoutError("OpenAI stream idle timeout", "idle"))).toBe(false);
    expect(attributed(new LlmStreamError("stream closed before response.completed", "transient"))).toBe(false);
    expect(attributed(new LlmStreamError("mystery frame", "unknown", undefined, { cause: new Error("payload") }))).toBe(false);
  });

  test("failures that never mean an outage are not attributed", () => {
    expect(attributed(new TypeError("undefined is not an object (evaluating 'this.enqueue')"))).toBe(false);
    expect(attributed(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(attributed(statusError(401))).toBe(false);
  });
});

describe("isFailoverFailure", () => {
  const advances = (error: unknown): boolean => isFailoverFailure(classifyProviderFailure(error));

  test("a candidate that cannot serve right now hands the request to the next one", () => {
    expect(advances(statusError(429))).toBe(true);
    expect(advances(new LlmStreamError("saturated", "overload"))).toBe(true);
    expect(advances(statusError(503))).toBe(true);
    expect(advances(new Error("ECONNRESET"))).toBe(true);
  });

  test("a failure another candidate would repeat stops the request where it is", () => {
    expect(advances(statusError(400))).toBe(false);
    expect(advances(new ProviderRequestValidationError("openai", "input is required"))).toBe(false);
    expect(advances(new ContextLengthExceededError())).toBe(false);
    expect(advances(new OutputLengthExceededError())).toBe(false);
    expect(advances(statusError(401))).toBe(false);
    expect(advances(new Error("unrecognized provider frame"))).toBe(false);
    expect(advances(new LlmStreamError("mystery frame", "unknown"))).toBe(false);
    expect(advances(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(advances(new QuotaCoordinationError({ message: "no lease", provider: "chatgpt", reason: "lease" }))).toBe(false);
  });
});

