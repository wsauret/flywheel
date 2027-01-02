import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import type { UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js";
import { AllCandidatesExhaustedError, LlmStreamError, ProviderRequestValidationError, QuotaCoordinationError, QuotaExhaustedError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { createProviderRequestAuditWriter } from "../../../../../src/orchestration/agent-runtime/llm/provider-request-audit.js";
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection.js";
import { generationStatistics, initialGenerationEvidence, reduceGenerationEvidence, GENERATION_EVIDENCE_FACT_TYPES } from "../../../../../src/orchestration/session/metadata/catalog/session-generation-statistics.js";
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { ImageOutcomeUnknownError, ImageRequestRefusedError } from "../../../../../src/orchestration/modules/image-generation/image-requests.js";
import { createSessionUsageSettlement, isUsageAttemptLive, recoverSessionUsageSettlements } from "../../../../../src/orchestration/session/history/usage-settlement.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { twoColorPng } from "../../../../helpers/image.js";
import { httpError, imageRequests, lostConnection, PICTURE } from "./_image-requests-harness.js";
import { isOneOf } from "../../../../../src/infra/guards/is-one-of.js";

describe("image requests through the admission walk", () => {
  test("a spent included allowance with paid use not allowed sends no request and names the reset", async () => {
    const resetsAtMs = Date.now() + 3_600_000;
    const { generate, sent, settled } = imageRequests({ chatgpt: async () => PICTURE }, {
      chatGpt: { exhaustedAtMs: Date.now(), resetsAtMs, hold: { kind: "usage_limit", stated: true } },
    });
    const error = await generate().catch((cause: unknown) => cause);
    expect(String(error)).toContain(new Date(resetsAtMs).toISOString());
    expect(sent).toEqual([]);
    expect(settled).toEqual([]);
  });

  test("a refusal of the account moves to the next account, and only the picture is charged", async () => {
    for (const refusal of [
      httpError(429, "You exceeded your current quota", "insufficient_quota"),
      httpError(429, "Rate limit reached", "rate_limit_exceeded"),
      lostConnection("ECONNREFUSED"),
      lostConnection("ENOTFOUND"),
    ]) {
      const served: string[] = [];
      const { generate, sent, settled, observed } = imageRequests({ chatgpt: async () => { throw refusal; }, openai_api: async () => PICTURE }, {}, {
        onServed: ({ model, attribution, passed }) => { served.push([model, attribution.candidate.providerId, "after", ...passed.map(({ candidate }) => `${candidate.providerId}:${candidate.spendMode}`)].join(" ")); },
      });
      expect(await generate()).toBe(PICTURE);
      // The chat can say that the key pays (PI-MODEL-114).
      expect(served).toEqual(["gpt-image-2 openai_api after chatgpt:included chatgpt:prepaid chatgpt:automatic"]);
      expect(sent).toEqual(["chatgpt", "openai_api"]);
      expect(settled).toMatchObject([{ model: "gpt-image-2", spendMode: "direct_api", classification: "real_spend", coverage: "complete", tokens: { input: 12, output: 300 }, price: { kind: "unavailable" } }]);
      // One failed attempt corroborates no outage, so other sessions keep the provider.
      expect(observed.serviceEntryCount()).toBe(0);
    }
  });

  test("an unknown outcome is never sent again, and settles as a served request without a price", async () => {
    for (const unknown of [
      httpError(500, "The server had an error"),
      httpError(503, "upstream connect error or disconnect/reset before headers"),
      httpError(408, "Request timeout"),
      new LlmStreamError("Conflict", "transient", undefined, { cause: httpError(409, "Conflict") }),
      new ProviderRequestValidationError("OpenAI", "Bad gateway", { cause: httpError(502, "Bad gateway", "invalid_prompt") }),
      new QuotaExhaustedError("quota exceeded", { cause: httpError(500, "quota exceeded") }),
      Object.assign(new Error("Request was aborted."), { name: "AbortError" }),
      lostConnection("ECONNRESET"),
      new SyntaxError("JSON Parse error: Unterminated string"),
      new Error("The image service sent a reply that holds no readable picture"),
    ]) {
      const { generate, sent, settled } = imageRequests({ chatgpt: async () => { throw unknown; }, openai_api: async () => PICTURE });
      expect(await generate().catch((cause: unknown) => cause)).toBeInstanceOf(ImageOutcomeUnknownError);
      expect(sent).toEqual(["chatgpt"]);
      expect(settled).toMatchObject([{ coverage: "unmeasured", model: "gpt-image-2" }]);
    }
  });

  test("a stop after the request left has an unknown outcome and tries no other account", async () => {
    const stop = new AbortController();
    const { generate, sent, settled } = imageRequests({
      chatgpt: (_request, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Request was aborted.")));
        stop.abort();
      }),
      openai_api: async () => PICTURE,
    });
    expect(await generate(stop.signal).catch((cause: unknown) => cause)).toBeInstanceOf(ImageOutcomeUnknownError);
    expect(sent).toEqual(["chatgpt"]);
    expect(settled).toMatchObject([{ coverage: "unmeasured" }]);
  });

  test("a stop that lands as the picture arrives still says that it may be paid for", async () => {
    const stop = new AbortController();
    const { generate, sent, settled } = imageRequests({ openai_api: async () => { stop.abort(); return PICTURE; } });
    expect(await generate(stop.signal).catch((cause: unknown) => cause)).toBeInstanceOf(ImageOutcomeUnknownError);
    expect(sent).toEqual(["openai_api"]);
    expect(settled).toMatchObject([{ coverage: "complete" }]);
  });

  test("a refused prompt keeps the provider's reason, tries no other account, and charges nothing", async () => {
    const { generate, sent, settled } = imageRequests({ chatgpt: async () => { throw httpError(400, "Your request was rejected by the safety system"); }, openai_api: async () => PICTURE });
    const error = await generate().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ImageRequestRefusedError);
    expect(String(error)).toContain("rejected by the safety system");
    expect(sent).toEqual(["chatgpt"]);
    expect(settled).toEqual([]);
  });

  test("a refused login ends the request with the provider's reason and tries no other account", async () => {
    const { generate, sent, settled } = imageRequests({ chatgpt: async () => { throw httpError(401, "Your session has expired"); }, openai_api: async () => PICTURE });
    const error = await generate().catch((cause: unknown) => cause);
    expect(String(error)).toContain("Your session has expired");
    expect(String(error)).toContain("/auth");
    expect(sent).toEqual(["chatgpt"]);
    expect(settled).toEqual([]);
  });

  test("a refused login on a provider that keeps one account moves to another provider", async () => {
    const { generate, sent, settled } = imageRequests({ chatgpt: async () => { throw httpError(401, "Your session has expired"); }, openai_api: async () => PICTURE }, {}, { chatGptNeverRotates: true });
    expect(await generate()).toBe(PICTURE);
    expect(sent).toEqual(["chatgpt", "openai_api"]);
    expect(settled).toHaveLength(1);
  });

  test("a stop that lands before the request leaves sends nothing and charges nothing", async () => {
    const stop = new AbortController();
    const { generate, sent, settled } = imageRequests({ openai_api: async () => PICTURE }, {}, { onBegin: () => { stop.abort(); } });
    const error = await generate(stop.signal).catch((cause: unknown) => cause);
    expect(error).not.toBeInstanceOf(ImageOutcomeUnknownError);
    expect(sent).toEqual([]);
    expect(settled).toEqual([]);
  });

  test("every exit releases its attempt, also when the usage cannot be saved", async () => {
    const strict = new QuotaCoordinationError({ message: "no authority", provider: "chatgpt", reason: "SQLITE_BUSY" });
    for (const [answer, failsAt] of [
      [async () => PICTURE, "checkpoint"],
      [async () => { throw strict; }, undefined],
      [async () => PICTURE, "begin"],
    ] as const) {
      const attempts: string[] = [];
      const { generate } = imageRequests({ openai_api: answer }, {}, {
        onBegin: (attemptId) => { attempts.push(attemptId); if (failsAt === "begin") throw new Error("disk unavailable"); },
        onCheckpoint: () => { if (failsAt === "checkpoint") throw new Error("disk unavailable"); },
      });
      await generate().catch(() => {});
      expect(attempts).toHaveLength(1);
      expect(attempts.map(isUsageAttemptLive)).toEqual([false]);
    }
  });

  test("a priced picture settles with its price", async () => {
    const price = { kind: "priced", estimatedUsd: 0.04, rateCard: { inputPerMillionUsd: 5 }, provenance: "live" } as const;
    const { generate, settled } = imageRequests({ openai_api: async () => ({ png: PICTURE.png, usage: { inputTokens: 12, outputTokens: 300, price } }) });
    await generate();
    expect(settled).toMatchObject([{ coverage: "complete", price }]);
  });

  test("a throttled sole account states its own time in the message, the recovery, and the copy", async () => {
    const before = Date.now();
    const { generate } = imageRequests({ openai_api: async () => { throw new LlmStreamError("Rate limit reached", "rate_limit", 42_000, { cause: httpError(429, "Rate limit reached") }); } });
    const error = await generate().catch((cause: unknown) => cause);
    if (!(error instanceof AllCandidatesExhaustedError) || error.recovery.kind !== "at") throw new Error("expected an exhausted chain with a time");
    expect(error.recovery.hold).toEqual({ kind: "rate_limit" });
    expect(error.recovery.atMs).toBeGreaterThanOrEqual(before + 42_000);
    expect(error.recovery.atMs).toBeLessThanOrEqual(Date.now() + 42_000);
    expect(error.message).toContain(new Date(error.recovery.atMs).toISOString());
    expect(error.copy?.message).toContain(new Date(error.recovery.atMs).toLocaleString());
  });

  test("a recognized secret in the prompt is masked before the prompt leaves", async () => {
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const { generate, prompts } = imageRequests({ openai_api: async () => PICTURE });
    await generate(undefined, { prompt: `a harbor ${secret}` });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toStartWith("a harbor ");
    expect(prompts[0]).not.toContain(secret);
  });

  test("a recheck that another request holds fails the picture at once instead of waiting", async () => {
    const { generate, sent, availability } = imageRequests({ openai_api: async () => PICTURE });
    availability.genericQuotaStanding = () => ({ kind: "recheck_pending", untilMs: Date.now() + 30_000, revision: 1 });
    availability.waitForChange = async () => { throw new Error("the picture waited for an account"); };
    expect(String(await generate().catch((cause: unknown) => cause))).toContain("another request is checking whether it can serve again");
    expect(sent).toEqual([]);
  });

  test("the standing names who can connect while no account declares a route", () => {
    expect(imageRequests({ openai_api: async () => PICTURE }).images.standing()).toMatchObject({ kind: "connected" });
    const none = imageRequests({}).images.standing();
    expect(none).toMatchObject({ kind: "unavailable" });
    expect(none.kind === "unavailable" ? none.reason : "").toContain("OpenAI API Key");
  });
});

