import { describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import { createExaWebSearch } from "../../../../../src/orchestration/agent-runtime/web-search/exa.js";
import { createWebSearch, createWebSearchProviderResolver } from "../../../../../src/orchestration/agent-runtime/web-search/select.js";
import { WebSearchError, type WebSearchProvider } from "../../../../../src/orchestration/agent-runtime/web-search/types.js";
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js";
import { SHIPPED_MODULES } from "../../../../../scripts/shipped-modules.js";
import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js";
import { authProviders } from "../../../../helpers/auth-context.js";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

interface SeenBody { [key: string]: unknown; urls?: string[]; contents?: { highlights?: { query?: string } } }
interface SeenRequest { url: string; body: SeenBody; headers: { [key: string]: string } }

/** An Exa provider whose fetch is scripted per endpoint, and per page when `contents` is a function of its URL. */
function exaWith(responses: { search?: unknown; contents?: unknown; status?: number }, seen: SeenRequest[] = []) {
  return createExaWebSearch(() => Redacted.make("test-key"), {
    retryDelayMs: 1,
    fetchImpl: Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
      const body: SeenBody = JSON.parse(String(init?.body));
      seen.push({
        url: String(url),
        body,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      });
      if (responses.status) return new Response("", { status: responses.status });
      if (!String(url).endsWith("/contents")) return jsonResponse(responses.search);
      return jsonResponse(typeof responses.contents === "function" ? responses.contents(body.urls?.[0]) : responses.contents);
    }, { preconnect: fetch.preconnect }),
  });
}

const SEARCH_BODY = {
  results: [
    { url: "https://a/", title: "A", highlights: ["alpha content here", "second alpha passage"], publishedDate: "2026-01-01" },
    { url: "https://b/", title: "B", highlights: ["beta content"] },
  ],
};

const CONTENTS_BODY = {
  results: [{
    url: "https://a/",
    title: "A",
    text: "line zero\nline one has needle\nline two",
    extras: { links: ["https://linked-0/", "https://linked-1/"] },
  }],
};

