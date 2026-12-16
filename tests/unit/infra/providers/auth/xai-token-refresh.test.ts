import { afterEach, describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import type { StoredTokens } from "../../../../../src/infra/providers/auth/openai/openai-auth-types.js";
import { ensureFreshXaiTokens, XaiTokenRefreshError, type XaiTokenRefreshDependencies } from "../../../../../src/orchestration/modules/provider-supergrok/token-refresh.js";

function tokens(overrides: Partial<StoredTokens> = {}): StoredTokens {
  return {
    accessToken: Redacted.make("xai-access"),
    refreshToken: Redacted.make("xai-refresh"),
    expiresAtMs: Date.now() + 3_600_000,
    ...overrides,
  };
}

interface CapturedRequest { url: string; form: URLSearchParams }

function mockTokenEndpoint(status: number, body: { [key: string]: unknown }): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ url, form: new URLSearchParams(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }, { preconnect: () => {} });
  return requests;
}

describe("ensureFreshXaiTokens", () => {
  const originalFetch = globalThis.fetch;
  const dependencies: XaiTokenRefreshDependencies = { compareAndSet: async () => true };

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("refreshes an expired token through candidate-bound compare-and-set and reuses it without another request", async () => {
    const seed = tokens({ expiresAtMs: Date.now() - 1000 });
    const requests = mockTokenEndpoint(200, { access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200 });
    let expected: StoredTokens | undefined;
    let persisted: StoredTokens | undefined;
    const fresh = await ensureFreshXaiTokens(seed, {
      compareAndSet: async (current, next) => {
        expected = current;
        persisted = next;
        return true;
      },
    });
    expect(fresh).not.toBe(seed);
    expect(Redacted.value(fresh.accessToken)).toBe("new-access");
    expect(Redacted.value(fresh.refreshToken!)).toBe("new-refresh");
    expect(expected).toBe(seed);
    expect(persisted).toBe(fresh);
    expect(requests[0]!.url).toBe("https://auth.x.ai/oauth2/token");
    expect(requests[0]!.form.get("refresh_token")).toBe("xai-refresh");
    expect(fresh.expiresAtMs).toBeGreaterThan(Date.now() + 7_000_000);
    expect(await ensureFreshXaiTokens(fresh, dependencies)).toBe(fresh);
    expect(requests).toHaveLength(1);
  });

  it("shares one exchange and retains the refresh token with a one-hour default expiry", async () => {
    const seed = tokens({ expiresAtMs: Date.now() - 1000 });
    const started = Date.now();
    const requests = mockTokenEndpoint(200, { access_token: "shared-access" });
    const [first, second] = await Promise.all([
      ensureFreshXaiTokens(seed, dependencies),
      ensureFreshXaiTokens(seed, dependencies),
    ]);
    expect(requests).toHaveLength(1);
    expect(Redacted.value(first.accessToken)).toBe("shared-access");
    expect(Redacted.value(second.accessToken)).toBe("shared-access");
    expect(Redacted.value(first.refreshToken!)).toBe("xai-refresh");
    expect(first.expiresAtMs).toBeGreaterThanOrEqual(started + 3_600_000);
    expect(first.expiresAtMs).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  it("refreshes memory-only credentials without persistence", async () => {
    mockTokenEndpoint(200, { access_token: "memory-access", expires_in: 3600 });
    let persisted = false;
    const fresh = await ensureFreshXaiTokens(tokens({ expiresAtMs: 1 }), { compareAndSet: async () => { persisted = true; return true; } }, undefined, "memory-only");
    expect(Redacted.value(fresh.accessToken)).toBe("memory-access");
    expect(persisted).toBe(false);
  });

  it("rejects access-only refresh before provider I/O", async () => {
    const requests = mockTokenEndpoint(200, { access_token: "must-not-be-used", expires_in: 3600 });
    await expect(ensureFreshXaiTokens(tokens({ expiresAtMs: 1 }), dependencies, undefined, "access-only")).rejects.toThrow("access-only credentials cannot refresh");
    expect(requests).toHaveLength(0);
  });

  it("surfaces a rejected refresh as a typed error carrying the OAuth code", async () => {
    mockTokenEndpoint(400, { error: "invalid_grant" });
    const refresh = ensureFreshXaiTokens(tokens({ expiresAtMs: 1 }), dependencies);
    await expect(refresh).rejects.toThrow(XaiTokenRefreshError);
    await expect(refresh).rejects.toMatchObject({ reason: { kind: "http", status: 400, code: "invalid_grant" } });
  });

  it("cancels only the caller that aborted a shared refresh", async () => {
    const controller = new AbortController();
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = Object.assign(() => response.promise, { preconnect: () => {} });
    const seed = tokens({ expiresAtMs: 1 });
    const refresh = ensureFreshXaiTokens(seed, dependencies, controller.signal);
    const other = ensureFreshXaiTokens(seed, dependencies);
    controller.abort(new DOMException("cancelled", "AbortError"));
    await expect(refresh).rejects.toThrow("cancelled");
    response.resolve(Response.json({ access_token: "still-fresh" }));
    expect(Redacted.value((await other).accessToken)).toBe("still-fresh");
  });

  it("fails clearly when the captured credential has no refresh token", async () => {
    const seed = tokens({ expiresAtMs: Date.now() - 1000 });
    const withoutRefresh: StoredTokens = { accessToken: seed.accessToken, refreshToken: undefined, expiresAtMs: seed.expiresAtMs };
    await expect(ensureFreshXaiTokens(withoutRefresh, dependencies)).rejects.toThrow("no refresh token");
  });
});