describe("the durable records of an image request", () => {
  const temporaryDirectory = temporaryDirectories();
  const SESSION = "chat";
  const identity = { providerSessionKey: "session", conversationId: "conversation" };

  /** One session's store, with the audit and the usage settlement that a chat's turn gives to its modules. */
  function session(name: string) {
    const store = createSqliteEventStore(join(temporaryDirectory(`flywheel-image-${name}-`), "events.sqlite"));
    const writer = createSessionFactWriter({ sessionId: SESSION, writer: asAsyncEventWriter(store) });
    const ledger: UsageEntry[] = [];
    const options = {
      owner: { kind: "session" as const, sessionId: SESSION }, reader: asAsyncEventReadSurface(store), writer,
      acquireAuthority: async (profileId: string) => ({ profileId, authorityIncarnation: "i", append: async (entry: UsageEntry) => { ledger.push(entry); return { kind: "appended" as const }; }, release: async () => {} }),
    };
    return {
      writer, ledger,
      audit: createProviderRequestAuditWriter({ owner: options.owner, sessionId: SESSION, writer, identity, promptKind: "chat" }),
      usage: { settlement: createSessionUsageSettlement(options), profileId: "default", budgetStreamId: SESSION, identity },
      recover: () => recoverSessionUsageSettlements(options, createSessionUsageSettlement(options)),
      facts: () => store.read({ sessionId: SESSION }),
      cells: () => store.readInFlight(SESSION, "usage.settlement"),
      [Symbol.dispose]: () => { writer.dispose(); store.close(); },
    };
  }

  test("each attempt is durable before it leaves, closes with its outcome, and reads as no chat request", async () => {
    using chat = session("audit");
    const beforeEachRequest: string[][] = [];
    const seen = () => { beforeEachRequest.push(chat.facts().map(({ type }) => type)); };
    const reference = twoColorPng(8, 8);
    const { generate } = imageRequests({
      chatgpt: async () => { seen(); throw httpError(429, "You exceeded your current quota for a harbor", "insufficient_quota"); },
      openai_api: async () => { seen(); return PICTURE; },
    }, {}, { audit: chat.audit, usage: chat.usage });
    await generate(undefined, { prompt: "a harbor at dusk", size: { width: 1024, height: 1536 }, references: [{ mediaType: "image/png", data: reference }] });

    const attempt = ["model.image.requested", "model.request.dispatched"];
    expect(beforeEachRequest).toEqual([attempt, [...attempt, "model.response_received", ...attempt]]);
    const facts = chat.facts();
    const audit = loadProviderRequestAuditFromEvents(facts);
    const image = { size: { width: 1024, height: 1536 }, references: [{ bytes: Buffer.from(reference, "base64").byteLength, sha256: new Bun.CryptoHasher("sha256").update(Buffer.from(reference, "base64")).digest("hex") }] };
    expect(audit).toMatchObject([
      { image, request: { model: "gpt-image-2", accessProvider: "chatgpt" }, dispatchState: "dispatched", completionState: "terminal", response: { outcome: "fatal_error", error: { tag: "QuotaExhaustedFailure" } } },
      { image, request: { model: "gpt-image-2", accessProvider: "openai_api" }, dispatchState: "dispatched", completionState: "terminal", response: { outcome: "ok" }, usage: { coverage: "complete", outputTokens: 300 } },
    ]);
    expect(audit.map(({ prompt, stream }) => [prompt, stream])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(chat.ledger.map(({ attemptId }) => attemptId)).toEqual([audit[1]?.requestId ?? ""]);
    // Stats lacks no speed for a request that streams nothing.
    const generation = facts.filter(({ type }) => isOneOf(GENERATION_EVIDENCE_FACT_TYPES, type)).reduce(reduceGenerationEvidence, initialGenerationEvidence());
    expect(generationStatistics(generation)).toMatchObject({ coverageComplete: true, totals: { unmeasuredRequests: 0 }, models: [] });
    const stored = JSON.stringify(facts);
    expect(stored).not.toContain("harbor");
    expect(stored).not.toContain(reference);
  });

  test("a request whose audit cannot be saved does not leave", async () => {
    using chat = session("refused");
    for (const failing of ["recordImageRequest", "recordDispatch"] as const) {
      const { generate, sent } = imageRequests({ openai_api: async () => PICTURE }, {}, { audit: { ...chat.audit, [failing]: async () => { throw new Error("disk unavailable"); } }, usage: chat.usage });
      expect(String(await generate().catch((error: unknown) => error))).toContain("disk unavailable");
      expect(sent).toEqual([]);
      expect(chat.cells()).toEqual([]);
    }
    expect(chat.ledger).toEqual([]);
  });

  test("a process that dies while the service draws leaves one record that the session's next run settles", async () => {
    using dying = session("dying");
    using next = session("next");
    const { generate } = imageRequests({ openai_api: async () => {
      // What the dead process leaves on disk at this moment is all that the next one has.
      for (const { kind, key, payload } of dying.cells()) await next.writer.putInFlight(kind, key, payload);
      return PICTURE;
    } }, {}, { audit: dying.audit, usage: dying.usage });
    await generate();
    await next.recover();
    expect(next.ledger).toMatchObject([{ coverage: "unmeasured", model: "gpt-image-2", spendMode: "direct_api" }]);
    expect(next.cells()).toEqual([]);
  });
});
