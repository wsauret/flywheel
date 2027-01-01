import { describe, test, expect } from "bun:test";
import {
  modelPowerSortRank,
  resolveSelectedRouteRanks,
  resolveModelForTierAcrossFamilies,
  type TierResolutionOptions,
} from "../../../../../src/orchestration/config/models/model-tiers.js";
import type { ModelFamily } from "../../../../../src/infra/providers/llm/models/model-family.js";
import { modelTierForReference } from "../../../../../src/protocol/auth/model-tier-reference.js";
import { fakeModelInfos, makeModelsClient, modelInfo, tierAvailableModels, tierModelIds } from "../../../../helpers/model-tier-fixtures.js";

const tierOptions = { userDataRoot: "/scratch", modelInfos: fakeModelInfos };
const anthropicAvailable = tierAvailableModels.get("anthropic")!;
const openaiAvailable = tierAvailableModels.get("openai")!;
const googleAvailable = tierAvailableModels.get("google")!;

/** The model that tier resolution picks when the provider listing names `available` in one family alone. */
async function resolveInFamily(tier: "powerful" | "mid" | "cheap", family: ModelFamily, available: ReadonlySet<string> | undefined, options: TierResolutionOptions): Promise<string> {
  return (await resolveModelForTierAcrossFamilies(tier, available === undefined ? undefined : new Map([[family, available]]), options)).model;
}

describe("tier resolution in one family", () => {
  test("recognizes tier aliases and resolves each tier in a single family", async () => {
    expect(modelTierForReference(undefined)).toBeUndefined();
    expect(modelTierForReference("powerful")).toBe("powerful");
    expect(modelTierForReference("opus")).toBe("powerful");
    expect(modelTierForReference("flash")).toBe("mid");
    expect(await resolveInFamily("powerful", "openai", openaiAvailable, tierOptions)).toBe(tierModelIds.openai.powerful);
    expect(await resolveInFamily("mid", "google", googleAvailable, tierOptions)).toBe(tierModelIds.google.mid);
    expect(await resolveInFamily("cheap", "anthropic", anthropicAvailable, tierOptions)).toBe(tierModelIds.anthropic.cheap);
  });

  test("requires provider availability for abstract tier resolution", async () => {
    await expect(resolveInFamily("powerful", "anthropic", undefined, tierOptions)).rejects.toThrow("provider listing");
    await expect(resolveInFamily("powerful", "anthropic", new Set(), tierOptions)).rejects.toThrow("provider listing");
  });
});

