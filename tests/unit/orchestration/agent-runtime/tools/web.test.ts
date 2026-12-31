import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Redacted } from "effect";
import { appendCredentialInstanceWithReceipt } from "../../../../../src/infra/providers/auth/store/auth-store-mutations.js";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import { CHATGPT_BACKEND_API_BASE } from "../../../../../src/infra/providers/auth/openai/openai-auth-types.js";
import type { AuthContext } from "../../../../../src/infra/providers/auth/auth-context.js";
import { resultDisplayText } from "../../../../../src/infra/substrate/output/projector/structured-event-tool-results.js";
import { redactDeep } from "../../../../../src/infra/redact-secrets.js";
import { boundCanonicalDetails } from "../../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-result-bounds.js";
import { createWebTool } from "../../../../../src/orchestration/agent-runtime/tools/web.js";
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime.js";
import { planToolExposure } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { executePreparedTool, prepareToolCall } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { admitEveryTool, testKernelToolDeps } from "../../../../helpers/request-tool-surface.js";
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js";
import type { ModuleId } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import type { RuntimeToolInput, DispatchedToolContext } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { UNKNOWN_REFERENCE, WebSearchError, type WebSearchPort, type WebSearchProvider, type WebSearchResponse } from "../../../../../src/orchestration/agent-runtime/web-search/types.js";
import { createChatGptWebSearch } from "../../../../../src/orchestration/agent-runtime/web-search/chatgpt.js";
import { createExaWebSearch } from "../../../../../src/orchestration/agent-runtime/web-search/exa.js";
import { createWebSearch } from "../../../../../src/orchestration/agent-runtime/web-search/select.js";
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js";
import { makeContext } from "./_fixtures.js";
import { authProviders } from "../../../../helpers/auth-context.js";

const { userDataRoot } = testDirectories(process.cwd());

function authContext(chatgptConfigured: boolean): AuthContext {
  return {
    providers: authProviders(chatgptConfigured ? { oauth: ["chatgpt"] } : {}),
    credentialLineages: {}, droppedCredentials: [],
  };
}

function capability(overrides?: Partial<WebSearchPort>): WebSearchPort {
  return {
    available: () => true,
    run: async () => ({ results: [], outcomes: [] }),
    ...overrides,
  };
}

function context(): DispatchedToolContext {
  return makeContext({ artifactScopeId: "session-1", sessionId: "session-1" });
}

/** One request planned over a web runtime that resolves to the given port, for a tree whose modules `disabled`
 *  leaves off. */
function plan(port?: WebSearchPort, selected?: ReadonlySet<string>, disabled: readonly ModuleId[] = []) {
  return planToolExposure({
    kernel: testKernelToolDeps({ userDataRoot, moduleSnapshot: composeFirstPartyModules(undefined, disabled) }),
    modules: composeModuleRuntimes(port ? [["web", () => port]] : []),
    ...(selected ? { selected } : {}),
  });
}

describe("web tool exposure", () => {
  it("is advertised when the web provider is available", async () => {
    expect((await plan(capability())).tools.has("web")).toBe(true);
  });

  it("is omitted with the credential named when there is no login", async () => {
    const planned = await plan(capability({ available: () => false }));
    expect(planned.tools.has("web")).toBe(false);
    expect(planned.omitted).toContainEqual({ name: "web", reason: "no web search provider available (connect ChatGPT or Exa in /auth)" });
  });

  it("names only the web backends that the tree holds in its omission reason", async () => {
    const unavailable = capability({ available: () => false });
    expect((await plan(unavailable, undefined, ["web-chatgpt"])).omitted).toContainEqual({ name: "web", reason: "no web search provider available (connect Exa in /auth)" });
    expect((await plan(unavailable, undefined, ["web-chatgpt", "web-exa"])).omitted).toContainEqual({ name: "web", reason: "no web search provider available (turn on a web retrieval backend in Settings)" });
  });

  it("is omitted when a selected allowlist does not name it, even with an available provider", async () => {
    const planned = await plan(capability(), new Set<string>());
    expect(planned.tools.has("web")).toBe(false);
    expect(planned.omitted).toContainEqual({ name: "web", reason: "not in selected allowlist" });
  });
});

