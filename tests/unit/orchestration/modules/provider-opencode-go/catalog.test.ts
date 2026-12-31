import { expect, test } from "bun:test";
import { join } from "node:path";
import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import { writeProviderModelCatalog } from "../../../../../src/infra/providers/auth/provider-models/provider-model-catalog-store.js";
import { AuthProfileStore } from "../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import type { CatalogModelOffering } from "../../../../../src/infra/providers/catalog-model-offering.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { normalizeResolvedCatalogRows } from "../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import { providerModelInfo } from "../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { clampReasoningEffort, effortOptionsForMetadata } from "../../../../../src/infra/providers/llm/models/model-compat.js";
import { createModelsClient } from "../../../../../src/infra/providers/llm/models/models.js";
import type { AccessProviderBuild } from "../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { opencodeGoModule } from "../../../../../src/orchestration/modules/provider-opencode-go/module.js";
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js";
import { authProviders } from "../../../../helpers/auth-context.js";
import { catalogProfile } from "../../../../helpers/catalog-profile.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection, testProviderSessionLifetime } from "../../../../helpers/provider-authority.js";
import { fakeAvailability } from "../../agent-runtime/llm/_provider-chain-harness.js";
import { AUTH_DIR, AUTH_NONE } from "../../config/_model-listing-fixtures.js";
import { OPENCODE_GO_API_BASE, OPENCODE_GO_V1_BASE } from "../../../../../src/orchestration/modules/provider-opencode-go/wire.js";

const classifySlot = credentialSlotClassifier(testCapabilityModules());
const temporaryDirectory = temporaryDirectories();

test("OpenCode Go names its models by the models.dev snapshot and makes a free wire a free route only beside a paid wire", async () => {
  const root = temporaryDirectory("flywheel-opencode-go-listing-");
  const original = globalThis.fetch;
  const document = modelsDevDocument();
  const goModel = (id: string, snapshot?: string) => ({
    id, name: id, ...(snapshot === undefined ? {} : { canonical_model_id: snapshot }), tool_call: true,
    cost: { input: 1, output: 2 }, limit: { context: 200_000, output: 32_000 },
  });
  const models = [
    goModel("minimax-m3.1-flash", "minimax/MiniMax-M3.1-Flash"),
    goModel("minimax-m3.1-flash-free", "minimax/MiniMax-M3.1-Flash"),
    goModel("beam-free", "reflection/beam-1.0-501b-a23b"),
    goModel("deepseek-v4-pro", "deepseek/deepseek-v4-pro"),
    goModel("space-bunny"),
    goModel("cat-jam-free"),
  ];
  document["opencode-go"] = { id: "opencode-go", name: "OpenCode Go", npm: "@ai-sdk/openai-compatible", models: Object.fromEntries(models.map((model) => [model.id, model])) };
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    if (!url.startsWith(OPENCODE_GO_API_BASE)) return Response.json(combinedModelsDevProviders(document));
    return Response.json({ object: "list", data: models.map(({ id }) => ({ id, object: "model" })) });
  }, { preconnect: original.preconnect });
  try {
    const modelsClient = createModelsClient(join(root, "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({
      classifySlot, authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient,
      captureSubscriptions: () => new Map([["opencode_go", [{ instanceId: "go", credential: { type: "api_key", key: Redacted.make("go-key") } }]]]),
    });

    const candidate = (await client.getModelCatalogs(AUTH_NONE, { mode: "fresh" })).candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "opencode_go", instanceId: "go" }));

    expect(candidate?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party" });
    expect(new Map([...candidate?.models ?? []].map(([modelId, offerings]) => [modelId, offerings.map(({ wireModelId, routeKind }) => ({ wireModelId, routeKind }))]))).toEqual(new Map([
      ["minimax-m3.1-flash", [{ wireModelId: "minimax-m3.1-flash", routeKind: undefined }, { wireModelId: "minimax-m3.1-flash-free", routeKind: "free" }]],
      ["beam-1.0-501b-a23b", [{ wireModelId: "beam-free", routeKind: undefined }]],
      ["deepseek-v4-pro", [{ wireModelId: "deepseek-v4-pro", routeKind: undefined }]],
      ["space-bunny", [{ wireModelId: "space-bunny", routeKind: undefined }]],
      ["cat-jam-free", [{ wireModelId: "cat-jam-free", routeKind: undefined }]],
    ]));
  } finally {
    globalThis.fetch = original;
  }
});

