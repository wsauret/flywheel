import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelsClient, customProviderModelInfo } from "../../../../../../src/infra/providers/llm/models/models.js";
import { admitModelsDocument } from "../../../../../../src/infra/providers/llm/models/models-document.js";
import { installCustomProviders } from "../../../../../helpers/custom-providers.js";
import { combinedModelsDevDocument, combinedModelsDevProviders, modelsDevDocument, type MutableModelsDevProviders } from "../../../../../helpers/model-catalog-fixtures.js";

const originalFetch = globalThis.fetch;
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "flywheel-model-index-")); });
afterEach(() => {
  globalThis.fetch = originalFetch;
  installCustomProviders([]);
  rmSync(directory, { recursive: true, force: true });
});

/** A client that reads the providers of `sourceDocument` from its archive. */
function archivedClient(sourceDocument: MutableModelsDevProviders) {
  const snapshot = join(directory, "models.json");
  writeFileSync(snapshot, JSON.stringify(combinedModelsDevProviders(sourceDocument)));
  return createModelsClient(snapshot);
}

test("relaxed collisions retain catalog order and do not replace later exact matches", async () => {
  const document = modelsDevDocument();
  document.anthropic = { name: "Anthropic", models: {
    "claude-3.5-sonnet": { id: "claude-3.5-sonnet", cost: { input: 2, output: 10 } },
    "claude-3-5-sonnet": { id: "claude-3-5-sonnet", cost: { input: 9, output: 45 } },
  } };
  const client = archivedClient(document);

  const rows = client.getProviderCatalog(["anthropic"], 10);
  expect(rows.find(({ wireModelId }) => wireModelId === "claude-3.5-sonnet")?.metadata.cost.input).toBe(2);
  expect(rows.find(({ wireModelId }) => wireModelId === "claude-3-5-sonnet")?.metadata.cost.input).toBe(9);
});

test("custom provider metadata remains owned by its current definition", () => {
  const custom = { id: "proxy", section: "custom_providers" as const, displayName: "Proxy", baseUrl: "https://example.invalid/v1", modelIds: new Set(["vendor/shared", "local-only"]), catalogId: "provider-1", contextLimit: 64_000 };
  expect(customProviderModelInfo(custom, "local-only")).toMatchObject({ provider: "proxy", contextLimit: 64_000, cost: { input: 0, output: 0 }, toolCall: true });
  expect(customProviderModelInfo({ ...custom, contextLimit: 128_000 }, "local-only")).toMatchObject({ provider: "proxy", contextLimit: 128_000 });
});

test("document admission retains consumed metadata and discards unrelated upstream fields", () => {
  const document = modelsDevDocument();
  document.anthropic = {
    name: "Anthropic", website: "https://example.invalid", models: {
      example: {
        id: "example", description: "Unconsumed provider prose", release_date: "2026-09-01", knowledge: "2026-01-31",
        cost: { input: 2, output: 4, unrelated: "unused", context_over_200k: { input: 3, output: 6 } },
        reasoning_options: [{ type: "effort", values: ["low", "high"], label: "Unconsumed label" }],
        interleaved: { field: "reasoning_content" },
      },
    },
  };
  expect(admitModelsDocument(JSON.stringify(combinedModelsDevProviders(document))).document.anthropic).toEqual({
    name: "Anthropic", models: {
      example: {
        id: "example", release_date: "2026-09-01", knowledge: "2026-01-31",
        cost: { input: 2, output: 4, context_over_200k: { input: 3, output: 6 } },
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        interleaved: { field: "reasoning_content" },
      },
    },
  });
  expect(archivedClient(document).getProviderCatalog(["anthropic"], 10)[0]?.metadata).toMatchObject({
    knowledgeCutoff: "2026-01-31",
    interleavedReasoningField: "reasoning_content",
  });
});

