import { expect, test } from "bun:test";
import { join } from "node:path";
import { Redacted } from "effect";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { createModelsClient } from "../../../../../src/infra/providers/llm/models/models.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection } from "../../../../helpers/provider-authority.js";
import { AUTH_DIR, AUTH_NONE } from "../../config/_model-listing-fixtures.js";
import { OPENCODE_GO_API_BASE } from "../../../../../src/orchestration/modules/provider-opencode-go/wire.js";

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