test("Flash 1214 pairs the two chat wires per Go account and loses Fast when its matching row leaves", async () => {
  const original = globalThis.fetch;
  const id = "deepseek-v4.1-flash";
  const model = `${id}-1214`;
  const standard = {
    id, canonical_id: `deepseek/${model}`, type: "chat", recommended_api: "chat-completions",
    cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
    go: { monthly_usage: { go: 100, "go-plus": 200 } },
  };
  const fast = {
    ...standard, id: `${id}-fast`,
    cost: { text: { input: { price: 0.3, cache: { read: 0.006 } }, output: { price: 1.2 } } },
    go: { monthly_usage: { go: 20, "go-plus": 80 } },
  };
  const document = modelsDevDocument();
  document["opencode-go"] = {
    id: "opencode-go", name: "OpenCode Go", npm: "@ai-sdk/openai-compatible",
    models: Object.fromEntries([fast, standard].map((row) => [row.id, {
      id: row.id, name: row.id, canonical_model_id: row.canonical_id, tool_call: true,
      cost: { input: 1, output: 2 }, limit: { context: 200_000, output: 32_000 },
    }])),
  };
  let data = [fast, standard];
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith(OPENCODE_GO_API_BASE)) return Response.json(combinedModelsDevProviders(document));
    return Response.json({ data: new Headers(init?.headers).get("authorization") === "Bearer paired" ? data : [standard] });
  }, { preconnect: original.preconnect });
  try {
    const modelsClient = createModelsClient(join(temporaryDirectory("go-fast-"), "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({
      classifySlot, authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient,
      captureSubscriptions: () => new Map([["opencode_go", ["paired", "plain"].map((instanceId) => ({
        instanceId, credential: { type: "api_key" as const, key: Redacted.make(instanceId) },
      }))]]),
    });
    for (const [rows, offered] of [
      [[fast, standard], true], [[standard, fast], true], [[standard], false],
      [[standard, { ...fast, canonical_id: "deepseek/other" }], false],
      [[standard, { ...fast, type: "image" }], false],
    ] as const) {
      data = [...rows];
      const { candidates } = await client.getModelCatalogs(AUTH_NONE, { mode: "fresh" });
      const offers = (instanceId: string) => candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "opencode_go", instanceId }))?.models;
      expect([...offers("paired")?.keys() ?? []]).toEqual([model]);
      expect(offers("plain")?.get(model)?.[0]?.resolvedMetadata?.fast).toBeUndefined();
      const routes = offers("paired")?.get(model);
      expect(routes?.map((route) => route.wireModelId)).toEqual([id]);
      const info = routes?.[0]?.resolvedMetadata;
      if (offered) {
        expect(info?.fast).toMatchObject({
          description: expect.stringMatching(/2x.*10x.*5x/),
          pricing: { status: "available", rateCard: { input: 0.3, cacheRead: 0.006, output: 1.2 }, provenance: { model: fast.id } },
        });
        expect(info?.cost.input).toBe(0.15);
      } else expect(info?.fast).toBeUndefined();
    }
    data = [standard, fast];
    const moved = `${id}-1017`;
    document["opencode-go"].models[id]!.canonical_model_id = `deepseek/${moved}`;
    await modelsClient.refresh(new AbortController().signal);
    const listing = await client.getModelCatalogs(AUTH_NONE, { mode: "fresh" });
    const paired = listing.candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "opencode_go", instanceId: "paired" }));
    expect([...paired?.models?.keys() ?? []]).toEqual([moved]);
    expect(paired?.models?.get(moved)?.[0]?.resolvedMetadata?.fast).toBeUndefined();
  } finally {
    globalThis.fetch = original;
  }
});

