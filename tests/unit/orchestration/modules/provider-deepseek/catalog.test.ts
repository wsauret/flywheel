import { expect, test } from "bun:test";
import { join } from "node:path";
import { Redacted } from "effect";
import type { AuthContext } from "../../../../../src/infra/providers/auth/auth-context.js";
import type { CatalogModelOffering } from "../../../../../src/infra/providers/catalog-model-offering.js";
import { effortOptionsForMetadata } from "../../../../../src/infra/providers/llm/models/model-compat.js";
import type { AccessProviderBuild } from "../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { deepseekModule } from "../../../../../src/orchestration/modules/provider-deepseek/module.js";
import { fakeAvailability } from "../../agent-runtime/llm/_provider-chain-harness.js";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { createModelsClient } from "../../../../../src/infra/providers/llm/models/models.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { authProviders } from "../../../../helpers/auth-context.js";
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection, testProviderSessionLifetime } from "../../../../helpers/provider-authority.js";
import { AUTH_DIR, AUTH_NONE } from "../../config/_model-listing-fixtures.js";

const classifySlot = credentialSlotClassifier(testCapabilityModules());
const LINEAGE = "c16045ec-29e2-43c7-bcde-ea7dc1e95280";
const temporaryDirectory = temporaryDirectories();

