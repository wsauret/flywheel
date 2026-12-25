import { describe, expect, test } from "bun:test";
import type { CatalogModelOffering } from "../../../../../../src/infra/providers/catalog-model-offering.js";
import type { ModelPricing } from "../../../../../../src/infra/providers/llm/models/models.js";
import { enrichProviderModelInfo, fillCatalogRouteModelInfos, providerModelInfo, sharedModelInfos, withConfiguredFacts } from "../../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";

const priced = (provider: string, input: number, output: number): ModelPricing => ({
  status: "available",
  rateCard: { input, output },
  provenance: { source: "provider-api", provider, model: "gpt-next" },
});

const offering = (wireModelId: string, resolvedMetadata?: ReturnType<typeof providerModelInfo>): CatalogModelOffering => ({
  wireModelId,
  metadata: null,
  dataUse: "standard",
  ...(resolvedMetadata === undefined ? {} : { resolvedMetadata }),
});

/** The shared record of one model whose routes arrive in automatic-selection order. */
function mergedRoutes(...routes: ReturnType<typeof providerModelInfo>[]) {
  const shared = sharedModelInfos(routes.map((route, index) => [route.id, [offering(`route-${index}`, route)]] as const)).get(routes[0]!.id);
  if (shared === undefined) throw new Error("Expected a shared record");
  return shared;
}

describe("shared model metadata", () => {
  test("keeps a model whose routes disagree and takes each field from the first route that states it", () => {
    const subscription = providerModelInfo({ provider: "openai", id: "gpt-next", reasoningEfforts: ["low", "high"], contextLimit: 400_000 });
    const aggregator = providerModelInfo({ provider: "openrouter", id: "gpt-next", pricing: priced("openrouter", 2, 10), contextLimit: 300_000, releaseDate: "2026-09-22" });

    const shared = sharedModelInfos([["gpt-next", [offering("gpt-next", subscription)]], ["gpt-next", [offering("openai/gpt-next", aggregator)]]]).get("gpt-next");

    expect(shared).toMatchObject({
      provider: "openai",
      reasoningEfforts: ["low", "high"],
      contextLimit: 400_000,
      cost: { input: 2, output: 10 },
      pricing: { status: "available", provenance: { provider: "openrouter" } },
      releaseDate: "2026-09-22",
    });
    expect(new Set(shared?.providerFields)).toEqual(new Set(["reasoningEfforts", "contextLimit", "pricing", "releaseDate"]));
  });

  test("prefers another route's catalog value over a route's runtime default", () => {
    const bare = providerModelInfo({ provider: "copilot", id: "claude-next" });
    const catalogFilled = enrichProviderModelInfo(
      providerModelInfo({ provider: "anthropic", id: "claude-next", contextLimit: 1_000_000 }),
      modelInfo("anthropic", "claude-next", "claude", 10, 50, "2026-08-28", { outputLimit: 128_000, knowledgeCutoff: "2026-01" }),
    );

    const shared = mergedRoutes(bare, catalogFilled);

    expect(shared).toMatchObject({ family: "anthropic", cost: { input: 10, output: 50 }, outputLimit: 128_000, contextLimit: 1_000_000, releaseDate: "2026-08-28", knowledgeCutoff: "2026-01" });
    expect(shared.providerFields).toEqual(["contextLimit"]);
  });

  test("fills only the defaults of a route and keeps what its own provider and catalog state", () => {
    const shared = mergedRoutes(providerModelInfo({ provider: "anthropic", id: "claude-next", pricing: priced("anthropic", 10, 50), reasoningEfforts: ["low", "max"], outputLimit: 128_000 }));
    const ownCatalog = enrichProviderModelInfo(
      providerModelInfo({ provider: "copilot", id: "claude-next", outputLimit: 64_000 }),
      modelInfo("openai", "claude-next", "claude", 0, 0, "2026-08-01"),
    );
    const catalog = new Map([
      ["claude-next", [offering("claude-next")]],
      ["claude-own", [offering("claude-own", ownCatalog)]],
      ["unknown", [offering("unknown")]],
    ]);

    const filled = fillCatalogRouteModelInfos(catalog, new Map([["claude-next", shared], ["claude-own", shared]]), "github-copilot");

    expect(filled.get("claude-next")?.[0]?.resolvedMetadata).toMatchObject({
      provider: "github-copilot",
      cost: { input: 10, output: 50 },
      reasoningEfforts: ["low", "max"],
      outputLimit: 128_000,
    });
    expect(filled.get("claude-own")?.[0]?.resolvedMetadata).toMatchObject({
      outputLimit: 64_000,
      cost: { input: 0, output: 0 },
      reasoningEfforts: ["low", "max"],
    });
    expect(filled.get("unknown")).toEqual([offering("unknown")]);
  });
});

describe("facts that a config entry states", () => {
  const known = modelInfo("openai", "gpt-next", "gpt", 2, 10, "2026-09-22", { reasoning: true, reasoningEfforts: ["low", "high"], contextLimit: 400_000, totalContextLimit: 400_000, outputLimit: 64_000 });
  const shared = { contextLimit: 32_000, outputLimit: 8_000, efforts: ["medium"] as const };

  test("the facts of one model win over models.dev, and those of all models fill only what no source knows", () => {
    expect(withConfiguredFacts(known, {}, shared)).toMatchObject({ contextLimit: 400_000, totalContextLimit: 400_000, outputLimit: 64_000, reasoningEfforts: ["low", "high"] });
    // The window bounds the prompt and the answer, so a stated window replaces both.
    expect(withConfiguredFacts(known, { contextLimit: 16_000, efforts: [] }, shared)).toMatchObject({ contextLimit: 16_000, totalContextLimit: 16_000, outputLimit: 64_000, reasoning: false, reasoningEfforts: [] });
    expect(withConfiguredFacts(providerModelInfo({ provider: "corp", id: "alias" }), { outputLimit: 4_000 }, shared)).toMatchObject({ contextLimit: 32_000, totalContextLimit: 32_000, outputLimit: 4_000, reasoning: true, reasoningEfforts: ["medium"] });
  });

  test("a model that a source says takes no effort keeps none, and one with no known efforts takes the entry's", () => {
    const { reasoningEfforts: _unstated, ...reasoner } = known;
    expect(withConfiguredFacts({ ...known, reasoning: false, reasoningEfforts: [] }, {}, shared).reasoning).toBe(false);
    expect(withConfiguredFacts(reasoner, {}, shared).reasoningEfforts).toEqual(["medium"]);
    expect(withConfiguredFacts(reasoner, {}, { efforts: [] }).reasoning).toBe(false);
  });

  test("a context window alone states no output limit and no shared budget, as before entries could state one", () => {
    const info = withConfiguredFacts(providerModelInfo({ provider: "corp", id: "alias" }), {}, { contextLimit: 32_000 });
    expect(info.contextLimit).toBe(32_000);
    expect(info).not.toHaveProperty("outputLimit");
    expect(info).not.toHaveProperty("totalContextLimit");
  });
});