describe("dynamic tier catalog", () => {
  test("ranks older capable models by release date and uses last update when the date is missing", async () => {
    const client = makeModelsClient({
      "older": modelInfo("openai", "older", "fixture", 2, 8, "2024-08-01"),
      "newer": modelInfo("openai", "newer", "fixture", 3, 8, "2025-01-01", {
        releaseDate: undefined,
        lastUpdated: "2026-08-01",
      }),
    });
    const available = new Set(["older", "newer"]);
    const options = { ...tierOptions, modelInfos: client.modelInfos };
    expect(await modelPowerSortRank("openai", "newer", available, options)).toMatchObject({ tier: 1, index: 0 });
    expect(await modelPowerSortRank("openai", "older", available, options)).toMatchObject({ tier: 1, index: 1 });
  });

  test("filters models that lack tool calls or text output", async () => {
    const client = makeModelsClient({
      "gpt-6": modelInfo("openai", "gpt-6", "gpt", 4, 20, "2026-03-01"),
      "gpt-6-no-tools": modelInfo("openai", "gpt-6-no-tools", "gpt", 4, 20, "2026-03-01", { toolCall: false }),
      "gpt-6-audio": modelInfo("openai", "gpt-6-audio", "gpt", 4, 20, "2026-03-01", { modalities: { input: ["text"], output: ["audio"] } }),
    });
    const available = new Set(["gpt-6", "gpt-6-no-tools", "gpt-6-audio"]);
    const options = { ...tierOptions, modelInfos: client.modelInfos };
    expect(await modelPowerSortRank("openai", "gpt-6", available, options)).toBeDefined();
    expect(await modelPowerSortRank("openai", "gpt-6-no-tools", available, options)).toBeUndefined();
    expect(await modelPowerSortRank("openai", "gpt-6-audio", available, options)).toBeUndefined();
  });

  test("selects the newest model across families without leaving a populated requested tier", async () => {
    const client = makeModelsClient({
      "older-mid": modelInfo("anthropic", "older-mid", "fixture", 3, 15, "2026-05-01"),
      "newer-mid": modelInfo("openai", "newer-mid", "fixture", 2, 10, "2026-09-01"),
      "newest-powerful": modelInfo("openai", "newest-powerful", "fixture", 5, 25, "2026-10-01"),
    });
    const available = new Map([
      ["anthropic", new Set(["older-mid"])],
      ["openai", new Set(["newer-mid", "newest-powerful"])],
    ] as const);
    expect(await resolveModelForTierAcrossFamilies("mid", available, { ...tierOptions, modelInfos: client.modelInfos }))
      .toEqual({ family: "openai", model: "newer-mid" });
  });

  test("prefers a subscription-served model inside the requested tier and falls back to paid-only models", async () => {
    const client = makeModelsClient({
      "paid-newest-cheap": modelInfo("anthropic", "paid-newest-cheap", "fixture", 0.1, 0.4, "2026-10-01"),
      "paid-newer-cheap": modelInfo("openai", "paid-newer-cheap", "fixture", 0.2, 0.8, "2026-09-01"),
      "included-cheap": modelInfo("openai", "included-cheap", "fixture", 0.5, 2, "2026-05-01"),
      "included-mid": modelInfo("openai", "included-mid", "fixture", 2, 8, "2026-10-01"),
    });
    const available = new Map([
      ["anthropic", new Set(["paid-newest-cheap"])],
      ["openai", new Set(["paid-newer-cheap", "included-cheap", "included-mid"])],
    ] as const);
    const options = { ...tierOptions, modelInfos: client.modelInfos, includedModels: new Set(["included-cheap", "included-mid"]) };
    expect(await resolveModelForTierAcrossFamilies("cheap", available, options)).toEqual({ family: "openai", model: "included-cheap" });
    expect(await resolveModelForTierAcrossFamilies("cheap", available, { ...options, includedModels: new Set(["included-mid"]) }))
      .toEqual({ family: "anthropic", model: "paid-newest-cheap" });
  });

  test("breaks a release date tie between Responses and Chat Completions by price unless a route is included", async () => {
    const client = makeModelsClient({
      "responses-mid": modelInfo("openai", "responses-mid", "fixture", 2, 8, "2026-09-01"),
      "vendor-mid": modelInfo("chat-completions", "vendor-mid", "fixture", 1.5, 6, "2026-09-01"),
    });
    const options = { ...tierOptions, modelInfos: client.modelInfos };
    const available = new Map([["openai", new Set(["responses-mid"])], ["chat-completions", new Set(["vendor-mid"])]] as const);
    expect(await resolveModelForTierAcrossFamilies("mid", available, options)).toEqual({ family: "chat-completions", model: "vendor-mid" });
    expect(await resolveModelForTierAcrossFamilies("mid", available, { ...options, includedModels: new Set(["responses-mid"]) }))
      .toEqual({ family: "openai", model: "responses-mid" });
  });

  test("uses cheap before powerful only when mid is empty, even across families", async () => {
    const client = makeModelsClient({
      "cheap": modelInfo("openai", "cheap", "fixture", 1, 5, "2026-05-01"),
      "powerful": modelInfo("anthropic", "powerful", "fixture", 4, 20, "2026-10-01"),
    });
    const available = new Map([
      ["anthropic", new Set(["powerful"])],
      ["openai", new Set(["cheap", "unpriced-custom"])],
    ] as const);
    expect(await resolveModelForTierAcrossFamilies("mid", available, { ...tierOptions, modelInfos: client.modelInfos }))
      .toEqual({ family: "openai", model: "cheap" });
  });

  test("a router that states its cost in each response is a tier default only when no priced model is reachable", async () => {
    const client = makeModelsClient({
      "router": modelInfo("openai", "router", "fixture", 0, 0, "2026-12-01", { pricing: { status: "unavailable", reason: "response-stated" } }),
      "priced": modelInfo("openai", "priced", "fixture", 1, 5, "2026-05-01"),
    });
    const resolved = (models: readonly string[]) => resolveModelForTierAcrossFamilies("powerful", new Map([["openai", new Set(models)]] as const), { ...tierOptions, modelInfos: client.modelInfos, includedModels: new Set(["router"]) });
    expect(await resolved(["router", "priced"])).toEqual({ family: "openai", model: "priced" });
    expect(await resolved(["router"])).toEqual({ family: "openai", model: "router" });
  });

  test("orders unranked models across families by known date then stable id", async () => {
    const client = makeModelsClient({
      "older-custom": modelInfo("anthropic", "older-custom", "fixture", 0, 0, "2026-05-01", { pricing: { status: "unavailable", reason: "missing-rate-card" } }),
      "newer-custom": modelInfo("openai", "newer-custom", "fixture", 0, 0, "2026-09-01", { pricing: { status: "unavailable", reason: "missing-rate-card" } }),
    });
    const available = new Map([
      ["anthropic", new Set(["older-custom", "z-custom"])],
      ["openai", new Set(["newer-custom", "a-custom"])],
    ] as const);
    const options = { ...tierOptions, modelInfos: client.modelInfos };
    expect(await resolveModelForTierAcrossFamilies("mid", available, options)).toEqual({ family: "openai", model: "newer-custom" });
    const undescribed = new Map([
      ["anthropic", new Set(["z-custom"])],
      ["openai", new Set(["a-custom"])],
    ] as const);
    expect(await resolveModelForTierAcrossFamilies("mid", undescribed, options)).toEqual({ family: "openai", model: "a-custom" });
  });

  test("ranks a dated snapshot under its canonical id once, with or without an alias", async () => {
    const snapshot = "gpt-5.5-2026-04-23";
    expect(await modelPowerSortRank("openai", snapshot, new Set([snapshot]), tierOptions)).toMatchObject({ tier: 0, index: 0 });
    const available = new Set([snapshot, "gpt-5.5", "gpt-5.5-pro"]);
    expect(await resolveInFamily("powerful", "openai", available, tierOptions)).toBe("gpt-5.5");
    expect(await modelPowerSortRank("openai", "gpt-5.5-pro", available, tierOptions)).toMatchObject({ tier: 0, index: 1 });
  });

  test("places the cheap and powerful input price limits in their respective tiers", async () => {
    const client = makeModelsClient({
      "cheap": modelInfo("google", "cheap", "learnlm", 1, 4, "2026-03-01"),
      "mid-low": modelInfo("google", "mid-low", "learnlm", 1.01, 4, "2026-03-01"),
      "mid-high": modelInfo("google", "mid-high", "learnlm", 3.99, 12, "2026-03-01"),
      "powerful": modelInfo("google", "powerful", "learnlm", 4, 12, "2026-03-01"),
    });
    const available = new Set(client.modelInfos.keys());
    const rank = (model: string) => modelPowerSortRank("google", model, available, { ...tierOptions, modelInfos: client.modelInfos });
    expect(await rank("cheap")).toMatchObject({ tier: 2 });
    expect(await rank("mid-low")).toMatchObject({ tier: 1, index: 0 });
    expect(await rank("mid-high")).toMatchObject({ tier: 1, index: 1 });
    expect(await rank("powerful")).toMatchObject({ tier: 0 });
  });

  test("catalogs every OpenRouter slash id", async () => {
    const client = makeModelsClient({
      "moonshotai/kimi-k3": modelInfo("openai", "moonshotai/kimi-k3", "kimi", 1.2, 5, "2026-05-01"),
      "openai/gpt-6-astra": modelInfo("openai", "openai/gpt-6-astra", "gpt", 2, 10, "2026-05-01"),
    });
    const available = new Set(["moonshotai/kimi-k3", "openai/gpt-6-astra"]);
    const options = { ...tierOptions, modelInfos: client.modelInfos };
    expect(await modelPowerSortRank("openai", "moonshotai/kimi-k3", available, options)).toBeDefined();
    expect(await modelPowerSortRank("openai", "openai/gpt-6-astra", available, options)).toBeDefined();
  });
});

describe("selected route rank", () => {
  test("ranks exact routes for a shared model without borrowing missing metadata", async () => {
    const lowerCost = modelInfo("openai", "provider-a/shared-model", "shared", 1, 4, "2026-08-01");
    const higherCost = modelInfo("openai", "provider-b/shared-model", "shared", 8, 24, "2026-08-01");

    const ranks = await resolveSelectedRouteRanks([
      { key: "provider-a:shared-model", wireModelId: "provider-a/shared-model", providerHint: "provider-a", metadata: lowerCost },
      { key: "provider-b:shared-model", wireModelId: "provider-b/shared-model", providerHint: "provider-b", metadata: higherCost },
      { key: "missing", wireModelId: "gpt-5.5", providerHint: "gateway" },
    ], tierOptions);

    expect(ranks.has("missing")).toBe(false);
    expect(ranks.get("provider-a:shared-model")).toMatchObject({ cost: { input: 1, output: 4 } });
    expect(ranks.get("provider-b:shared-model")).toMatchObject({ cost: { input: 8, output: 24 } });
  });
});
