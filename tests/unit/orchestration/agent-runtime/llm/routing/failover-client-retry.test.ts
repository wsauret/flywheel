/** In-place retry on the admitted request's walk: a candidate's transient
 *  failure is retried on that candidate with bounded backoff, and the walk
 *  advances only when those retries are spent. The outage evidence a spent
 *  candidate leaves behind is the retries' aggregate, never one failure. */

import { describe, expect, jest, test } from "bun:test";
import type { AccessProviderId } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { abortableSleep } from "../../../../../../src/infra/timing/abort.js";
import { AllCandidatesExhaustedError, LlmStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js";
import type { ProviderResample, ProviderRetry, RepetitionGuard, StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import { normalizeProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { DegenerateRepetitionError } from "../../../../../../src/orchestration/agent-runtime/llm/stream/reasoning-repetition.js";
import {
  chain,
  preparedRequest,
  executeStream,
  fakeAvailability,
  fakeClient,
  providerOutageError,
  requestEvents,
  run,
  singletonCandidate,
  sleepRecorder,
  streamOptions,
  subscriptionCandidate,
  textDelta,
  textStream,
  throwingStream,
} from "../_provider-chain-harness.js";

/** A connection that went away: the wire stated nothing. */
const connectionLost = (): LlmStreamError => new LlmStreamError("WebSocket closed 1006 Connection ended", "transient", undefined, { cause: new Error("WebSocket closed 1006 Connection ended") });

function failingThen(failures: number, error: () => Error, text: string) {
  let remaining = failures;
  return async function* () {
    if (remaining > 0) {
      remaining -= 1;
      throw error();
    }
    yield textDelta(text);
  };
}

describe("in-place retry on the walk", () => {
  test("retries a candidate's transient failure on that candidate with growing backoff", async () => {
    const sleeps = sleepRecorder();
    const retries: ProviderRetry[] = [];
    const built: AccessProviderId[] = [];
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openrouter")],
      build: async (provider) => {
        built.push(provider);
        return fakeClient(provider, provider === "chatgpt" ? failingThen(2, connectionLost, "chatgpt") : textStream("openrouter"));
      },
      availability: fakeAvailability({}).availability,
      sleep: async (ms) => {
        expect(retries).toHaveLength(sleeps.delays.length + 1);
        await sleeps.sleep(ms);
      },
    });

    const events = await (await client.admitRequest()).run({
      prepare: preparedRequest,
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
      onRetry: (retry) => { retries.push(retry); },
    });
    expect(events).toEqual([textDelta("chatgpt")]);
    expect(retries.map((retry) => [retry.attempt, retry.maxAttempts, retry.delayMs, retry.failure._tag]))
      .toEqual(sleeps.delays.map((delayMs, index) => [index + 1, 3, delayMs, "TransientNetworkFailure"]));
    expect(built).toEqual(["chatgpt"]);
    expect(sleeps.delays).toHaveLength(2);
    expect(sleeps.delays[0]).toBeGreaterThanOrEqual(750);
    expect(sleeps.delays[0]).toBeLessThanOrEqual(1_250);
    expect(sleeps.delays[1]).toBeGreaterThanOrEqual(1_500);
    expect(sleeps.delays[1]).toBeLessThanOrEqual(2_500);
  });

  test.each([
    Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" }),
    new Error("SDK operation failed", { cause: Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" }) }),
  ])("advances only when the candidate's retries are spent, and a lost connection marks no outage (%s)", async (error) => {
    const sleeps = sleepRecorder();
    const availability = fakeAvailability({});
    const attempts: AccessProviderId[] = [];
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openrouter")],
      build: async (provider) => fakeClient(provider, provider === "chatgpt"
        ? async function* () { attempts.push(provider); throw normalizeProviderAttemptFailure(error); }
        : async function* () { attempts.push(provider); yield textDelta("openrouter"); }),
      availability: availability.availability,
      sleep: sleeps.sleep,
    });

    expect(await run(client)).toEqual([textDelta("openrouter")]);
    expect(attempts).toEqual(["chatgpt", "chatgpt", "chatgpt", "chatgpt", "openrouter"]);
    expect(sleeps.delays).toHaveLength(3);
    expect(availability.serviceEntryCount()).toBe(0);
    expect(availability.availability.serviceStanding("chatgpt").kind).toBe("live");
  });

  test.each([
    [providerOutageError("502 bad gateway"), "outage"],
    [Object.assign(new Error("Rate limit exceeded. Too many requests."), { code: "rate_limit_exceeded" }), "rate limit"],
    [new Error("SDK operation failed", { cause: Object.assign(new Error("Overloaded"), { type: "overloaded_error" }) }), "outage"],
  ] as const)("a failure the provider stated marks once the retries are spent, not before: %s as an %s", async (error, mark) => {
    const sleeps = sleepRecorder();
    const availability = fakeAvailability({});
    const marksSeen: number[] = [];
    let attempts = 0;
    const client = chain({
      candidates: ["openai_api", "openrouter"],
      build: async (provider) => fakeClient(provider, provider === "openai_api"
        ? async function* () {
          attempts += 1;
          marksSeen.push(availability.serviceEntryCount());
          throw error;
        }
        : textStream("openrouter")),
      availability: availability.availability,
      sleep: sleeps.sleep,
    });

    expect(await run(client)).toEqual([textDelta("openrouter")]);
    expect(attempts).toBe(4);
    expect(sleeps.delays).toHaveLength(3);
    expect(marksSeen).toEqual([0, 0, 0, 0]);
    // A rate limit is the account's own: the provider's other accounts still serve.
    expect(availability.availability.serviceStanding("openai_api").kind).toBe(mark === "outage" ? "suppressed" : "live");
    expect(availability.availability.rateLimit(singletonCandidate("openai_api")) !== undefined).toBe(mark === "rate limit");
  });

  test("a declared wait longer than a minute ends the retries at once, and the request never sends before it ends", async () => {
    const sleeps = sleepRecorder();
    let attempts = 0;
    const before = Date.now();
    const error = await run(chain({
      candidates: ["openai_api"], availability: fakeAvailability({}).availability, sleep: sleeps.sleep,
      build: async (provider) => fakeClient(provider, async function* () {
        attempts += 1;
        throw new LlmStreamError("503 busy", "overload", undefined, { cause: Object.assign(new Error("503 busy"), { status: 503, headers: new Headers({ "retry-after": "600" }) }) });
      }),
    })).catch((thrown: unknown) => thrown);
    if (!(error instanceof AllCandidatesExhaustedError)) throw new TypeError("expected aggregate exhaustion");
    expect({ attempts, delays: sleeps.delays }).toEqual({ attempts: 1, delays: [] });
    expect(error.recovery.kind === "at" && error.recovery.atMs >= before + 600_000).toBe(true);
    expect(error.unserved).toEqual({ model: "gpt-5.5", reason: "unavailable", answer: "OpenAI: HTTP 503, busy." });
  });

  test("a longer declared wait hands the request to another route at once", async () => {
    const asked: AccessProviderId[] = [];
    const events = await run(chain({
      candidates: ["openai_api", "openrouter"], availability: fakeAvailability({}).availability,
      build: async (provider) => fakeClient(provider, async function* () {
        asked.push(provider);
        if (provider === "openai_api") throw new LlmStreamError("busy", "rate_limit", 150_000);
        yield textDelta(provider);
      }),
    }));
    expect({ events, asked }).toEqual({ events: [textDelta("openrouter")], asked: ["openai_api", "openrouter"] });
  });

  test("a short declared wait that the retries already waited out does not shorten the wait after them", async () => {
    const sleeps = sleepRecorder();
    const before = Date.now();
    const error = await run(chain({
      candidates: ["openai_api"], availability: fakeAvailability({}).availability, sleep: sleeps.sleep,
      build: async (provider) => fakeClient(provider, throwingStream(new LlmStreamError("slow down", "rate_limit", 1_000))),
    })).catch((thrown: unknown) => thrown);
    if (!(error instanceof AllCandidatesExhaustedError)) throw new TypeError("expected aggregate exhaustion");
    expect(sleeps.delays).toEqual([1_000, 1_000, 1_000]);
    expect(error.recovery).toMatchObject({ kind: "at", hold: { kind: "rate_limit" } });
    expect(error.recovery.kind === "at" && error.recovery.atMs >= before + 60_000).toBe(true);
  });

  test("a rate limit waits exactly as long as the provider asked", async () => {
    const sleeps = sleepRecorder();
    const client = chain({
      candidates: ["openai_api"],
      build: async (provider) => fakeClient(provider, failingThen(1, () => new LlmStreamError("throttled", "rate_limit", 5_000), "served")),
      availability: fakeAvailability({}).availability,
      sleep: sleeps.sleep,
    });

    expect(await run(client)).toEqual([textDelta("served")]);
    expect(sleeps.delays).toEqual([5_000]);
  });

  test.each([
    { status: 429, kind: "rate_limit", declaredS: 12, waitedMs: 12_000 },
    { status: 503, kind: "overload", declaredS: 12, waitedMs: 12_000 },
    { status: 503, kind: "overload", declaredS: 60, waitedMs: 60_000 },
  ] as const)("a $status that declares $declaredS s sends nothing for $waitedMs ms, and then retries", async ({ status, kind, declaredS, waitedMs }) => {
    jest.useFakeTimers();
    try {
      const waiting = Promise.withResolvers<void>();
      let attempts = 0;
      const client = chain({
        candidates: ["openai_api"],
        build: async (provider) => fakeClient(provider, async function* () {
          attempts += 1;
          if (attempts === 1) throw new LlmStreamError("busy", kind, undefined, { cause: Object.assign(new Error("busy"), { status, headers: new Headers({ "retry-after": String(declaredS) }) }) });
          yield textDelta("served");
        }),
        availability: fakeAvailability({}).availability,
        sleep: (ms, signal) => {
          const slept = abortableSleep(ms, signal);
          waiting.resolve();
          return slept;
        },
      });

      const request = run(client);
      await waiting.promise;
      jest.advanceTimersByTime(waitedMs - 1);
      expect({ attempts, pendingTimers: jest.getTimerCount() }).toEqual({ attempts: 1, pendingTimers: 1 });
      jest.advanceTimersByTime(1);
      expect(await request).toEqual([textDelta("served")]);
      expect(attempts).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("an abort during the backoff ends the request with the abort reason", async () => {
    const controller = new AbortController();
    const reason = new DOMException("stopped", "AbortError");
    const attempts: AccessProviderId[] = [];
    const backingOff = Promise.withResolvers<void>();
    const client = chain({
      candidates: ["openai_api", "openrouter"],
      build: async (provider) => fakeClient(provider, async function* () { attempts.push(provider); throw connectionLost(); }),
      availability: fakeAvailability({}).availability,
      sleep: (_ms, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        backingOff.resolve();
      }),
    });

    const request = requestEvents(client, { ...streamOptions, signal: controller.signal });
    await backingOff.promise;
    controller.abort(reason);
    await expect(request).rejects.toBe(reason);
    expect(attempts).toEqual(["openai_api"]);
  });

  test.each<{ loops: number; guards: RepetitionGuard[] }>([
    { loops: 1, guards: ["detect", "detect"] },
    { loops: 5, guards: ["detect", "detect", "reasoning_off"] },
  ])("a response whose reasoning repeats is resampled on the same candidate at once, and the last attempt runs without reasoning or detection ($loops loops)", async ({ loops, guards }) => {
    const sleeps = sleepRecorder();
    const availability = fakeAvailability({});
    const built: AccessProviderId[] = [];
    const guarded: (RepetitionGuard | undefined)[] = [];
    let remaining = loops;
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openrouter")],
      build: async (provider) => {
        built.push(provider);
        return fakeClient(provider, async function* (options: StreamOptions) {
          guarded.push(options.repetitionGuard);
          if (options.repetitionGuard === "detect" && remaining > 0) {
            remaining -= 1;
            throw normalizeProviderAttemptFailure(new DegenerateRepetitionError({ ratio: 0.01, windowChars: 8192, reasoningChars: 9_000 }));
          }
          yield textDelta(provider);
        });
      },
      availability: availability.availability,
      sleep: sleeps.sleep,
    });

    let preparations = 0;
    const resamples: ProviderResample[] = [];
    const request = await client.admitRequest();
    const events = await request.run({
      prepare: (attempt) => { preparations += 1; return preparedRequest(attempt); },
      execute: ({ client: adapter, repetitionGuard }) => executeStream(adapter, { ...streamOptions, repetitionGuard }),
      onResample: (resample) => { resamples.push(resample); },
    });

    expect(events).toEqual([textDelta("chatgpt")]);
    expect(guarded).toEqual(guards);
    expect(resamples).toEqual(guards.slice(1).map((guard, index) => ({ attempt: index + 1, maxAttempts: 2, nextAttemptDisablesReasoning: guard === "reasoning_off" })));
    expect(built).toEqual(["chatgpt"]);
    expect(preparations).toBe(1);
    expect(sleeps.delays).toEqual([]);
    expect(availability.serviceEntryCount()).toBe(0);
  });

  test("a sole candidate that stays down exhausts after its retries with the connection detail", async () => {
    const sleeps = sleepRecorder();
    const availability = fakeAvailability({});
    let attempts = 0;
    const client = chain({
      candidates: ["openai_api"],
      build: async (provider) => fakeClient(provider, async function* () { attempts += 1; throw connectionLost(); }),
      availability: availability.availability,
      sleep: sleeps.sleep,
    });

    const error = await requestEvents(client).then(
      () => { throw new Error("expected the request to reject") },
      (thrown) => thrown,
    );
    expect(error).toBeInstanceOf(AllCandidatesExhaustedError);
    if (!(error instanceof AllCandidatesExhaustedError)) throw new TypeError("expected aggregate exhaustion");
    expect(attempts).toBe(4);
    expect(error.message).toContain("OpenAI: unreachable after 4 attempts (WebSocket closed 1006 Connection ended)");
    expect(availability.availability.serviceStanding("openai_api").kind).toBe("live");
  });

  test("the aggregate names a provider once when the same account fills several spend modes", async () => {
    const availability = fakeAvailability({});
    availability.availability.markUnreachable("chatgpt");
    const client = chain({
      candidates: [
        { kind: "subscription", providerId: "chatgpt", instanceId: "acct", spendMode: "included" },
        { kind: "subscription", providerId: "chatgpt", instanceId: "acct", spendMode: "prepaid" },
        { kind: "subscription", providerId: "chatgpt", instanceId: "acct", spendMode: "automatic" },
      ],
      build: async (provider) => fakeClient(provider, throwingStream(connectionLost())),
      availability: availability.availability,
    });

    const error = await requestEvents(client).then(
      () => { throw new Error("expected the request to reject") },
      (thrown) => thrown,
    );
    if (!(error instanceof AllCandidatesExhaustedError)) throw new TypeError("expected aggregate exhaustion");
    expect(error.message.match(/ChatGPT: unreachable/g)).toHaveLength(1);
  });
});