test("DeepSeek takes efforts from its own listing, fills omitted efforts, prices, and reasoning field from models.dev, and names models by the models.dev snapshot", async () => {
  const root = temporaryDirectory("flywheel-deepseek-listing-");
  const original = globalThis.fetch;
  const listings: { url: string; authorization: string | null }[] = [];
  const sentRequests: { reasoningEffort: unknown; thinking: unknown }[] = [];
  const deepseekListing = [
    { id: "deepseek-flash", object: "model", owned_by: "deepseek", effort: { supported_levels: ["low", "medium", "high", "max"], default_level: "high" } },
    { id: "deepseek-v4-pro", object: "model", owned_by: "deepseek", effort: { supported_levels: ["high", "max"], default_level: "high" } },
    { id: "deepseek-preview", object: "model", owned_by: "deepseek" },
  ];
  const document = modelsDevDocument();
  const deepseekModel = (id: string, snapshot: string) => ({
    id, name: id, canonical_model_id: snapshot, reasoning: true, tool_call: true,
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
    interleaved: { field: "reasoning_content" },
    cost: { input: 0.5, output: 2, cache_read: 0.05 },
    limit: { context: 1_000_000, output: 384_000 },
  });
  document.deepseek = { id: "deepseek", name: "DeepSeek", npm: "@ai-sdk/openai-compatible", models: {
    "deepseek-flash": deepseekModel("deepseek-flash", "deepseek/deepseek-v4.1-flash-1017"),
    "deepseek-v4-pro": deepseekModel("deepseek-v4-pro", "deepseek/deepseek-v4-pro-0813"),
  } };
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.deepseek.com/chat/completions") {
      const body: { reasoning_effort?: unknown; thinking?: unknown } = JSON.parse(String(init?.body));
      sentRequests.push({ reasoningEffort: body.reasoning_effort, thinking: body.thinking });
      return new Response(JSON.stringify({ error: { message: "recorded", type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    if (!url.startsWith("https://api.deepseek.com")) return Response.json(combinedModelsDevProviders(document));
    listings.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
    return Response.json({ object: "list", data: deepseekListing });
  }, { preconnect: original.preconnect });
  try {
    const modelsClient = createModelsClient(join(root, "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({ classifySlot, authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient });
    const auth: AuthContext = { ...AUTH_NONE, providers: authProviders({ base: AUTH_NONE.providers, apiKeys: { deepseek: "deepseek-key" } }), credentialLineages: { deepseek: LINEAGE } };

    const candidate = (await client.getModelCatalogs(auth, { mode: "fresh" })).candidates.get(accessProviderAccountKey({ kind: "singleton", providerId: "deepseek" }));

    expect(listings).toEqual([{ url: "https://api.deepseek.com/models", authorization: "Bearer deepseek-key" }]);
    expect(candidate?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party" });
    expect(new Map([...candidate?.models ?? []].map(([modelId, offerings]) => [modelId, offerings.map((offering) => offering.wireModelId)]))).toEqual(new Map([
      ["deepseek-v4.1-flash-1017", ["deepseek-flash"]],
      ["deepseek-v4-pro-0813", ["deepseek-v4-pro"]],
      ["deepseek-preview", ["deepseek-preview"]],
    ]));
    const byWire = new Map([...candidate?.models?.values() ?? []].flat().map((offering) => [offering.wireModelId, offering]));
    const flash = byWire.get("deepseek-flash");
    const pro = byWire.get("deepseek-v4-pro");
    const preview = byWire.get("deepseek-preview");
    if (flash === undefined || pro === undefined || preview === undefined) throw new Error("expected listed DeepSeek offerings");
    for (const offering of [flash, pro]) {
      expect(offering.resolvedMetadata).toMatchObject({
        interleavedReasoningField: "reasoning_content",
        pricing: { status: "available", rateCard: { input: 0.5, output: 2, cacheRead: 0.05 } },
      });
    }
    expect(flash.resolvedMetadata?.reasoningEfforts).toEqual(["low", "medium", "high", "max"]);
    expect(effortOptionsForMetadata(flash.resolvedMetadata)).toEqual(["low", "medium", "high", "max"]);
    expect(pro.resolvedMetadata?.reasoningEfforts).toEqual(["high", "max"]);
    expect(effortOptionsForMetadata(pro.resolvedMetadata)).toEqual(["high", "max"]);
    expect(preview.resolvedMetadata?.reasoningEfforts).toBeUndefined();

    const build = clientBuild(flash);
    const adapter = await deepseekModule.contributions[0].value.createClient(build);
    const dsClient = await (await adapter.stage({ attribution: build.attribution, accountOfferings: [] })).connect();
    for (const reasoningEffort of ["medium", "max"] as const) {
      try {
        for await (const _event of dsClient.streamWithTools({
          messages: [{ kind: "user", origin: "human", content: "Hi." }], tools: [], systemPrompt: { stable: "", session: "", conversation: "" }, reasoningEffort,
        } satisfies StreamOptions)) { /* The recorded refusal ends the stream. */ }
      } catch { /* The recorded refusal fails the request after its body was sent. */ }
    }
    expect(sentRequests).toEqual([
      { reasoningEffort: "medium", thinking: { type: "enabled" } },
      { reasoningEffort: "max", thinking: { type: "enabled" } },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

function clientBuild(offering: CatalogModelOffering): AccessProviderBuild {
  const metadata = offering.resolvedMetadata;
  if (metadata === undefined) throw new Error("expected listed model metadata");
  const candidate = { kind: "singleton", providerId: "deepseek", spendMode: "direct_api" } as const;
  return {
    notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(),
    candidate, providerIdentity: { name: "DeepSeek API Key", credential: "api_key" },
    model: metadata.id, wireModelId: offering.wireModelId, family: metadata.family,
    modelsClient: { async refresh() {}, getProviderCatalog: () => [], getTokenizerIdentity: () => undefined },
    connection: {
      id: "connection", profileId: "default", authDir: "/scratch/auth", oauthPersistence: "memory-only",
      auth: { providers: new Map([["deepseek", { kind: "api_key", key: Redacted.make("deepseek-key") }]]), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map(),
    },
    classifySlot: () => "metered", availability: fakeAvailability({}).availability, ...projectFolders("/scratch"),
    attribution: { candidate, wireModelId: offering.wireModelId, dataUse: offering.dataUse, resolvedModelMetadata: metadata, transport: "chat-completions" },
    recordModelRefusal: () => {},
  };
}
