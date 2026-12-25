import { afterEach, expect, test } from "bun:test";
import { accessProviderAccountKey } from "../../../../../../src/infra/providers/auth/provider-account.js";
import { installCustomProviders } from "../../../../../helpers/custom-providers.js";
import { createModelListingClient } from "../../../../../../src/infra/providers/llm/access/model-listing.js";
import { staticOfferingMap } from "../../../../../../src/infra/providers/llm/access/model-listing-rows.js";
import { credentialSlotClassifier } from "../../../../../../src/orchestration/module-contract/module-catalog.js";
import { testCapabilityModules, testProviderSelection } from "../../../../../helpers/provider-authority.js";
import { AUTH_DIR, AUTH_NONE } from "../../../../orchestration/config/_model-listing-fixtures.js";
import { authProviders } from "../../../../../helpers/auth-context.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import type { CustomProviderDefinition } from "../../../../../../src/infra/providers/llm/custom-provider-registry.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { clearSharedModelListingClients, getSharedModelListingClient } from "../../../../../../src/orchestration/config/models/llm-clients.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";

const classifySlot = credentialSlotClassifier(testCapabilityModules());

const temporaryDirectory = temporaryDirectories();

afterEach(() => {
  installCustomProviders([]);
});

/** An endpoint entry that declares no models, so its listing comes from `GET <base_url>/models`. */
function endpointEntry(section: CustomProviderDefinition["section"]): CustomProviderDefinition {
  return { id: "ollama", section, displayName: "Ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, catalogId: undefined, api: "chat-completions", sharedFacts: { contextLimit: 32_768 }, modelFacts: new Map() };
}

interface FetchStub {
  readonly requests: { url: string; authorization: string | null }[];
  set(next: () => Response): void;
  restore(): void;
}

/** Replaces fetch with `respond`, recording each request's URL and Authorization header. */
function stubFetch(respond: () => Response): FetchStub {
  const original = globalThis.fetch;
  const requests: FetchStub["requests"] = [];
  let current = respond;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return current();
  }, { preconnect: original.preconnect });
  return { requests, set: (next) => { current = next; }, restore: () => { globalThis.fetch = original; } };
}

const SERVED = () => Response.json({ object: "list", data: [{ id: "inkling-2-mini:latest", object: "model", owned_by: "library" }] });
const OLLAMA_CANDIDATE = { kind: "singleton", providerId: "ollama", spendMode: "direct_api" } as const;

