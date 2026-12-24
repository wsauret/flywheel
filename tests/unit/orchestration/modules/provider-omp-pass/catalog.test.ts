import { expect, test } from "bun:test";
import { join } from "node:path";
import { Redacted } from "effect";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { createModelsClient, type ModelCost, type ModelPricing } from "../../../../../src/infra/providers/llm/models/models.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection } from "../../../../helpers/provider-authority.js";
import { AUTH_DIR, AUTH_NONE } from "../../config/_model-listing-fixtures.js";

const LIST_URL = "https://cloud.stencil.so/v1/models";
const CHAT_URL = "https://cloud.stencil.so/v1/chat/completions";
const classifySlot = credentialSlotClassifier(testCapabilityModules());
const temporaryDirectory = temporaryDirectories();

const listed = (id: string, row: { readonly [field: string]: unknown }) => ({ id, object: "model", owned_by: id.split("/")[0], capabilities: ["streaming", "tools", "reasoning", "vision"], available: true, ...row });
const LISTING = [
  listed("deepseek/deepseek-v4.1-flash", { name: "DeepSeek V4.1 Flash", poolTier: "included", contextWindow: 1_048_576, listPrice: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } }),
  listed("anthropic/claude-opus-5-6", { name: "Claude Opus 5.6", poolTier: "featured", contextWindow: 1_000_000, listPrice: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }),
  listed("openai/gpt-6.3-astra", { name: "GPT-6.3 Astra", poolTier: "featured", contextWindow: 1_050_000, capabilities: ["streaming", "tools", "reasoning", "vision", "audio"], listPrice: { input: 6, output: 36 } }),
  listed("meta/muse-glimmer-1.5", { name: "Muse Glimmer 1.5", poolTier: "free", contextWindow: 1_048_576 }),
  listed("xai/grok-4.7", { name: "Grok 4.7", contextWindow: 500_000, available: false }),
  listed("google/gemini-4-image", { name: "Gemini 4 Image", contextWindow: 65_536, capabilities: ["vision"] }),
];

/** One models.dev row whose price and context differ from the listing, so each fact shows its source. */
const routerModel = (id: string, output: number, efforts: readonly string[]) => ({
  id, name: `Router ${id}`, tool_call: true, reasoning: true, reasoning_options: [{ type: "effort", values: efforts }],
  modalities: { input: ["text"], output: ["text"] }, cost: { input: 9, output: 99 }, limit: { context: 200_000, output },
});

/** The service's answer to a body without messages for a model that the account can use. */
const missingMessages = () => Response.json({ error: { type: "invalid_request", message: "Field required" } }, { status: 400 });

/** The OMP Pass account's catalog when the service answers the model list with `answer` and an access check of one
 *  wire model with `check`. */
async function accountCatalog(answer: () => Response, check: (wireModelId: string) => Response = missingMessages) {
  const document = modelsDevDocument();
  const models = [
    // OpenRouter serves the original model under the undated id that OMP Pass gives to its December snapshot.
    routerModel("deepseek/deepseek-v4.1-flash", 384_000, ["low", "high"]),
    routerModel("deepseek/deepseek-v4.1-flash-1214", 262_144, ["none", "low", "high", "max"]),
    routerModel("anthropic/claude-opus-5.6", 128_000, ["low", "medium", "high", "xhigh", "max"]),
    routerModel("openai/gpt-6.3-astra", 100_000, ["none", "low", "medium", "high"]),
    routerModel("meta/muse-glimmer-1.5", 64_000, ["low", "high"]),
    routerModel("qwen/router-only", 32_000, ["low"]),
  ];
  document.openrouter = { id: "openrouter", name: "OpenRouter", npm: "@openrouter/ai-sdk-provider", models: Object.fromEntries(models.map((model) => [model.id, model])) };
  const original = globalThis.fetch;
  const authorizations: (string | null)[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === CHAT_URL) {
      const body = JSON.parse(String(init?.body));
      // A body that holds only the model can never be served, so a check never bills.
      expect(body).toEqual({ model: expect.any(String) });
      return check(body.model);
    }
    if (String(input) !== LIST_URL) return Response.json(combinedModelsDevProviders(document));
    authorizations.push(new Headers(init?.headers).get("authorization"));
    return answer();
  }, { preconnect: original.preconnect });
  try {
    const modelsClient = createModelsClient(join(temporaryDirectory("flywheel-omp-pass-listing-"), "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({
      classifySlot, authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient,
      captureSubscriptions: () => new Map([["omp_pass", [{ instanceId: "pass", credential: { type: "api_key", key: Redacted.make("sk-omp-test") } }]]]),
    });
    const catalogs = await client.getModelCatalogs(AUTH_NONE, { mode: "fresh" });
    expect(authorizations).toEqual(["Bearer sk-omp-test"]);
    return catalogs.candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "omp_pass", instanceId: "pass" }));
  } finally {
    globalThis.fetch = original;
  }
}

