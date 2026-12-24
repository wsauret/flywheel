import { afterEach, describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { CopilotTokenRefreshError, refreshGitHubCopilotToken } from "../../../../../src/orchestration/modules/provider-github-copilot/token-refresh.js";

describe("refreshGitHubCopilotToken", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns the enterprise credentials and expiry to both callers of one shared exchange", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 1_800;
    const urls: string[] = [];
    globalThis.fetch = Object.assign(async (url: URL | Request | string) => {
      urls.push(String(url));
      return Response.json({ token: "shared-token", expires_at: expiresAt });
    }, { preconnect: originalFetch.preconnect });

    const results = await Promise.all([
      refreshGitHubCopilotToken(Redacted.make("gh-token"), "enterprise.ghe.com"),
      refreshGitHubCopilotToken(Redacted.make("gh-token"), "enterprise.ghe.com"),
    ]);

    expect(urls).toEqual(["https://api.enterprise.ghe.com/copilot_internal/v2/token"]);
    for (const tokens of results) {
      expect(Redacted.value(tokens.copilotToken)).toBe("shared-token");
      expect(tokens.expiresAtMs).toBe(expiresAt * 1_000);
      expect(Redacted.value(tokens.githubToken)).toBe("gh-token");
      expect(tokens.enterpriseDomain).toBe("enterprise.ghe.com");
    }
  });

  it("does not let one cancelled waiter abort a shared exchange", async () => {
    const response = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls += 1; return response.promise; }, { preconnect: originalFetch.preconnect });
    const controller = new AbortController();
    const first = refreshGitHubCopilotToken(Redacted.make("cancel-shared-token"), undefined, controller.signal);
    const second = refreshGitHubCopilotToken(Redacted.make("cancel-shared-token"));

    controller.abort();
    response.resolve(Response.json({ token: "surviving-token", expires_at: Math.floor(Date.now() / 1000) + 1_800 }));

    await expect(first).rejects.toBe(controller.signal.reason);
    expect(Redacted.value((await second).copilotToken)).toBe("surviving-token");
    expect(calls).toBe(1);
  });

  it("throws a typed http error that carries only a safe reason, never the raw body", async () => {
    const secretBody = "Bearer gh-token leaked back in the body";
    globalThis.fetch = Object.assign(async () => new Response(secretBody, { status: 401, statusText: "Unauthorized" }), { preconnect: originalFetch.preconnect });

    const error = await refreshGitHubCopilotToken(Redacted.make("gh-token")).then(
      () => null,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(CopilotTokenRefreshError);
    if (!(error instanceof CopilotTokenRefreshError)) throw new TypeError("Expected CopilotTokenRefreshError");
    expect(error.reason).toEqual({ kind: "http", status: 401 });
    expect(error.message).not.toContain(secretBody);
    expect(error.message).not.toContain("gh-token");
  });

  it("rejects an invalid expiry even with a valid token", async () => {
    globalThis.fetch = Object.assign(async () => Response.json({ token: "valid", expires_at: "soon" }), { preconnect: originalFetch.preconnect });
    await expect(refreshGitHubCopilotToken(Redacted.make("gh-token"))).rejects.toMatchObject({
      _tag: "CopilotTokenRefreshError", reason: { kind: "malformed_response" },
    });
  });

  it("rejects oversized response bodies and tokens", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 1_800;
    globalThis.fetch = Object.assign(async () => Response.json({ token: "valid", expires_at: expiresAt, padding: "x".repeat(300_000) }), { preconnect: originalFetch.preconnect });
    await expect(refreshGitHubCopilotToken(Redacted.make("gh-token"))).rejects.toBeInstanceOf(CopilotTokenRefreshError);
    globalThis.fetch = Object.assign(async () => Response.json({ token: "x".repeat(8_193), expires_at: expiresAt }), { preconnect: originalFetch.preconnect });
    await expect(refreshGitHubCopilotToken(Redacted.make("gh-token"))).rejects.toBeInstanceOf(CopilotTokenRefreshError);
  });
});