test("a local provider lists its endpoint's models with no credential, and keeps the last listing when the endpoint fails", async () => {
  installCustomProviders([endpointEntry("local_providers")]);
  const access = await new AuthProfileStore(temporaryDirectory("fw-local-listing-")).create("default");
  const authDir = access.authDirectory;
  access.close();
  const fetch = stubFetch(SERVED);
  const client = () => createModelListingClient({ classifySlot, authDir, providers: testProviderSelection(), captureSubscriptions: () => new Map() });
  try {
    const listed = await client().getModelCatalogs(AUTH_NONE, { mode: "refresh" });
    expect(listed.providers.get("ollama")).toEqual(new Set(["inkling-2-mini:latest"]));
    expect(fetch.requests).toEqual([{ url: "http://localhost:11434/v1/models", authorization: null }]);

    // A server that refuses the listing has no credential to fix, so the refusal keeps the last listing like an outage.
    for (const status of [503, 403]) {
      fetch.set(() => new Response("refused", { status }));
      const failed = await client().getModelCatalogs(AUTH_NONE, { mode: "refresh" });
      expect(failed.providers.get("ollama")).toEqual(new Set(["inkling-2-mini:latest"]));
      expect(failed.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party-cached" });
    }

    installCustomProviders([{ ...endpointEntry("local_providers"), sharedFacts: { contextLimit: 8_192 } }]);
    const saved = await client().getModelCatalogs(AUTH_NONE);
    expect(saved.providers.get("ollama")).toEqual(new Set(["inkling-2-mini:latest"]));
    const route = saved.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.models?.get("inkling-2-mini:latest")?.[0];
    expect(route?.wireModelId).toBe("inkling-2-mini:latest");
    expect(route?.resolvedMetadata?.contextLimit).toBe(8_192);
    // A listing scoped to other providers reads this one's saved rows and sends it nothing.
    fetch.set(SERVED);
    const scoped = await client().getModelCatalogs(AUTH_NONE, { mode: "refresh", providerIds: new Set(["other"]) });
    expect(scoped.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party-cached" });
    expect(fetch.requests).toHaveLength(3);
    const rescoped = await client().getModelCatalogs(AUTH_NONE, { mode: "refresh", providerIds: new Set(["ollama"]) });
    expect(rescoped.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party" });
    expect(fetch.requests).toHaveLength(4);
  } finally {
    fetch.restore();
  }
});

test("an endpoint's listing is its lineup: each reported id is its wire, every row speaks Chat Completions, and an empty listing ends the saved rows", async () => {
  installCustomProviders([{ ...endpointEntry("local_providers"), catalogId: "openai" }]);
  const access = await new AuthProfileStore(temporaryDirectory("fw-local-lineup-")).create("default");
  const authDir = access.authDirectory;
  access.close();
  const described = modelInfo("openai", "gpt-4o", "gpt", 2.5, 10, "2024-08-06");
  const modelsClient = {
    async refresh() {},
    getProviderCatalog: () => [{ providerId: "openai", providerName: "OpenAI", wireModelId: "gpt-4o", metadata: described, provenance: "live" as const, canonical: { providerId: "openai", modelId: "gpt-4o" }, transport: { npm: "@ai-sdk/openai" } }],
    getTokenizerIdentity() { return undefined; },
  };
  const fetch = stubFetch(() => Response.json({ object: "list", data: [
    { id: "gpt-4o", wireModelId: "another-wire", metadata: { transport: { npm: "@ai-sdk/google" } } },
    { id: "~team/moving" },
  ] }));
  const client = () => createModelListingClient({ classifySlot, authDir, providers: testProviderSelection(), captureSubscriptions: () => new Map(), modelsClient });
  try {
    const listed = await client().getModelCatalogs(AUTH_NONE, { mode: "refresh" });
    const offerings = [...listed.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.models?.values() ?? []].flat();
    expect(new Set(offerings.map(({ wireModelId, transport }) => `${wireModelId} ${transport}`))).toEqual(new Set(["gpt-4o chat-completions", "~team/moving chat-completions"]));

    fetch.set(() => Response.json({ object: "list", data: [] }));
    expect((await client().getModelCatalogs(AUTH_NONE, { mode: "refresh" })).providers.has("ollama")).toBe(false);
    expect((await client().getModelCatalogs(AUTH_NONE)).providers.has("ollama")).toBe(false);
  } finally {
    fetch.restore();
  }
});

test("a listed or declared model of an entry on the Responses API travels on that API with the facts of its entry", async () => {
  const facts = { api: "responses", sharedFacts: { outputLimit: 16_000, efforts: ["low", "high"] } } as const;
  const access = await new AuthProfileStore(temporaryDirectory("fw-responses-listing-")).create("default");
  const authDir = access.authDirectory;
  access.close();
  const fetch = stubFetch(SERVED);
  const offerings = async (entry: CustomProviderDefinition) => {
    installCustomProviders([entry]);
    const listed = await createModelListingClient({ classifySlot, authDir, providers: testProviderSelection(), captureSubscriptions: () => new Map() }).getModelCatalogs(AUTH_NONE, { mode: "refresh" });
    return [...listed.candidates.get(accessProviderAccountKey(OLLAMA_CANDIDATE))?.models?.values() ?? []].flat();
  };
  try {
    const described = { transport: "openai-responses", resolvedMetadata: { family: "openai", contextLimit: 128_000, outputLimit: 16_000, reasoning: true, reasoningEfforts: ["low", "high"] } };
    expect(await offerings({ ...endpointEntry("local_providers"), ...facts, sharedFacts: facts.sharedFacts })).toMatchObject([{ wireModelId: "inkling-2-mini:latest", ...described }]);
    expect(await offerings({ ...endpointEntry("local_providers"), ...facts, modelIds: new Set(["Corp-Alias", "other"]), modelFacts: new Map([["corp-alias", { outputLimit: 4_000, efforts: [] }]]) })).toMatchObject([
      { wireModelId: "Corp-Alias", transport: "openai-responses", resolvedMetadata: { outputLimit: 4_000, reasoning: false } },
      { wireModelId: "other", ...described },
    ]);
  } finally {
    fetch.restore();
  }
});

test("the shared listing follows each edit of a config-declared provider", async () => {
  const userDataRoot = temporaryDirectory("fw-shared-listing-");
  const access = await new AuthProfileStore(userDataRoot).create("default");
  const authDir = access.authDirectory;
  access.close();
  const keyed = { ...AUTH_NONE, providers: authProviders({ base: AUTH_NONE.providers, apiKeys: { ollama: "endpoint-key" } }), credentialLineages: { ollama: "00000000-0000-4000-8000-000000000009" } };
  const fetch = stubFetch(SERVED);
  const list = async (auth: typeof AUTH_NONE, entry: CustomProviderDefinition) => {
    installCustomProviders([entry]);
    fetch.requests.length = 0;
    await getSharedModelListingClient(userDataRoot, authDir, composeFirstPartyModules()).getModelCatalogs(auth, { mode: "refresh" });
    return [...fetch.requests];
  };
  try {
    clearSharedModelListingClients();
    expect(await list(keyed, endpointEntry("custom_providers"))).toEqual([{ url: "http://localhost:11434/v1/models", authorization: "Bearer endpoint-key" }]);
    // The same id moved to [local_providers] sends nothing, also while the old key stays stored.
    expect(await list(keyed, endpointEntry("local_providers"))).toEqual([{ url: "http://localhost:11434/v1/models", authorization: null }]);
    expect(await list(AUTH_NONE, { ...endpointEntry("local_providers"), baseUrl: "http://localhost:11500/v1" })).toEqual([{ url: "http://localhost:11500/v1/models", authorization: null }]);
    expect(await list(AUTH_NONE, { ...endpointEntry("local_providers"), modelIds: new Set(["declared"]) })).toEqual([]);
    expect(await list(AUTH_NONE, endpointEntry("local_providers"))).toHaveLength(1);
  } finally {
    fetch.restore();
    clearSharedModelListingClients();
  }
});

test("a custom provider that declares no models lists its endpoint with its stored key", async () => {
  installCustomProviders([endpointEntry("custom_providers")]);
  const access = await new AuthProfileStore(temporaryDirectory("fw-custom-listing-")).create("default");
  const authDir = access.authDirectory;
  access.close();
  const fetch = stubFetch(SERVED);
  try {
    const client = createModelListingClient({ classifySlot, authDir, providers: testProviderSelection(), captureSubscriptions: () => new Map() });
    expect((await client.getModelCatalogs(AUTH_NONE, { mode: "refresh" })).providers.has("ollama")).toBe(false);
    const keyed = { ...AUTH_NONE, providers: authProviders({ base: AUTH_NONE.providers, apiKeys: { ollama: "endpoint-key" } }), credentialLineages: { ollama: "00000000-0000-4000-8000-000000000009" } };
    const listed = await client.getModelCatalogs(keyed, { mode: "refresh" });
    expect(listed.providers.get("ollama")).toEqual(new Set(["inkling-2-mini:latest"]));
    expect(fetch.requests).toEqual([{ url: "http://localhost:11434/v1/models", authorization: "Bearer endpoint-key" }]);
  } finally {
    fetch.restore();
  }
});

test("configured custom providers publish static singleton candidate catalogs described by their models.dev provider", async () => {
  installCustomProviders([{
    id: "local_llama",
    displayName: "Local Llama",
    section: "custom_providers" as const,
    baseUrl: "http://localhost:8080/v1",
    modelIds: new Set(["llama-3.3-70b", "gpt-4o", "local-contributor", "gpt-4o-contributor", "Vendor/Hosted-1.5"]),
    catalogId: "hosting",
    api: "chat-completions" as const,
    sharedFacts: { contextLimit: 128_000 },
    modelFacts: new Map(),
  }]);
  const hosted = modelInfo("openai", "vendor/Hosted-1.5", "hosted", 0.3, 1.2, "2026-08-01", { reasoning: true, reasoningEfforts: ["low", "high"], outputLimit: 64_000 });
  // Of a model that models.dev does not describe, only the entry's context window is known: no effort and no output limit.
  const undescribed = (id: string) => expect.objectContaining({ provider: "local_llama", family: "chat-completions", id, reasoning: false, contextLimit: 128_000, providerFields: ["family"] });
  const catalogRequests: (readonly string[])[] = [];
  const modelsClient = {
    async refresh() {},
    getProviderCatalog(providerIds: readonly string[]) {
      catalogRequests.push(providerIds);
      return [{
        providerId: "hosting",
        providerName: "Hosting",
        wireModelId: "vendor/Hosted-1.5",
        metadata: hosted,
        provenance: "live" as const,
        canonical: { providerId: "hosting", modelId: "vendor/hosted-1.5" },
        transport: null,
      }];
    },
    getTokenizerIdentity() { return undefined; },
  };
  const original = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = Object.assign(async () => {
    fetchCalls += 1;
    throw new Error("custom provider listing must remain static");
  }, { preconnect: original.preconnect });
  try {
    const client = createModelListingClient({
      classifySlot,
      authDir: AUTH_DIR,
      providers: testProviderSelection(),
      captureSubscriptions: () => new Map(),
      modelsClient,
    });
    const candidate = { kind: "singleton", providerId: "local_llama", spendMode: "direct_api" } as const;
    const catalogs = await client.getModelCatalogs({
      ...AUTH_NONE,
      providers: authProviders({ base: AUTH_NONE.providers, apiKeys: { local_llama: "local-key" } }),
    });

    expect(catalogs.providers.get("local_llama")).toEqual(new Set(["llama-3.3-70b", "gpt-4o", "local", "vendor/hosted-1.5"]));
    expect(catalogs.candidates.get(accessProviderAccountKey(candidate))).toEqual({
      candidate,
      models: new Map([
        ["llama-3.3-70b", [{ wireModelId: "llama-3.3-70b", metadata: null, dataUse: "standard", transport: "chat-completions", resolvedMetadata: undescribed("llama-3.3-70b") }]],
        ["gpt-4o", [
          { wireModelId: "gpt-4o", metadata: null, dataUse: "standard", transport: "chat-completions", resolvedMetadata: undescribed("gpt-4o") },
          { wireModelId: "gpt-4o-contributor", metadata: null, dataUse: "contributor", transport: "chat-completions", resolvedMetadata: undescribed("gpt-4o") },
        ]],
        ["local", [
          { wireModelId: "local-contributor", metadata: null, dataUse: "contributor", transport: "chat-completions", resolvedMetadata: undescribed("local") },
        ]],
        ["vendor/hosted-1.5", [
          { wireModelId: "Vendor/Hosted-1.5", metadata: null, dataUse: "standard", transport: "chat-completions", resolvedMetadata: hosted },
        ]],
      ]),
    });
    expect(catalogs.candidates.get(accessProviderAccountKey(candidate))?.models?.get("llama-3.3-70b")?.[0]?.resolvedMetadata).not.toHaveProperty("outputLimit");
    expect(catalogRequests).toEqual([["hosting"]]);
    expect(fetchCalls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("a declared dated snapshot takes its own catalog row, and an unlisted spelling the preferred row of its model", () => {
  const may = modelInfo("openai", "gpt-4o-2024-05-13", "gpt", 5, 15, "2024-05-13", { outputLimit: 4_096 });
  const august = modelInfo("openai", "gpt-4o-2024-08-06", "gpt", 2.5, 10, "2024-08-06", { outputLimit: 16_384 });
  const rows = [{ wireModelId: "gpt-4o-2024-05-13", metadata: may }, { wireModelId: "gpt-4o-2024-08-06", metadata: august }];
  const described = (declared: string, catalog: typeof rows) => staticOfferingMap([declared], "chat-completions", catalog).get("gpt-4o")?.[0]?.resolvedMetadata;

  for (const catalog of [rows, rows.toReversed()]) {
    expect(described("GPT-4o-2024-05-13", catalog)).toBe(may);
    expect(described("gpt-4o-2024-08-06", catalog)).toBe(august);
    expect(described("gpt-4o", catalog)).toBe(august);
  }
});