test("OMP Pass lists its usable models under their shared identity, with its own facts first and OpenRouter metadata for the rest", async () => {
  const candidate = await accountCatalog(() => Response.json({ object: "list", data: LISTING }));

  expect(candidate?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party" });
  const routes = [...candidate?.models ?? []].map(([modelId, offerings]) => {
    expect(offerings).toHaveLength(1);
    const { wireModelId, transport, resolvedMetadata: info } = offerings[0]!;
    return [modelId, {
      wireModelId, transport, family: info?.family, name: info?.name, contextLimit: info?.contextLimit, outputLimit: info?.outputLimit,
      efforts: info?.reasoningEfforts, input: info?.modalities.input, attachment: info?.attachment, pricing: info?.pricing,
    }] as const;
  });
  const price = (model: string, rateCard: ModelCost): ModelPricing => ({ status: "available", rateCard, provenance: { source: "provider-api", provider: "omp-pass", model } });
  expect(Object.fromEntries(routes)).toEqual({
    "deepseek-v4.1-flash-1214": {
      wireModelId: "deepseek/deepseek-v4.1-flash", transport: "chat-completions", family: "chat-completions", name: "DeepSeek V4.1 Flash", contextLimit: 1_048_576, outputLimit: 262_144,
      efforts: ["none", "low", "high", "max"], input: ["text", "image"], attachment: true, pricing: price("deepseek/deepseek-v4.1-flash", { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 }),
    },
    "claude-opus-5.6": {
      wireModelId: "anthropic/claude-opus-5-6", transport: "anthropic-messages", family: "anthropic", name: "Claude Opus 5.6", contextLimit: 1_000_000, outputLimit: 128_000,
      efforts: ["low", "medium", "high", "xhigh", "max"], input: ["text", "image"], attachment: true, pricing: price("anthropic/claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
    },
    "gpt-6.3-astra": {
      wireModelId: "openai/gpt-6.3-astra", transport: "openai-responses", family: "openai", name: "GPT-6.3 Astra", contextLimit: 1_050_000, outputLimit: 100_000,
      efforts: ["none", "low", "medium", "high"], input: ["text", "image", "audio"], attachment: true, pricing: price("openai/gpt-6.3-astra", { input: 6, output: 36 }),
    },
    // The list states no price for a free-tier model, so the OpenRouter row prices it.
    "muse-glimmer-1.5": {
      wireModelId: "meta/muse-glimmer-1.5", transport: "chat-completions", family: "chat-completions", name: "Muse Glimmer 1.5", contextLimit: 1_048_576, outputLimit: 64_000,
      efforts: ["low", "high"], input: ["text", "image"], attachment: true, pricing: expect.objectContaining({ status: "available", rateCard: expect.objectContaining({ input: 9, output: 99 }) }),
    },
  });
});

test("OMP Pass shows no model when its list fails, although models.dev describes OpenRouter models", async () => {
  const candidate = await accountCatalog(() => new Response("unavailable", { status: 503 }));

  expect(candidate?.outcome).toMatchObject({ kind: "unavailable", reason: "discovery-failed" });
  expect([...candidate?.models?.keys() ?? []]).toEqual([]);
});

test("OMP Pass lists no model that it refuses to this account, and keeps a model whose check gives no clear answer", async () => {
  const candidate = await accountCatalog(() => Response.json({ object: "list", data: LISTING }), (wireModelId) => {
    if (wireModelId === "openai/gpt-6.3-astra") return Response.json({ error: { type: "grant_client_restricted", message: "Sign in with another client to use this model" } }, { status: 403 });
    if (wireModelId === "anthropic/claude-opus-5-6") return Response.json({ error: { type: "forbidden", message: "Try again" } }, { status: 403 });
    if (wireModelId === "meta/muse-glimmer-1.5") throw new TypeError("connection reset");
    return missingMessages();
  });

  expect([...candidate?.models?.keys() ?? []].toSorted()).toEqual(["claude-opus-5.6", "deepseek-v4.1-flash-1214", "muse-glimmer-1.5"]);
});