test("fast modes keep their own price and headers, an OpenAI tier keeps the long-context step, and no unknown shape fails the document", () => {
  const document = modelsDevDocument();
  const fastTier = { cost: { input: 4, output: 16, cache_read: 0.5 }, provider: { body: { service_tier: "priority" } } };
  document.openai = { name: "OpenAI", models: {
    tiered: { id: "tiered", cost: { input: 2, output: 8, cache_read: 0.25, context_over_200k: { input: 4, output: 12, cache_read: 0.5 } }, experimental: { modes: { fast: fastTier, ultrafast: fastTier } } },
    "other-modes": { id: "other-modes", cost: { input: 2, output: 8 }, experimental: { modes: { flex: { provider: { body: { service_tier: "flex" } } }, fast: { provider: { body: { service_tier: "flex" } } } } } },
    unfamiliar: { id: "unfamiliar", cost: { input: 2, output: 8 }, experimental: { modes: ["fast"] } },
    flag: { id: "flag", cost: { input: 2, output: 8 }, experimental: true },
    "bad-header": { id: "bad-header", cost: { input: 2, output: 8 }, experimental: { modes: { fast: { provider: { body: { speed: "fast" }, headers: { "anthropic-beta": 7 } } } } } },
  } };
  document.anthropic = { name: "Anthropic", models: {
    flat: { id: "flat", cost: { input: 5, output: 25, context_over_200k: { input: 10, output: 37.5 } }, experimental: { modes: { fast: {
      cost: { input: 10, output: 50 }, provider: { body: { speed: "fast" }, headers: { "anthropic-beta": "fast-mode-2026-02-01" } },
    } } } },
    unpriced: { id: "unpriced", cost: { input: 5, output: 25 }, experimental: { modes: { fast: { provider: { body: { speed: "fast" } } } } } },
  } };
  const client = archivedClient(document);
  const fastOf = (provider: string) => Object.fromEntries(client.getProviderCatalog([provider], 10).map((row) => [row.wireModelId, row.fast]));

  const openai = fastOf("openai");
  // models.dev states no long-context price for the tier, so its step scales as the standard price does.
  expect(openai.tiered?.pricing).toMatchObject({ status: "available", rateCard: { input: 4, output: 16, cacheRead: 0.5, highContext: { threshold: 200_000, input: 8, output: 24, cacheRead: 1 } } });
  expect(openai).toMatchObject({ "other-modes": undefined, unfamiliar: undefined, flag: undefined, "bad-header": undefined });
  const anthropic = fastOf("anthropic");
  expect(anthropic.flat).toMatchObject({ headers: { "anthropic-beta": "fast-mode-2026-02-01" }, pricing: { rateCard: { input: 10, output: 50 } } });
  expect(anthropic.flat?.pricing?.status === "available" && anthropic.flat.pricing.rateCard).not.toHaveProperty("highContext");
  expect(anthropic.unpriced).toEqual({});
  // The shared metadata can describe the model on another route, so it never holds the mode.
  expect(client.getProviderCatalog(["anthropic"], 10).every(({ metadata }) => metadata.fast === undefined)).toBe(true);
});

test("provider catalog preserves wire identity and resolves transport and canonical relationships", async () => {
  const document = modelsDevDocument();
  document.xai = {
    id: "xai",
    name: "xAI",
    npm: "@ai-sdk/xai",
    models: {
      "grok-4": { id: "grok-4", cost: { input: 2, output: 8 } },
      shared: { id: "shared", cost: { input: 1, output: 2 } },
    },
  };
  document.openrouter = {
    id: "openrouter",
    name: "OpenRouter",
    npm: "@openrouter/ai-sdk-provider",
    models: {
      "xai/grok-4": {
        id: "xai/grok-4",
        provider: { npm: "@ai-sdk/openai-compatible" },
        cost: { input: 3, output: 9 },
      },
      "unknown/shared": { id: "unknown/shared", cost: { input: 4, output: 10 } },
      "~x-ai/grok-latest": { id: "~x-ai/grok-latest", cost: { input: 5, output: 11 } },
    },
  };
  document["provider-1"] = {
    id: "provider-1",
    name: "Unrelated",
    npm: "@ai-sdk/openai-compatible",
    models: { shared: { id: "shared", cost: { input: 5, output: 12 } } },
  };
  const client = archivedClient(document);
  const rows = client.getProviderCatalog(["openrouter"], 10);

  expect(rows).toEqual([
    {
      providerId: "openrouter",
      providerName: "OpenRouter",
      wireModelId: "xai/grok-4",
      dataUse: "standard",
      metadata: expect.objectContaining({ id: "xai/grok-4", provider: "openrouter" }),
      provenance: "last-known-good",
      canonical: { providerId: "xai", modelId: "grok-4" },
      transport: { npm: "@ai-sdk/openai-compatible" },
    },
    {
      providerId: "openrouter",
      providerName: "OpenRouter",
      wireModelId: "unknown/shared",
      dataUse: "standard",
      metadata: expect.objectContaining({ id: "unknown/shared", provider: "openrouter" }),
      provenance: "last-known-good",
      canonical: null,
      transport: { npm: "@openrouter/ai-sdk-provider" },
    },
    {
      providerId: "openrouter",
      providerName: "OpenRouter",
      wireModelId: "~x-ai/grok-latest",
      dataUse: "standard",
      metadata: expect.objectContaining({ id: "~x-ai/grok-latest", provider: "openrouter" }),
      provenance: "last-known-good",
      canonical: null,
      transport: { npm: "@openrouter/ai-sdk-provider" },
    },
  ]);
});