describe("web tool execution", () => {
  it("refuses a call that names no operation", async () => {
    const result = await createWebTool(capability()).execute({}, context());
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("at least one operation");
  });

  it("shows the top ten results with reference IDs and reports omitted hits", async () => {
    const response: WebSearchResponse = {
      results: [
        { refId: "turn0search0", title: "Bun", url: "https://bun.com/", snippet: "A fast runtime" },
        ...Array.from({ length: 11 }, (_, i) => ({ url: `https://r${i}/` })),
      ],
      outcomes: [{ operation: { kind: "search_query", q: "bun" } }],
    };
    const tool = createWebTool(capability({ run: async () => response }));
    const result = await tool.execute({ search_query: [{ q: "bun" }] }, context());
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("1. Bun [turn0search0]");
    const display = resultDisplayText(result.details);
    expect(display).toStartWith("Bun\nhttps://bun.com/\nA fast runtime\n\nhttps://r0/");
    expect(display).toEndWith("https://r8/");
    expect(display).not.toMatch(/turn0search0|ref_id|refine the query/);
    expect(result.content).toContain("https://bun.com/");
    expect(result.content).toContain("A fast runtime");
    expect(result.content).toContain("10. https://r8/");
    expect(result.content).not.toContain("https://r9/");
    expect(result.content).toContain("(2 lower-ranked results omitted; refine the query to surface others)");
    expect(result.scriptValue).toEqual({ results: response.results, output: undefined, failures: [] });
  });
});

// ARCH-TOOLS-071, PI-INTERACTION-222
describe("web operation outcomes", () => {
  const search = { kind: "search_query", q: "exa contents" } as const;
  const openRef = { kind: "open", ref_id: "search4" } as const;
  const openUrl = { kind: "open", ref_id: "https://example.com/missing" } as const;
  const missing = { operation: openUrl, url: "https://example.com/missing", failure: "page not found (404)" };
  const run = (response: WebSearchResponse) => createWebTool(capability({ run: async () => response }))
    .execute({ search_query: [{ q: search.q }], open: [{ ref_id: openRef.ref_id }] }, context());

  it("keeps a failed reference's recovery instructions only in the model result beside search hits", async () => {
    const result = await run({ results: [{ title: "Docs", url: "https://example.com/" }], outcomes: [
      { operation: search }, { operation: openRef, failure: UNKNOWN_REFERENCE },
    ] });
    expect(result.content).toContain("Could not open search4");
    expect(result.content).toContain("Use a ref_id");
    const display = resultDisplayText(result.details);
    expect(display).toContain("reference is not known");
    expect(display).not.toMatch(/search4|ref_id/);
  });

  it("keeps the readable page and masks secrets before bounding a long mixed result", async () => {
    const result = await run({ results: [{ title: "Docs", snippet: "Bearer\nsyntheticCredential1234" }], output: 'Guide "example"\n' + "a\n".repeat(20_000), outcomes: [
      { operation: search }, { operation: openRef, failure: UNKNOWN_REFERENCE }, { operation: { kind: "open", ref_id: "https://example.com" } },
    ] });
    const details = boundCanonicalDetails(redactDeep(result.details));
    expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(30_000);
    expect(JSON.stringify(details)).not.toContain("syntheticCredential1234");
    const display = resultDisplayText(details);
    expect(display).toContain('Guide "example"');
    expect(display).toContain("reference is not known");
    expect(display).not.toMatch(/ref_id|search4/);
    expect(display).toEndWith("[Output truncated]");
  });

  it("keeps what worked, leads with each failed operation, and names the page of the first operation", async () => {
    const result = await run({ results: [], output: "Contents API text", outcomes: [
      { operation: openRef, title: "Contents API - Exa", url: "https://exa.ai/docs" }, missing,
      { operation: { kind: "find", ref_id: "view5", pattern: "status" }, failure: "the page is not accessible" },
      { operation: { kind: "click", ref_id: "view5", id: 3 }, url: "https://a.com/x", failure: "crawl timeout (408)" },
    ] });
    const failures = [
      "Could not open https://example.com/missing: page not found (404).",
      'Could not find "status" in view5: the page is not accessible.',
      "Could not follow link 3 in view5 to https://a.com/x: crawl timeout (408).",
    ];
    expect(result).toEqual({
      outcome: "ok", details: { targetName: "Contents API - Exa", displayContent: expect.stringContaining("Contents API text") }, content: [...failures, "", "Contents API text"].join("\n"),
      scriptValue: { results: [], output: "Contents API text", failures },
    });
  });

  it("fails only when every operation failed", async () => {
    expect(await run({ results: [], outcomes: [{ operation: search, failure: "Exa returned 500" }, missing] })).toEqual({
      details: { displayContent: "Could not open https://example.com/missing: page not found (404)." },
      outcome: "error", content: 'Could not search for "exa contents": Exa returned 500.\nCould not open https://example.com/missing: page not found (404).',
    });
    // The row of a call that starts with a page names that page by its address when it has no title.
    expect(await run({ results: [], outcomes: [missing] })).toMatchObject({ outcome: "error", details: { targetName: "https://example.com/missing" } });
    // A search without hits worked, and the row of a call that starts with a search names no page.
    expect(await run({ results: [], outcomes: [{ operation: search }, missing] })).toEqual({
      details: { displayContent: expect.stringContaining("No results for") },
      outcome: "ok", content: 'Could not open https://example.com/missing: page not found (404).\n\nNo results for "exa contents".',
      scriptValue: { results: [], output: undefined, failures: ["Could not open https://example.com/missing: page not found (404)."] },
    });
  });
});

