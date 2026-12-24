import { describe, expect, jest, spyOn, test } from "bun:test";
import { Redacted } from "effect";
import { createChatGPTClient } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-client.js";
import { createChatGPTTokenAccessor, getConnectionChatGPTTokenAccessor } from "../../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-chatgpt.js";
import { captureProviderConnection } from "../../../../../../../src/infra/providers/auth/auth-context.js";
import { AuthStoreMutationError } from "../../../../../../../src/infra/providers/auth/store/auth-store-mutations.js";
import { authProviders } from "../../../../../../helpers/auth-context.js";

/** The request body sizes, in bytes, between which the client compresses a streamed request. */
const CHATGPT_SSE_ZSTD_MIN_BYTES = 1_024;
const CHATGPT_SSE_ZSTD_MAX_BYTES = 1_048_576;

function tokens(accountId?: string, refresh = `refresh-${accountId ?? "unknown"}`) {
  return {
    accessToken: Redacted.make(`access-${accountId}`),
    refreshToken: Redacted.make(refresh),
    expiresAtMs: Date.now() + 3_600_000,
    ...(accountId ? { accountId } : {}),
  };
}

function jwtAccessToken(accountId: string): string {
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `header.${payload}.signature`;
}

describe("ChatGPT account affinity", () => {
  test("a memory-only connection reuses one accessor and exchanges its captured token once without saving", async () => {
    const connection = captureProviderConnection({
      authDir: "/profile-must-not-be-read",
      auth: { providers: authProviders({ oauth: ["chatgpt"] }), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map([["chatgpt", [{ instanceId: "account-a", credential: { type: "oauth", access: Redacted.make("captured-access"), refresh: Redacted.make("captured-refresh"), expires: 1, accountId: "account-a" } }]]]),
      oauthPersistence: "memory-only",
    });

    const originalFetch = globalThis.fetch;
    let refreshBody = "";
    let refreshCalls = 0;
    const refreshFetch: typeof globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      refreshCalls += 1;
      refreshBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ access_token: jwtAccessToken("account-a"), refresh_token: "refreshed-refresh", expires_in: 3_600, token_type: "bearer" }), { status: 200, headers: { "content-type": "application/json" } });
    }, { preconnect: () => {} });
    globalThis.fetch = refreshFetch;

    try {
      let saves = 0;
      const compareAndSet = async () => { saves++; return true; };
      const accessor = getConnectionChatGPTTokenAccessor(connection, "account-a", compareAndSet);
      await accessor.fresh();
      const next = getConnectionChatGPTTokenAccessor(connection, "account-a", compareAndSet);
      expect(next).toBe(accessor);
      const reused = await next.fresh();
      expect(Redacted.value(reused.refreshToken!)).toBe("refreshed-refresh");
      expect(saves).toBe(0);
      expect(refreshCalls).toBe(1);
      expect(new URLSearchParams(refreshBody).get("refresh_token")).toBe("captured-refresh");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("shares one refresh exchange across account-bound accessors", async () => {
    const seed = { accessToken: Redacted.make("expired"), refreshToken: Redacted.make("shared-refresh"), expiresAtMs: 1, accountId: "shared-account" };
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = Object.assign(async () => {
      calls += 1;
      return Response.json({ access_token: jwtAccessToken("shared-account"), expires_in: 3_600, token_type: "bearer" });
    }, { preconnect: () => {} });
    try {
      const first = createChatGPTTokenAccessor({ seed, persistence: "memory-only" });
      const second = createChatGPTTokenAccessor({ seed, persistence: "memory-only" });
      const results = await Promise.all([first.fresh(), second.fresh()]);
      expect(calls).toBe(1);
      expect(results.map((result) => Redacted.value(result.accessToken))).toEqual([jwtAccessToken("shared-account"), jwtAccessToken("shared-account")]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an expired access-only delegation cannot exchange or save a credential", async () => {
    const expiredSeed = { accessToken: Redacted.make("delegated-access"), refreshToken: Redacted.make("delegated-refresh"), expiresAtMs: 1, accountId: "account-a" };
    const originalFetch = globalThis.fetch;
    let refreshCalls = 0;
    globalThis.fetch = Object.assign(async () => {
      refreshCalls += 1;
      throw new Error("access-only delegation must not refresh");
    }, { preconnect: () => {} });

    try {
      let saves = 0;
      const accessor = createChatGPTTokenAccessor({ seed: expiredSeed, persistence: "access-only", compareAndSet: async () => { saves++; return true; } });
      await expect(accessor.fresh()).rejects.toThrow("delegated ChatGPT access token expired");
      expect(refreshCalls).toBe(0);
      expect(saves).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects a refreshed access token for another account before persistence", async () => {
    const seed = { accessToken: Redacted.make("captured-access"), refreshToken: Redacted.make("captured-refresh"), expiresAtMs: 1, accountId: "account-a" };
    const originalFetch = globalThis.fetch;
    let persisted = false;
    globalThis.fetch = Object.assign(async () => Response.json({ access_token: jwtAccessToken("account-b"), refresh_token: "rotated-refresh", expires_in: 3_600, token_type: "bearer" }), { preconnect: () => {} });
    const accessor = createChatGPTTokenAccessor({
      seed,
      persistence: "profile",
      compareAndSet: async () => { persisted = true; return true; },
    });
    try {
      await expect(accessor.fresh()).rejects.toThrow("different or unknown account");
      expect(persisted).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a stop during the refresh exchange still saves the rotated token, and the next request uses it", async () => {
    const seed = { accessToken: Redacted.make("captured-access"), refreshToken: Redacted.make("stopped-refresh"), expiresAtMs: 1, accountId: "account-a" };
    const sent: string[] = [];
    const answer = Promise.withResolvers<void>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "");
      await answer.promise;
      return Response.json({ access_token: jwtAccessToken("account-a"), refresh_token: "rotated-refresh", expires_in: 3_600, token_type: "bearer" });
    }, { preconnect: () => {} });
    let saved = "stopped-refresh";
    const written = Promise.withResolvers<string>();
    const accessor = createChatGPTTokenAccessor({
      seed,
      persistence: "profile",
      compareAndSet: async (expected, next) => {
        if (Redacted.value(expected.refreshToken!) !== saved) return false;
        saved = Redacted.value(next.refreshToken!);
        written.resolve(Redacted.value(next.accessToken));
        return true;
      },
    });
    try {
      const stop = new AbortController();
      const reason = new Error("the turn was stopped");
      const stopped = accessor.fresh({ signal: stop.signal, caller: "model request" });
      stop.abort(reason);
      await expect(stopped).rejects.toBe(reason);
      answer.resolve();
      expect(await written.promise).toBe(jwtAccessToken("account-a"));
      expect(saved).toBe("rotated-refresh");
      const next = await accessor.fresh({ caller: "model request" });
      expect(Redacted.value(next.refreshToken!)).toBe("rotated-refresh");
      expect(sent).toEqual(["stopped-refresh"]);
    } finally {
      answer.resolve();
      globalThis.fetch = originalFetch;
    }
  });

  test("a refused save surfaces the storage condition until repair, and the capture after repair saves the rotated token without a second exchange", async () => {
    const seed = () => ({ accessToken: Redacted.make("captured-access"), refreshToken: Redacted.make("unsaved-refresh"), expiresAtMs: 1, accountId: "account-a" });
    const sent: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "");
      return Response.json({ access_token: jwtAccessToken("account-a"), refresh_token: "rotated-refresh", expires_in: 3_600, token_type: "bearer" });
    }, { preconnect: () => {} });
    let saved = "unsaved-refresh";
    let refusal: AuthStoreMutationError | undefined = new AuthStoreMutationError([]);
    const compareAndSet = async (expected: { refreshToken?: Redacted.Redacted<string> }, next: { refreshToken?: Redacted.Redacted<string> }) => {
      if (refusal !== undefined) throw refusal;
      if (Redacted.value(expected.refreshToken!) !== saved) return false;
      saved = Redacted.value(next.refreshToken!);
      return true;
    };
    try {
      const condition = refusal;
      const refused = createChatGPTTokenAccessor({ seed: seed(), persistence: "profile", compareAndSet });
      await expect(refused.fresh({ caller: "model request" })).rejects.toBe(condition);
      await expect(refused.fresh({ caller: "model request" })).rejects.toBe(condition);
      refusal = undefined;
      // The store still holds the consumed token, so the capture after repair is seeded with it.
      const recaptured = createChatGPTTokenAccessor({ seed: seed(), persistence: "profile", compareAndSet });
      const repaired = await recaptured.fresh({ caller: "model request" });
      expect(Redacted.value(repaired.refreshToken!)).toBe("rotated-refresh");
      expect(saved).toBe("rotated-refresh");
      expect(sent).toEqual(["unsaved-refresh"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  describe("refresh deadline", () => {
    // Each case uses its own refresh token, so the shared refresh exchange of
    // one case never answers another.
    async function refreshUnderDeadline(refreshToken: string, answer: (release: Promise<void>) => Promise<Response>, act: (refresh: Promise<unknown>, controller: AbortController) => Promise<void>) {
      const seed = { accessToken: Redacted.make("expired"), refreshToken: Redacted.make(refreshToken), expiresAtMs: 1, accountId: "account-a" };
      const controller = new AbortController();
      const added = spyOn(controller.signal, "addEventListener");
      const removed = spyOn(controller.signal, "removeEventListener");
      const release = Promise.withResolvers<void>();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(async () => answer(release.promise), { preconnect: () => {} });
      jest.useFakeTimers();
      const timers = spyOn(globalThis, "setTimeout");
      const cleared = spyOn(globalThis, "clearTimeout");
      try {
        const accessor = createChatGPTTokenAccessor({ seed, persistence: "memory-only" });
        await act(accessor.fresh({ signal: controller.signal }), controller);
        const deadlines = timers.mock.calls.flatMap(([, delay], index) => delay === 30_000 ? [timers.mock.results[index]!.value] : []);
        expect(deadlines).toHaveLength(1);
        expect(cleared).toHaveBeenCalledWith(deadlines[0]);
        expect(added).toHaveBeenCalledTimes(1);
        expect(removed).toHaveBeenCalledWith("abort", added.mock.calls[0]![1]);
      } finally {
        timers.mockRestore();
        cleared.mockRestore();
        jest.useRealTimers();
        release.resolve();
        globalThis.fetch = originalFetch;
      }
    }
    const answered = async () => Response.json({ access_token: jwtAccessToken("account-a"), expires_in: 3_600, token_type: "bearer" });
    const unanswered = async (release: Promise<void>) => { await release; return Response.json({ error: "released" }, { status: 400 }); };

    test("a refresh that answers leaves no timer or abort listener behind", async () => {
      await refreshUnderDeadline("deadline-answered", answered, async (refresh) => { await refresh; });
    });

    test("a refused refresh leaves no timer or abort listener behind", async () => {
      await refreshUnderDeadline("deadline-refused", async () => Response.json({ error: "invalid_grant" }, { status: 400 }), async (refresh) => {
        await expect(refresh).rejects.toBeDefined();
      });
    });

    test("a cancelled refresh fails with the abort reason and leaves no timer or abort listener behind", async () => {
      const reason = new Error("the turn was stopped");
      await refreshUnderDeadline("deadline-cancelled", unanswered, async (refresh, controller) => {
        controller.abort(reason);
        await expect(refresh).rejects.toBe(reason);
      });
    });

    test("a refresh that does not answer within its bound fails as timed out and leaves no abort listener behind", async () => {
      await refreshUnderDeadline("deadline-timed-out", unanswered, async (refresh) => {
        jest.advanceTimersByTime(30_000);
        await expect(refresh).rejects.toThrow("Token refresh timed out");
      });
    });
  });

  test("uses a tolerant access-token account fallback for SSE headers", async () => {
    const calls: RequestInit[] = [];
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens(), accessToken: Redacted.make(jwtAccessToken("token-account")) },
      oauthPersistence: "profile",
      transportFetch: async (_url, init) => {
        calls.push(init ?? {});
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    await client.responses.create({ model: "gpt-test", input: "hello", stream: true });
    expect(new Headers(calls[0]?.headers).get("chatgpt-account-id")).toBe("token-account");
  });

  test("compresses one eligible SSE request with zstd and removes the stale content length", async () => {
    const bodies: Array<BodyInit | null | undefined> = [];
    const headers: Headers[] = [];
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens("account-a") },
      oauthPersistence: "profile",
      transportFetch: async (_url, init) => {
        bodies.push(init?.body);
        headers.push(new Headers(init?.headers));
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    const input = "x".repeat(CHATGPT_SSE_ZSTD_MIN_BYTES);
    await client.responses.create({ model: "gpt-test", input, stream: true }, { headers: { "content-length": "9999" } });
    expect(bodies).toHaveLength(1);
    expect(headers[0]?.get("content-encoding")).toBe("zstd");
    expect(headers[0]?.has("content-length")).toBe(false);
    expect(bodies[0]).toBeInstanceOf(Uint8Array);
    const body = bodies[0];
    if (!(body instanceof Uint8Array)) throw new TypeError("expected compressed body");
    const decoded = new TextDecoder().decode(Bun.zstdDecompressSync(body));
    expect(decoded).toContain(input);
  });

  test("sends the exact original body once below the compression minimum", async () => {
    const bodies: Array<BodyInit | null | undefined> = [];
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens("account-a") },
      oauthPersistence: "profile",
      transportFetch: async (_url, init) => {
        bodies.push(init?.body);
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    await client.responses.create({ model: "gpt-test", input: "x", stream: true });
    expect(bodies).toHaveLength(1);
    expect(typeof bodies[0]).toBe("string");
    expect(bodies[0]).toContain('"input":"x"');
  });

  test("sends the exact original body once above the compression maximum", async () => {
    const bodies: Array<BodyInit | null | undefined> = [];
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens("account-a") }, oauthPersistence: "profile",
      transportFetch: async (_url, init) => { bodies.push(init?.body); return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }); },
    });
    const input = "x".repeat(CHATGPT_SSE_ZSTD_MAX_BYTES + 1);
    await client.responses.create({ model: "gpt-test", input, stream: true });
    expect(bodies).toHaveLength(1);
    expect(typeof bodies[0]).toBe("string");
    expect(bodies[0]).toContain(input);
  });

  test("uses the exact original body once when compression throws", async () => {
    const compress = spyOn(Bun, "zstdCompressSync").mockImplementation(() => { throw new Error("unavailable"); });
    const bodies: Array<BodyInit | null | undefined> = [];
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens("account-a") }, oauthPersistence: "profile",
      transportFetch: async (_url, init) => { bodies.push(init?.body); return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }); },
    });
    try {
      const input = "x".repeat(CHATGPT_SSE_ZSTD_MIN_BYTES);
      await client.responses.create({ model: "gpt-test", input, stream: true });
      expect(bodies).toHaveLength(1);
      expect(typeof bodies[0]).toBe("string");
      expect(bodies[0]).toContain(input);
    } finally { compress.mockRestore(); }
  });

  test("does not resend plain text when the compressed fetch rejects", async () => {
    const encodings: Array<string | null> = [];
    const rejected = new Error("network rejected");
    const client = createChatGPTClient({
      auth: { kind: "chatgpt", ...tokens("account-a") }, oauthPersistence: "profile",
      transportFetch: async (_url, init) => {
        encodings.push(new Headers(init?.headers).get("content-encoding"));
        throw rejected;
      },
    });
    let failure: unknown;
    try {
      await client.responses.create({ model: "gpt-test", input: "x".repeat(CHATGPT_SSE_ZSTD_MIN_BYTES), stream: true });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ cause: rejected });
    expect(encodings).toEqual(["zstd"]);
  });
});