test("OpenCode Go unions its effort list with its maker's models.dev efforts and sends them on the wire", async () => {
  const root = temporaryDirectory("flywheel-opencode-go-efforts-");
  const original = globalThis.fetch;
  const sentEfforts: unknown[] = [];
  const goListingRows = [
    { id: "kimi-k3.2-flash", canonical_id: "moonshotai/kimi-k3.2-flash", object: "model", capabilities: { reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["low", "high", "max"] } } },
    { id: "kimi-k3", canonical_id: "moonshotai/kimi-k3", object: "model", capabilities: { reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["low", "high"] } } },
    { id: "deepseek-v4.1-flash", canonical_id: "deepseek/deepseek-v4.1-flash-1214", object: "model", capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } } },
    { id: "no-canonical-id", object: "model", capabilities: { reasoning: { supported: true, effort: ["low", "medium"] } } },
    { id: "maker-only", canonical_id: "moonshotai/maker-only", object: "model", capabilities: { reasoning: { supported: true } } },
    { id: "with-none", canonical_id: "moonshotai/with-none", object: "model", capabilities: { reasoning: { supported: true, effort: ["none", "low", "high"] } } },
    { id: "no-efforts-anywhere", canonical_id: "moonshotai/no-efforts-anywhere", object: "model", capabilities: { reasoning: { supported: true } } },
  ];
  const document = modelsDevDocument();
  const goDevRow = (id: string, efforts: readonly string[]) => ({
    id, name: id, canonical_model_id: `moonshotai/${id}`, tool_call: true, reasoning: true,
    reasoning_options: [{ type: "effort", values: efforts }],
    cost: { input: 1, output: 2 }, limit: { context: 200_000, output: 32_000 },
  });
  document["opencode-go"] = {
    id: "opencode-go", name: "OpenCode Go", npm: "@ai-sdk/openai-compatible",
    models: {
      "kimi-k3.2-flash": goDevRow("kimi-k3.2-flash", ["low", "high", "max"]),
      "kimi-k3": goDevRow("kimi-k3", ["low", "high"]),
      "deepseek-v4.1-flash": { ...goDevRow("deepseek-v4.1-flash", ["low", "high"]), canonical_model_id: "deepseek/deepseek-v4.1-flash-1214" },
      "no-canonical-id": { ...goDevRow("no-canonical-id", ["low", "medium", "high"]), canonical_model_id: "moonshotai/no-canonical-id" },
      "maker-only": goDevRow("maker-only", ["low", "high"]),
      "with-none": goDevRow("with-none", ["low", "high"]),
      "no-efforts-anywhere": goDevRow("no-efforts-anywhere", ["low", "high"]),
    },
  };
  const makerRow = (id: string, efforts?: readonly string[]) => ({
    id, name: `Maker ${id}`, tool_call: true, reasoning: true,
    ...(efforts === undefined ? {} : { reasoning_options: [{ type: "effort", values: efforts }] }),
    cost: { input: 1, output: 2 }, limit: { context: 256_000, output: 32_000 },
  });
  document.moonshotai = {
    id: "moonshotai", name: "Moonshot AI", npm: "@ai-sdk/openai-compatible",
    models: {
      "kimi-k3.2-flash": makerRow("kimi-k3.2-flash", ["low", "medium", "high", "xhigh"]),
      "kimi-k3": makerRow("kimi-k3", ["low", "high", "max"]),
      "maker-only": makerRow("maker-only", ["low", "medium", "high", "xhigh", "max"]),
      "with-none": makerRow("with-none", ["low", "medium"]),
      "no-efforts-anywhere": makerRow("no-efforts-anywhere"),
    },
  };
  document.deepseek = {
    id: "deepseek", name: "DeepSeek", npm: "@ai-sdk/openai-compatible",
    models: {
      // models.dev lists this snapshot under the `deepseek-flash` id, never under `deepseek-v4.1-flash-1214`.
      "deepseek-flash": makerRow("deepseek-flash", ["low"]),
    },
  };

  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${OPENCODE_GO_V1_BASE}/models`) return Response.json({ object: "list", data: goListingRows });
    if (url.endsWith("/chat/completions")) {
      const body: { reasoning_effort?: unknown } = JSON.parse(String(init?.body));
      sentEfforts.push(body.reasoning_effort ?? null);
      return new Response(JSON.stringify({ error: { message: "recorded" } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith(OPENCODE_GO_API_BASE)) throw new Error(`unexpected Go request ${url}`);
    return Response.json(combinedModelsDevProviders(document));
  }, { preconnect: original.preconnect });
  try {
    const modelsClient = createModelsClient(join(root, "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({
      classifySlot, authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient,
      captureSubscriptions: () => new Map([["opencode_go", [{ instanceId: "go", credential: { type: "api_key", key: Redacted.make("go-key") } }]]]),
    });
    const candidate = (await client.getModelCatalogs(AUTH_NONE, { mode: "fresh" })).candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "opencode_go", instanceId: "go" }));
    const byWire = new Map([...candidate?.models?.values() ?? []].flat().map((offering) => [offering.wireModelId, offering]));
    const optionsOf = (wire: string) => effortOptionsForMetadata(byWire.get(wire)?.resolvedMetadata);

    expect(optionsOf("kimi-k3.2-flash")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(optionsOf("kimi-k3")).toEqual(["low", "high", "max"]);
    // A canonical_id that models.dev's maker provider does not list under that id adds no maker levels.
    expect(optionsOf("deepseek-v4.1-flash")).toEqual(["low", "high", "max"]);
    expect(byWire.get("deepseek-v4.1-flash")?.resolvedMetadata?.reasoningEfforts).toEqual(["low", "high", "max"]);
    expect(optionsOf("no-canonical-id")).toEqual(["low", "medium"]);
    expect(optionsOf("maker-only")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(byWire.get("with-none")?.resolvedMetadata?.reasoningEfforts).toEqual(["none", "low", "medium", "high"]);
    expect(optionsOf("with-none")).toEqual(["low", "medium", "high"]);
    // With neither Go nor its maker stating efforts, the models.dev opencode-go entry fills them as before.
    expect(optionsOf("no-efforts-anywhere")).toEqual(["low", "high"]);

    const flash = byWire.get("kimi-k3.2-flash");
    const flashInfo = flash?.resolvedMetadata;
    if (flash === undefined || flashInfo === undefined) throw new Error("expected listed kimi-k3.2-flash");
    expect(clampReasoningEffort("xhigh", flashInfo, ["low", "medium", "high"])).toBe("xhigh");
    expect(clampReasoningEffort("max", flashInfo, ["low", "medium", "high"])).toBe("max");

    const build = goClientBuild(flash, flashInfo.id);
    const adapter = await opencodeGoModule.contributions[0].value.createClient(build);
    const goClient = await (await adapter.stage({ attribution: build.attribution, accountOfferings: [] })).connect();
    for (const reasoningEffort of ["medium", "xhigh", "max"] as const) {
      try {
        for await (const _event of goClient.streamWithTools({
          messages: [{ kind: "user", origin: "human", content: "Hi." }], tools: [], systemPrompt: { stable: "", session: "", conversation: "" }, reasoningEffort, providerSessionKey: "provider-session-stable",
        } satisfies StreamOptions)) { /* The recorded refusal ends the stream. */ }
      } catch { /* The recorded refusal fails the request after its body was sent. */ }
    }
    expect(sentEfforts).toEqual(["medium", "xhigh", "max"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a Go catalog saved before effort lists shows today's levels until its refresh, then five from saved rows", async () => {
  const root = temporaryDirectory("flywheel-opencode-go-saved-efforts-");
  const access = await new AuthProfileStore(root).create("default");
  const lineage = "c16045ec-29e2-43c7-bcde-ea7dc1e95280";
  access.writeFile("auth.json", JSON.stringify({
    opencode_go: [{ id: "go", identity: "go", lineageId: lineage, credential: { type: "api_key", key: "go-key" } }],
  }));
  const authDir = access.authDirectory;
  const goDefinition = opencodeGoModule.contributions[0].value.definition;
  const goDynamic = goDefinition.dynamicCatalog;
  if (goDynamic === undefined) throw new Error("expected Go dynamic catalog");

  const document = modelsDevDocument();
  const flashDev = (provider: string, efforts: readonly string[]) => ({
    id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash", tool_call: true, reasoning: true,
    ...(provider === "opencode-go" ? { canonical_model_id: "moonshotai/kimi-k3.2-flash" } : {}),
    reasoning_options: [{ type: "effort", values: efforts }],
    cost: { input: 1, output: 2 }, limit: { context: 256_000, output: 32_000 },
  });
  document["opencode-go"] = { id: "opencode-go", name: "OpenCode Go", npm: "@ai-sdk/openai-compatible", models: { "kimi-k3.2-flash": flashDev("opencode-go", ["low", "high", "max"]) } };
  document.moonshotai = { id: "moonshotai", name: "Moonshot AI", npm: "@ai-sdk/openai-compatible", models: { "kimi-k3.2-flash": flashDev("moonshotai", ["low", "medium", "high", "xhigh"]) } };

  // The exact row an earlier build saved: no canonical_id in metadata and no reasoningEfforts on resolvedMetadata.
  const oldRows = normalizeResolvedCatalogRows([{
    modelId: "kimi-k3.2-flash", wireModelId: "kimi-k3.2-flash", metadata: { object: "model" },
    resolvedMetadata: providerModelInfo({ provider: "opencode", id: "kimi-k3.2-flash" }),
  }], goDynamic.limits, goDynamic.isFreeWire);
  if (oldRows.kind !== "valid") throw new Error("expected valid pre-change saved rows");

  const original = globalThis.fetch;
  let listingFetches = 0;
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(OPENCODE_GO_API_BASE)) {
      listingFetches += 1;
      return Response.json({
        object: "list",
        data: [{ id: "kimi-k3.2-flash", canonical_id: "moonshotai/kimi-k3.2-flash", object: "model", capabilities: { reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["low", "high", "max"] } } }],
      });
    }
    return Response.json(combinedModelsDevProviders(document));
  }, { preconnect: original.preconnect });
  try {
    await writeProviderModelCatalog(
      catalogProfile(access, [goDefinition], classifySlot),
      { account: { kind: "subscription", providerId: "opencode_go", instanceId: "go" }, lineage },
      oldRows.rows, goDynamic.limits,
    );
    const modelsClient = createModelsClient(join(root, "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const subscriptions = new Map([["opencode_go", [{ instanceId: "go", lineageId: lineage, credential: { type: "api_key" as const, key: Redacted.make("go-key") } }]]]);
    const makeClient = () => createModelListingClient({
      classifySlot, authDir, providers: testProviderSelection(), modelsClient, captureSubscriptions: () => subscriptions,
    });
    const accountKey = accessProviderAccountKey({ kind: "subscription", providerId: "opencode_go", instanceId: "go" });
    const effortsOf = (models: ReadonlyMap<string, readonly CatalogModelOffering[]> | null | undefined) =>
      effortOptionsForMetadata([...models?.values() ?? []].flat().find((offering) => offering.wireModelId === "kimi-k3.2-flash")?.resolvedMetadata);

    // Before its listing refreshes, the pre-change saved row still shows today's three levels, not five.
    const before = await makeClient().getModelCatalogs(AUTH_NONE, { mode: "cached-first" });
    expect(listingFetches).toBe(0);
    expect(effortsOf(before.candidates.get(accountKey)?.models)).toEqual(["low", "high", "max"]);

    const refreshed = await makeClient().getModelCatalogs(AUTH_NONE, { mode: "refresh" });
    expect(listingFetches).toBe(1);
    expect(effortsOf(refreshed.candidates.get(accountKey)?.models)).toEqual(["low", "medium", "high", "xhigh", "max"]);

    // A brand-new client serves five levels from the saved file alone without listing Go.
    const fromDisk = await makeClient().getModelCatalogs(AUTH_NONE, { mode: "cached-first" });
    expect(listingFetches).toBe(1);
    expect(effortsOf(fromDisk.candidates.get(accountKey)?.models)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  } finally {
    globalThis.fetch = original;
    access.close();
  }
});

function goClientBuild(offering: CatalogModelOffering, modelId: string): AccessProviderBuild {
  const metadata = offering.resolvedMetadata;
  if (metadata === undefined) throw new Error("expected listed model metadata");
  const candidate = { kind: "subscription", providerId: "opencode_go", instanceId: "go", spendMode: "included" } as const;
  return {
    notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(),
    candidate, providerIdentity: { name: "OpenCode Go", credential: "api_key" },
    model: modelId, wireModelId: offering.wireModelId, family: metadata.family,
    modelsClient: { async refresh() {}, getProviderCatalog: () => [], getTokenizerIdentity: () => undefined },
    connection: captureProviderConnection({
      profileId: "default", authDir: "/scratch/auth", oauthPersistence: "access-only",
      auth: { providers: authProviders(), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map([["opencode_go", [{ instanceId: "go", credential: { type: "api_key" as const, key: Redacted.make("go-key") } }]]]),
    }),
    classifySlot: () => "subscription", availability: fakeAvailability({}).availability, ...projectFolders("/scratch"),
    attribution: { candidate, wireModelId: offering.wireModelId, dataUse: offering.dataUse, resolvedModelMetadata: metadata, transport: offering.transport ?? "chat-completions" },
    recordModelRefusal: () => {},
  };
}