describe("web call conversion", () => {
  /** One call as dispatch runs it, with the command that reached the provider. */
  async function dispatched(input: RuntimeToolInput) {
    const commands: unknown[] = [];
    const planned = await plan(capability({ run: async (command) => { commands.push(command); return { results: [], output: "page", outcomes: [{ operation: { kind: "search_query", q: "x" } }] }; } }));
    const result = await executePreparedTool(prepareToolCall({ id: "call", name: "web", input }, planned.tools, admitEveryTool), context());
    return { commands, result };
  }

  it("runs a call that names its one operation in an action field, and tells the agent how it was read", async () => {
    expect(await dispatched({ action: "search", query: "bun release notes" })).toMatchObject({
      commands: [{ search_query: [{ q: "bun release notes" }] }],
      result: { outcome: "ok", content: 'Note: `action: "search"` with `query` was read as one entry of `search_query`.\npage' },
    });
    expect(await dispatched({ action: "open", url: "https://a.com/x" })).toMatchObject({
      commands: [{ open: [{ ref_id: "https://a.com/x" }] }],
      result: { outcome: "ok", content: 'Note: `action: "open"` with `url` was read as one entry of `open`.\npage' },
    });
  });

  it("reads alternate keys in mixed operation lists and reports the keys without their values", async () => {
    const { commands, result } = await dispatched({
      search_query: [{ q: "bun" }, { query: "releases", recency: "5", domains: ["bun.com"] }],
      open: '[{"url":"https://bun.com/blog","line":"12"}]',
      find: { url: "view3", text: "updates" },
      click: [{ url: "view4", id: "0" }],
      response_length: "short",
    });
    expect(commands).toEqual([{
      search_query: [{ q: "bun" }, { q: "releases", recency: 5, domains: ["bun.com"] }],
      open: [{ ref_id: "https://bun.com/blog", lineno: 12 }],
      find: [{ ref_id: "view3", pattern: "updates" }],
      click: [{ ref_id: "view4", id: 0 }],
      response_length: "short",
    }]);
    expect(result.outcome).toBe("ok");
    for (const [path, from, to] of [
      ["search_query.1", "query", "q"], ["open.0", "url", "ref_id"], ["open.0", "line", "lineno"],
      ["find.0", "url", "ref_id"], ["find.0", "text", "pattern"], ["click.0", "url", "ref_id"],
    ]) expect(result.content).toContain(`\`${path}.${from}\` was read as \`${path}.${to}\``);
    expect(result.content).not.toMatch(/bun|releases|view3|updates|view4|12/);
  });

  it("refuses a call whose operation is not clear and returns the contract", async () => {
    for (const input of [
      { action: "search", url: "https://a.com/x" }, { action: "search", query: "x", open: [{ ref_id: "search1" }] }, { action: "open", url: "" }, { action: "find", query: "x" },
      { search_query: [{ q: "a", query: "b" }] },
      { open: [{ url: "view1", ref_id: "view2" }] },
      { open: [{ ref_id: "view1", line: 1, lineno: 2 }] },
      { find: [{ url: "view1", text: "a", pattern: "b" }] },
      { search_query: [{ query: "a" }, { q: "b", limit: 1 }] },
      { open: [{ url: "view1", line: "1.5" }] },
      { find: [{ url: "view1", text: "a" }, null] },
    ]) {
      const { commands, result } = await dispatched(input);
      expect(commands).toEqual([]);
      expect(result).toMatchObject({ outcome: "error", content: expect.stringContaining("Contract of the web tool.") });
    }
  });
});