describe("exa web search provider", () => {
  it("tracks API key availability without recreating the provider", () => {
    const keys: Redacted.Redacted<string>[] = [];
    const exa = createExaWebSearch(() => keys[0]);
    expect(exa.available()).toBe(false);
    keys.push(Redacted.make("k"));
    expect(exa.available()).toBe(true);
  });

  it("is available with a key that names a variable, reads the variable for each request, and passes on why it is not set", async () => {
    const values = [Redacted.make("made-up-value")];
    const read = async () => {
      const value = values.shift();
      if (value === undefined) throw new WebSearchError("$CORP_KEY is not set.");
      return value;
    };
    const sent: (string | null)[] = [];
    const exa = createExaWebSearch(() => read, {
      fetchImpl: Object.assign(async (_url: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("x-api-key"));
        return jsonResponse(SEARCH_BODY);
      }, { preconnect: fetch.preconnect }),
    });
    expect(exa.available()).toBe(true);
    const search = () => exa.run({ search_query: [{ q: "alpha" }] }, { retrievalSessionId: "s0" });
    await search();
    expect(JSON.stringify(await search())).toContain("$CORP_KEY is not set.");
    expect(sent).toEqual(["made-up-value"]);
  });

  it("requests filtered search highlights and opens the returned ref with lines and links", async () => {
    const seen: SeenRequest[] = [];
    const exa = exaWith({ search: SEARCH_BODY, contents: CONTENTS_BODY }, seen);
    const response = await exa.run({ search_query: [{ q: "alpha", domains: ["a.com"], recency: 7 }] }, { retrievalSessionId: "s1" });
    expect(seen[0]?.url).toBe("https://api.exa.ai/search");
    expect(seen[0]?.headers["x-api-key"]).toBe("test-key");
    expect(seen[0]?.body.query).toBe("alpha");
    expect(seen[0]?.body.includeDomains).toEqual(["a.com"]);
    expect(typeof seen[0]?.body.startPublishedDate).toBe("string");
    // Snippets come from query-aware highlights, joined into one passage.
    expect(seen[0]?.body.contents?.highlights?.query).toBe("alpha");
    expect(response.results).toHaveLength(2);
    expect(response.results[0]).toMatchObject({ refId: "search1", url: "https://a/", title: "A" });
    expect(response.results[0]?.snippet).toBe("alpha content here ... second alpha passage");
    const opened = await exa.run({ open: [{ ref_id: "search1" }] }, { retrievalSessionId: "s1" });
    expect(seen[1]?.url).toBe("https://api.exa.ai/contents");
    expect(seen[1]?.body.urls).toEqual(["https://a/"]);
    expect(opened.output).toContain("Total lines: 3");
    expect(opened.output).toContain("L1: line one has needle");
    expect(opened.output).toContain("[0] https://linked-0/");
    expect(opened.displayOutput).toContain("line one has needle");
    expect(opened.displayOutput).not.toMatch(/ref_id|view1|click by id/);
  });

  it("finds text and follows a numbered link from a raw URL's cached view", async () => {
    const seen: SeenRequest[] = [];
    const exa = exaWith({ contents: CONTENTS_BODY }, seen);
    const opened = await exa.run({ open: [{ ref_id: "https://a/" }] }, { retrievalSessionId: "s5" });
    expect(opened.output).toContain("L0: line zero");
    const found = await exa.run({ find: [{ ref_id: "view1", pattern: "NEEDLE" }] }, { retrievalSessionId: "s5" });
    expect(found.output).toContain("L1: line one has needle");
    expect(seen).toHaveLength(1);
    await exa.run({ click: [{ ref_id: "view1", id: 1 }] }, { retrievalSessionId: "s5" });
    const clickFetch = seen.at(-1);
    expect(clickFetch?.url).toBe("https://api.exa.ai/contents");
    expect(clickFetch?.body.urls).toEqual(["https://linked-1/"]);
  });

  it("follows a relative link against the URL of its page and keeps a link that is no URL as it is", async () => {
    const seen: SeenRequest[] = [];
    const links = ["/package-manager", "../blog?p=1", "https://other/x", "http://["];
    const exa = exaWith({ contents: { results: [{ url: "https://a/docs/start", text: "docs", extras: { links } }] } }, seen);
    const opened = await exa.run({ open: [{ ref_id: "https://a/docs/start" }] }, { retrievalSessionId: "s7" });
    expect(opened.output).toEndWith("[0] https://a/package-manager\n[1] https://a/blog?p=1\n[2] https://other/x\n[3] http://[");
    await exa.run({ click: [{ ref_id: "view1", id: 0 }] }, { retrievalSessionId: "s7" });
    expect(seen.at(-1)?.body.urls).toEqual(["https://a/package-manager"]);
  });

  it("reports an unknown ref, a rejected key, and a search body without results as the failure of the operation", async () => {
    const failure = async (responses: Parameters<typeof exaWith>[0], command: Parameters<WebSearchProvider["run"]>[0]) =>
      (await exaWith(responses).run(command, { retrievalSessionId: "s6" })).outcomes.map((outcome) => outcome.failure);
    expect(await failure({ contents: CONTENTS_BODY }, { open: [{ ref_id: "search99" }] })).toEqual([expect.stringContaining("Use a ref_id from earlier results, or a full URL")]);
    expect(await failure({ contents: CONTENTS_BODY }, { click: [{ ref_id: "view9", id: 0 }] })).toEqual([expect.stringContaining("is not open in this session")]);
    expect(await failure({ status: 401 }, { search_query: [{ q: "x" }] })).toEqual([expect.stringContaining("Exa API key was rejected")]);
    // An invented "no results" would be false evidence.
    expect(await failure({ search: { data: [] } }, { search_query: [{ q: "x" }] })).toEqual([expect.stringContaining("without a results collection")]);
  });

  // ARCH-TOOLS-071
  it("keeps the operations that worked and states why each other one failed", async () => {
    const page = (url: string) => ({ results: [{ url, title: "Contents API - Exa", text: "statuses" }], statuses: [{ id: url, status: "success", source: "cached" }] });
    const failed = (id: string, httpStatusCode: number, tag: string) => ({ results: [], statuses: [{ id, status: "error", error: { httpStatusCode, tag } }] });
    const exa = exaWith({ search: SEARCH_BODY, contents: (url: string) => {
      if (url === "https://example.com/missing") return failed(url, 404, "CRAWL_NOT_FOUND");
      if (url === "https://slow.dev/") return failed(url, 408, "CRAWL_LIVECRAWL_TIMEOUT");
      if (url === "https://empty.dev/") return { results: [] };
      if (url === "https://down.dev/") throw new TypeError("Unable to connect");
      return page(url);
    } });
    const urls = ["https://example.com/missing", "https://slow.dev/", "https://empty.dev/", "https://down.dev/", "https://exa.ai/docs"];
    const response = await exa.run({ search_query: [{ q: "alpha" }], open: urls.map((ref_id) => ({ ref_id })), find: [{ ref_id: "search1", pattern: "statuses" }] }, { retrievalSessionId: "partial" });
    expect(response.results).toHaveLength(2);
    expect(response.output).toContain("L0: statuses");
    expect(response.outcomes.map(({ operation, ...outcome }) => ({ kind: operation.kind, ...outcome }))).toEqual([
      { kind: "search_query" },
      { kind: "open", url: "https://example.com/missing", failure: "page not found (404)" },
      { kind: "open", url: "https://slow.dev/", failure: "crawl livecrawl timeout (408)" },
      { kind: "open", url: "https://empty.dev/", failure: "Exa returned no content" },
      { kind: "open", url: "https://down.dev/", failure: "api.exa.ai could not be reached: Unable to connect" },
      { kind: "open", title: "Contents API - Exa", url: "https://exa.ai/docs" },
      { kind: "find", title: "Contents API - Exa", url: "https://a/" },
    ]);
  });

  it("names the page behind a link whose fetch failed", async () => {
    const exa = exaWith({ contents: (url: string) => url === "https://a/" ? CONTENTS_BODY : { results: [], statuses: [{ id: url, status: "error", error: { httpStatusCode: 404, tag: "CRAWL_NOT_FOUND" } }] } });
    const { outcomes } = await exa.run({ open: [{ ref_id: "https://a/" }], click: [{ ref_id: "https://a/", id: 1 }] }, { retrievalSessionId: "link" });
    expect(outcomes[1]).toMatchObject({ url: "https://linked-1/", failure: "page not found (404)" });
  });

  it("aborts the whole call on its signal instead of reporting a failed operation", async () => {
    const stop = new AbortController();
    const exa = exaWith({ contents: (url: string) => {
      if (url !== "https://b/") return CONTENTS_BODY;
      stop.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    } });
    await expect(exa.run({ open: [{ ref_id: "https://a/" }, { ref_id: "https://b/" }] }, { retrievalSessionId: "abort", signal: stop.signal })).rejects.toThrow("aborted");
  });

  it("find on an unopened search ref fetches the page once and reuses it for click", async () => {
    const seen: SeenRequest[] = [];
    const exa = exaWith({ search: SEARCH_BODY, contents: CONTENTS_BODY }, seen);
    await exa.run({ search_query: [{ q: "alpha" }] }, { retrievalSessionId: "s9" });
    const found = await exa.run({ find: [{ ref_id: "search1", pattern: "needle" }] }, { retrievalSessionId: "s9" });
    expect(found.output).toContain("L1: line one has needle");
    const fetchesAfterFind = seen.length;
    // The implicit fetch cached the document under its URL, so the search
    // ref now supports find and click without another /contents call.
    const again = await exa.run({ find: [{ ref_id: "search1", pattern: "needle" }] }, { retrievalSessionId: "s9" });
    expect(again.output).toContain("L1: line one has needle");
    expect(seen.length).toBe(fetchesAfterFind);
    await exa.run({ click: [{ ref_id: "search1", id: 0 }] }, { retrievalSessionId: "s9" });
    expect(seen.at(-1)?.body.urls).toEqual(["https://linked-0/"]);
  });

  it("renders different windows of a cached page without refetching", async () => {
    const seen: SeenRequest[] = [];
    const longPage = { results: [{ url: "https://long/", title: "Long", text: Array.from({ length: 2000 }, (_, index) => `line ${index}`).join("\n") }] };
    const exa = exaWith({ contents: longPage }, seen);
    const short = await exa.run({ open: [{ ref_id: "https://long/" }], response_length: "short" }, { retrievalSessionId: "s10" });
    expect(short.output).toContain("showing L0-L119");
    const long = await exa.run({ open: [{ ref_id: "https://long/", lineno: 1 }], response_length: "long" }, { retrievalSessionId: "s10" });
    expect(long.output).toContain("showing L1-L1200");
    const defaulted = await exa.run({ open: [{ ref_id: "https://long/" }] }, { retrievalSessionId: "s10" });
    expect(defaulted.output).toContain("showing L0-L399");
    expect(seen).toHaveLength(1);
  });
});

