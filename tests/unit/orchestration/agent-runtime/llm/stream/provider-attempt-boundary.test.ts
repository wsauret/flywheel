import { describe, expect, test } from "bun:test";
import {
  invokeProviderAttempt,
  normalizeProviderAttemptIterator,
} from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-attempt-boundary.js";
import { isProviderAttributedFailure, ProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";

test("a rejected SDK call retains the wrapper and attributes the nested rate limit", async () => {
  const limit = Object.assign(new Error("Too many requests"), { code: "rate_limit_exceeded" });
  const cause = new Error("SDK operation failed", { cause: limit });
  const failure = await invokeProviderAttempt(async () => { throw cause; }).catch((error: unknown) => error);
  if (!(failure instanceof ProviderAttemptFailure)) throw new TypeError("Missing provider outcome");
  expect(failure.cause).toBe(cause);
  expect(failure.failure.cause).toBe(limit);
  expect(failure.failure._tag).toBe("RateLimitFailure");
  expect(isProviderAttributedFailure(failure.failure)).toBe(true);
});

describe("normalizeProviderAttemptIterator", () => {
  test("passes through events and normalizes a socket reset without attributing it to the provider", async () => {
    const cause = Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
    const iterator = normalizeProviderAttemptIterator({
      async *[Symbol.asyncIterator]() {
        yield "event";
        throw cause;
      },
    });

    expect(await iterator.next()).toEqual({ value: "event", done: false });
    const failure = await iterator.next().catch((error: unknown) => error);
    if (!(failure instanceof ProviderAttemptFailure)) throw new TypeError("Missing provider outcome");
    expect(failure.cause).toBe(cause);
    expect(failure.failure.cause).toBe(cause);
    expect(failure.failure._tag).toBe("TransientNetworkFailure");
    expect(isProviderAttributedFailure(failure.failure)).toBe(false);
  });

  test("forwards return for cleanup and throw for cancellation without normalization", async () => {
    const cleanup: IteratorReturnResult<undefined> = { value: undefined, done: true };
    const cancellation = new Error("caller cancellation");
    let receivedCancellation: unknown;
    const iterator = normalizeProviderAttemptIterator({
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ value: "event", done: false }),
          return: async () => cleanup,
          throw: async (error?: unknown) => {
            receivedCancellation = error;
            throw error;
          },
        };
      },
    });

    if (!iterator.return || !iterator.throw) throw new Error("iterator cleanup methods are missing");
    await expect(iterator.return()).resolves.toBe(cleanup);
    await expect(iterator.throw(cancellation)).rejects.toBe(cancellation);
    expect(receivedCancellation).toBe(cancellation);
  });
});