describe("web provider request capture", () => {
  function provider(id: "chatgpt" | "exa", available: () => boolean, run: () => Promise<WebSearchResponse>): WebSearchProvider {
    return { id, available, run };
  }

  it("uses the captured preference while checking current availability", async () => {
    const ran: string[] = [];
    let exaAvailable = false;
    const search = createWebSearch({
      preference: "exa",
      providers: [
        provider("chatgpt", () => true, async () => { ran.push("chatgpt"); return { results: [], outcomes: [] }; }),
        provider("exa", () => exaAvailable, async () => { ran.push("exa"); return { results: [], outcomes: [] }; }),
      ],
    });

    await search.run({ search_query: [{ q: "first" }] }, { retrievalSessionId: "s" });
    exaAvailable = true;
    await search.run({ search_query: [{ q: "second" }] }, { retrievalSessionId: "s" });

    expect(ran).toEqual(["chatgpt", "exa"]);
  });

  it("surfaces the selected provider failure without invoking the fallback", async () => {
    let fallbackCalls = 0;
    const search = createWebSearch({
      preference: "exa",
      providers: [
        provider("chatgpt", () => true, async () => { fallbackCalls += 1; return { results: [], outcomes: [] }; }),
        provider("exa", () => true, async () => { throw new WebSearchError("exa request failed"); }),
      ],
    });

    const result = await createWebTool(search).execute({ search_query: [{ q: "x" }] }, context());
    expect(result).toEqual({ outcome: "error", content: "web search failed: exa request failed", details: { displayContent: "" } });
    expect(fallbackCalls).toBe(0);
  });
});