test("combined catalogs require exact namespaced identities but admit provider-owned bare ids", async () => {
  const combined = combinedModelsDevDocument();
  combined.models["owner/shared"] = { id: "owner/shared", cost: { input: 1, output: 2 } };
  combined.models["owner/muse-1"] = { id: "owner/muse-1", cost: { input: 1, output: 2 } };
  combined.models["owner/snapshot-4-5-20260101"] = { id: "owner/snapshot-4-5-20260101", cost: { input: 1, output: 2 } };
  combined.models["owner/snapshot-4-5-20260201"] = { id: "owner/snapshot-4-5-20260201", cost: { input: 1, output: 2 } };
  combined.providers.routeA = {
    id: "route-a",
    name: "Route A",
    models: {
      shared: { id: "owner/shared", cost: { input: 3, output: 4 } },
      snapshot: { id: "owner/snapshot-4-5-20260101", cost: { input: 3, output: 4 } },
      contributor: { id: "owner/muse-1-contributor", cost: { input: 3, output: 4 } },
      moving: { id: "~owner/shared-latest" },
      absent: { id: "owner/absent" },
    },
  };
  combined.providers.routeB = {
    id: "route-b",
    name: "Route B",
    models: {
      shared: { id: "owner/shared", cost: { input: 5, output: 6 } },
      snapshot: { id: "owner/snapshot-4-5-20260201", cost: { input: 5, output: 6 } },
    },
  };
  combined.providers.direct = {
    id: "owner",
    name: "Direct",
    models: {
      known: { id: "known" },
      absent: { id: "absent" },
      moving: { id: "~moving" },
    },
  };
  combined.models["owner/known"] = { id: "owner/known" };
  globalThis.fetch = Object.assign(async () => new Response(JSON.stringify(combined)), { preconnect: originalFetch.preconnect });

  const client = createModelsClient(join(directory, "models.json"));
  await client.refresh(new AbortController().signal);
  const rows = client.getProviderCatalog(["routeA", "routeB"], 10);

  expect(rows.map(({ providerId, wireModelId, dataUse, canonical }) => ({ providerId, wireModelId, dataUse, canonical }))).toEqual([
    { providerId: "route-a", wireModelId: "owner/shared", dataUse: "standard", canonical: { providerId: "owner", modelId: "shared" } },
    { providerId: "route-a", wireModelId: "owner/snapshot-4-5-20260101", dataUse: "standard", canonical: { providerId: "owner", modelId: "snapshot-4.5" } },
    { providerId: "route-a", wireModelId: "owner/muse-1-contributor", dataUse: "contributor", canonical: { providerId: "owner", modelId: "muse-1" } },
    { providerId: "route-a", wireModelId: "~owner/shared-latest", dataUse: "standard", canonical: null },
    { providerId: "route-a", wireModelId: "owner/absent", dataUse: "standard", canonical: null },
    { providerId: "route-b", wireModelId: "owner/shared", dataUse: "standard", canonical: { providerId: "owner", modelId: "shared" } },
    { providerId: "route-b", wireModelId: "owner/snapshot-4-5-20260201", dataUse: "standard", canonical: { providerId: "owner", modelId: "snapshot-4.5" } },
  ]);

  expect(client.getProviderCatalog(["direct"], 10).map(({ wireModelId, canonical }) => [wireModelId, canonical])).toEqual([
    ["known", { providerId: "owner", modelId: "known" }],
    ["absent", { providerId: "owner", modelId: "absent" }],
    ["~moving", null],
  ]);
});