describe("web search provider selection", () => {
  function provider(id: "chatgpt" | "exa", available: () => boolean, ran: string[]): WebSearchProvider {
    return {
      id,
      available,
      run: async () => {
        ran.push(id);
        return { results: [], outcomes: [] };
      },
    };
  }

  it("uses the preferred provider until it loses credentials, then falls back", async () => {
    const ran: string[] = [];
    let connected = true;
    const capability = createWebSearch({
      preference: "exa",
      providers: [provider("chatgpt", () => true, ran), provider("exa", () => connected, ran)],
    });
    await capability.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "s" });
    expect(ran).toEqual(["exa"]);
    connected = false;
    expect(capability.available()).toBe(true);
    await capability.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "s" });
    expect(ran).toEqual(["exa", "chatgpt"]);
  });

  it("is unavailable and refuses to run when no provider has credentials", async () => {
    const capability = createWebSearch({
      providers: [provider("chatgpt", () => false, []), provider("exa", () => false, [])],
    });
    expect(capability.available()).toBe(false);
    await expect(capability.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "s" })).rejects.toThrow("no web search provider is available: connect ChatGPT or Exa in /auth");
  });

  it("names only the captured providers when it refuses to run", async () => {
    const capability = createWebSearch({ providers: [provider("exa", () => false, [])] });
    await expect(capability.run({ search_query: [{ q: "x" }] }, { retrievalSessionId: "s" })).rejects.toThrow("no web search provider is available: connect Exa in /auth");
  });
});