describe("chatgpt web search boundary", () => {
  const temporaryDirectory = temporaryDirectories();
  const classifySlot = (providerId: string) => providerId === "chatgpt" ? "subscription" as const : "metered" as const;
  async function authDirWithLogin(): Promise<string> {
    // The auth store keeps its profile locks beside the profile directory. A child
    // profile directory keeps those locks inside the temporary directory.
    const dir = join(temporaryDirectory("web-search-auth-"), "default");
    await mkdir(dir);
    await appendCredentialInstanceWithReceipt("chatgpt", { id: "chatgpt-account", identity: "acct-1", credential: { type: "oauth", access: "test-access", refresh: "test-refresh", expires: Date.now() + 3_600_000, accountId: "acct-1" } }, dir, classifySlot);
    return dir;
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  it("reports unavailable without a stored ChatGPT credential", () => {
    expect(createChatGptWebSearch("/scratch/does-not-exist", classifySlot).available()).toBe(false);
  });

  function injectedSearch(fetchResponse: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
    const connection = captureProviderConnection({
      authDir: "/profile-must-not-be-read",
      auth: authContext(true),
      subscriptionCredentials: new Map([["chatgpt", [{ instanceId: "injected-account", credential: { type: "oauth", access: Redacted.make("injected-access"), refresh: Redacted.make("injected-refresh"), expires: Date.now() + 3_600_000, accountId: "injected-account" } }]]]),
      oauthPersistence: "memory-only",
    });
    return createChatGptWebSearch(connection.authDir, classifySlot, {
      fetchImpl: Object.assign(fetchResponse, { preconnect: () => {} }),
      retryDelayMs: 1,
    }, connection);
  }

  it("sends a scoped query with an injected credential and names the empty result", async () => {
    let request: RequestInit | undefined;
    const search = injectedSearch(async (_url, init) => {
      request = init;
      return jsonResponse({ results: [] });
    });

    expect(search.available()).toBe(true);
    const toolContext = Object.assign(context(), { artifactScopeId: "artifact-1", retrievalSessionId: "retrieval-1" });
    const result = await createWebTool(search).execute({ search_query: [{ q: "bun releases" }] }, toolContext);
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer injected-access");
    expect(JSON.parse(String(request?.body))).toMatchObject({ id: "retrieval-1", commands: { search_query: [{ q: "bun releases" }] } });
    expect(result).toMatchObject({ outcome: "ok", content: 'No results for "bun releases".' });
  });

  it("never falls back to a stored credential when the injected connection has none", async () => {
    const authDir = await authDirWithLogin();
    const connection = captureProviderConnection({
      authDir,
      auth: authContext(false),
      subscriptionCredentials: new Map(),
      oauthPersistence: "access-only",
    });
    let fetched = false;
    const search = createChatGptWebSearch(authDir, classifySlot, {
      fetchImpl: Object.assign(async () => {
        fetched = true;
        return jsonResponse({ results: [] });
      }, { preconnect: () => {} }),
    }, connection);

    expect(search.available()).toBe(false);
    await expect(search.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "injected" })).rejects.toThrow("requires exactly one saved ChatGPT account");
    expect(fetched).toBe(false);
  });

  it("refuses several ChatGPT accounts and says so wherever web search is unavailable", async () => {
    const credential = (accountId: string) => ({ type: "oauth" as const, access: Redacted.make(`${accountId}-access`), expires: Date.now() + 3_600_000, accountId });
    const connection = captureProviderConnection({
      authDir: "/profile-must-not-be-read",
      auth: authContext(true),
      subscriptionCredentials: new Map([["chatgpt", [
        { instanceId: "account-a", credential: credential("account-a") },
        { instanceId: "account-b", credential: credential("account-b") },
      ]]]),
      oauthPersistence: "memory-only",
    });
    // The accounts of an injected connection, and of the profile's own store.
    const authDir = await authDirWithLogin();
    await appendCredentialInstanceWithReceipt("chatgpt", { id: "chatgpt-second", identity: "acct-2", credential: { type: "oauth", access: "second-access", refresh: "second-refresh", expires: Date.now() + 3_600_000, accountId: "acct-2" } }, authDir, classifySlot);
    const exa = createExaWebSearch(() => undefined);
    const ambiguous = "ChatGPT web search requires exactly one saved ChatGPT account; disconnect the others in /auth";
    for (const chatgpt of [
      createChatGptWebSearch(connection.authDir, classifySlot, undefined, connection),
      createChatGptWebSearch(authDir, classifySlot),
    ]) {
      expect(chatgpt.available()).toBe(false);
      const search = createWebSearch({ providers: [chatgpt, exa] });
      expect((await plan(search)).omitted).toContainEqual({ name: "web", reason: `no web search provider available (${ambiguous}, or connect Exa in /auth)` });
      await expect(search.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "ambiguous" })).rejects.toThrow(`no web search provider is available: ${ambiguous}, or connect Exa in /auth`);
      expect((await plan(createWebSearch({ providers: [chatgpt] }))).omitted).toContainEqual({ name: "web", reason: `no web search provider available (${ambiguous})` });
    }
  });

  it("authenticates a stored account, sends the session ID and keeps only readable hits", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const search = createChatGptWebSearch(await authDirWithLogin(), classifySlot, {
      fetchImpl: Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
        seen = { url: String(url), init: init ?? {} };
        return jsonResponse({ results: [null, { unrelated: true }, { ref_id: "turn0search0", title: "T", url: "https://x/", snippet: "s" }, { url: "https://keep/" }] });
      }, { preconnect: () => {} }),
    });
    expect(search.available()).toBe(true);
    const response = await search.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "sess-9" });
    expect(seen?.url).toBe(`${CHATGPT_BACKEND_API_BASE}/alpha/search`);
    const headers = seen?.init.headers;
    if (!headers || Array.isArray(headers) || headers instanceof Headers) throw new Error("fetch must receive header fields");
    const headerFields: RuntimeToolInput = headers;
    expect(headerFields.Authorization).toBe("Bearer test-access");
    expect(headerFields["ChatGPT-Account-ID"]).toBe("acct-1");
    expect(JSON.parse(String(seen?.init.body))).toEqual({ id: "sess-9", model: "gpt-4o", commands: { search_query: [{ q: "x" }] } });
    expect(response.results).toEqual([{ refId: "turn0search0", title: "T", url: "https://x/", snippet: "s" }, { url: "https://keep/" }]);
  });

  it("returns the opened document after transient 5xx retries", async () => {
    const statuses = [503, 502];
    const search = injectedSearch(async () => {
      const status = statuses.shift();
      return status ? new Response("busy", { status }) : jsonResponse({ results: [], output: "ok" });
    });
    const response = await createWebTool(search).execute({ open: [{ ref_id: "https://x/" }] }, context());
    expect(response).toMatchObject({ outcome: "ok", content: "ok" });
    expect(statuses).toHaveLength(0);
  });

  /** One section of the backend's `output` text: its page line, its citation line, and its body. */
  const section = (page: string, ref: string, header: string, body: string) => `${page}\n\ue200cite\ue202${ref}\ue201 [wordlim: 200] ${header}\n${body}`;
  /** The backend starts the hyphens straight after the text of a section, not on a line of their own. */
  const separator = `${"-".repeat(80)}\n`;
  const bunView = { type: "text_result", domain: "bun.com", ref_id: "turn1view0", snippet: "Total lines: 2980", title: "Bun 1.5 | Bun Blog", url: "https://bun.com/blog/release-notes/bun-v1.5.0" };
  const bunSection = section("Bun 1.5 | Bun Blog (https://bun.com/blog/release-notes/bun-v1.5.0)", "turn1view0", 'Crawled: today; Content type: text/html; Source: open({"ref_id":"turn0search0","lineno":null}); Total lines: 2980', "L46: Bun 1.5");
  const missingSection = (ref: string, source: string) => section("Internal Error ()", ref, `Source: ${source}; `, "URL https://stencil.so/terms is not accessible via this tool.");

  // ARCH-TOOLS-071: the backend answers 200 and marks a page it could not read only as an "Internal Error" entry.
  it("keeps the page that opened and names the missing one, never as Internal Error", async () => {
    const search = injectedSearch(async () => jsonResponse({
      results: [bunView, { type: "text_result", ref_id: "turn1view1", title: "Internal Error" }],
      output: [bunSection, missingSection("turn1view1", 'open({"ref_id":"https://stencil.so/terms","lineno":null})')].join(separator),
    }));
    const result = await createWebTool(search).execute({ open: [{ ref_id: "turn0search0" }, { ref_id: "https://stencil.so/terms" }] }, context());
    expect(result).toMatchObject({ outcome: "ok", details: { targetName: "Bun 1.5 | Bun Blog" } });
    expect(result.content).toStartWith("Could not open https://stencil.so/terms: the page is not accessible.\n\nResults (open by ref_id or URL):\n\n1. Bun 1.5 | Bun Blog [turn1view0]");
    expect(result.content).not.toContain("2. Internal Error");
    expect(result.content).toContain("L46: Bun 1.5");
    const display = resultDisplayText(result.details);
    expect(display).toContain("L46: Bun 1.5");
    expect(display).not.toMatch(/Internal Error|not accessible via|ref_id|turn1view/);
    expect(display).toContain("the page is not accessible");
  });

  it("fails a call whose pages all failed, with the reason of each", async () => {
    const snippet = "Unable to resolve open call due to invalid ref_id argument";
    const search = injectedSearch(async () => jsonResponse({
      results: [{ type: "text_result", ref_id: "turn5view0", snippet, title: "Internal Error" }, { type: "text_result", ref_id: "turn5view1", title: "Internal Error" }],
      output: [section("Internal Error ()", "turn5view0", snippet, `L0: ${snippet}`), missingSection("turn5view1", 'open({"ref_id":"turn0search3","lineno":null})')].join(separator),
    }));
    const result = await createWebTool(search).execute({ open: [{ ref_id: "turn9search9" }, { ref_id: "turn0search3" }] }, context());
    expect(result).toEqual({ outcome: "error", details: { displayContent: "Could not open https://stencil.so/terms: the page is not accessible." }, content: [
      "Could not open turn9search9: the reference is not known in this session. Use a ref_id from earlier results, or a full URL.",
      "Could not open https://stencil.so/terms: the page is not accessible.",
    ].join("\n") });
  });

  it("matches each page to the call that its section states when operations of several kinds share a call", async () => {
    const search = injectedSearch(async () => jsonResponse({
      results: [
        { type: "text_result", ref_id: "turn1search0", title: "Bun", url: "https://bun.com/" },
        { type: "text_result", ref_id: "turn1view0", title: "Internal Error" },
        { type: "text_result", ref_id: "turn1view1", title: "Bun docs", url: "https://bun.com/docs" },
        { type: "text_result", ref_id: "turn1view2", title: "Internal Error", snippet: "Unable to resolve click call due to invalid arguments" },
      ],
      output: [
        missingSection("turn1view0", 'find({"ref_id":"turn0view0","pattern":"a})b"})'),
        section("Bun docs (https://bun.com/docs)", "turn1view1", 'Source: open({"ref_id":"turn0search0","lineno":null}); Total lines: 3', "L0: docs"),
        section("Internal Error ()", "turn1view2", "Unable to resolve click call due to invalid arguments", "L0: x"),
      ].join(separator),
    }));
    const { outcomes } = await search.run({ search_query: [{ q: "bun" }], open: [{ ref_id: "turn0search0" }], find: [{ ref_id: "turn0view0", pattern: "a})b" }], click: [{ ref_id: "turn0view0", id: 99 }] }, { retrievalSessionId: "s" });
    expect(outcomes).toEqual([
      { operation: { kind: "search_query", q: "bun" } },
      { operation: { kind: "open", ref_id: "turn0search0" }, title: "Bun docs", url: "https://bun.com/docs" },
      { operation: { kind: "find", ref_id: "turn0view0", pattern: "a})b" }, url: "https://stencil.so/terms", failure: "the page is not accessible" },
      { operation: { kind: "click", ref_id: "turn0view0", id: 99 }, failure: "Unable to resolve click call due to invalid arguments" },
    ]);
  });

  it("reports auth rejection and rate limiting as web tool errors", async () => {
    for (const [status, fragment] of [[401, "login was rejected"], [429, "rate-limited"]] as const) {
      const search = injectedSearch(async () => new Response("", { status }));
      const result = await createWebTool(search).execute({ search_query: [{ q: "x" }] }, context());
      expect(result, `HTTP ${status}`).toMatchObject({ outcome: "error", content: expect.stringContaining(fragment) });
    }
  });

  it("throws on a 2xx body that is not a response instead of faking an empty result", async () => {
    const search = injectedSearch(async () => new Response("<html>gateway</html>", { status: 200 }));
    await expect(search.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "s" })).rejects.toThrow("unreadable response body");
  });
});