describe("web backend module composition", () => {
  const auth = {
    providers: authProviders(),
    credentialLineages: {}, droppedCredentials: [],
  };

  it("binds Exa to the injected connection without reading live auth", () => {
    const connection = captureProviderConnection({
      authDir: "/profile-must-not-be-read",
      auth: { ...auth, providers: authProviders({ base: auth.providers, apiKeys: { exa: "injected-exa" } }),},
      oauthPersistence: "memory-only",
    });
    const resolver = createWebSearchProviderResolver({
      authDir: connection.authDir,
      getAuth: () => { throw new Error("live auth read"); },
      connection,
    });
    const exa = resolver(composeFirstPartyModules(SHIPPED_MODULES, ["web-chatgpt"])).at(0);

    expect(exa?.id).toBe("exa");
    expect(exa?.available()).toBe(true);
  });
  const resolveProviders = createWebSearchProviderResolver({ authDir: "/scratch/unused", getAuth: () => auth });
  const providers = (disabledModuleIds: readonly ModuleId[]) => resolveProviders(
    composeFirstPartyModules(SHIPPED_MODULES, disabledModuleIds),
  ).map((provider) => provider.id);

  it("keeps ChatGPT fallback when Exa is off", () => {
    expect(providers(["web-exa"])).toEqual(["chatgpt"]);
  });

  it("does not invent a backend when both are off", () => {
    expect(providers(["web-chatgpt", "web-exa"])).toEqual([]);
  });

  it("removes every owned contribution when Web is off", () => {
    const composition = composeFirstPartyModules(SHIPPED_MODULES, ["web", "web-chatgpt", "web-exa"]);
    expect(composition.contributions.filter(({ domain, id }) => domain === "webBackends" || domain === "webAuthProviders" || id === "web")).toEqual([]);
  });
});
