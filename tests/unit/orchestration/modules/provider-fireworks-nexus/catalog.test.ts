import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Redacted } from "effect";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import { AuthProfileStore } from "../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { isListableRoute } from "../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { createModelsClient, type ModelCost, type ModelPricing } from "../../../../../src/infra/providers/llm/models/models.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection } from "../../../../helpers/provider-authority.js";
import { AUTH_NONE } from "../../config/_model-listing-fixtures.js";

const LIST_URL = "https://api.fireworks.ai/v1/serverless/models";
const CHAT_URL = "https://api.fireworks.ai/inference/v1/chat/completions";
const LINEAGE = "8b23cbaf-e586-426e-b2ae-416b04593514";
const classifySlot = credentialSlotClassifier(testCapabilityModules());
const temporaryDirectory = temporaryDirectories();

const pricing = (input: string, output: string, cached?: string) => [
  { sku: "LLM input tokens (uncached)", amount: input, unit: "1M tokens" },
  { sku: "LLM output tokens", amount: output, unit: "1M tokens" },
  ...(cached === undefined ? [] : [{ sku: "LLM input tokens (cached)", amount: cached, unit: "1M tokens" }]),
];
const model = (name: string) => `accounts/fireworks/models/${name}`;
const router = (name: string) => `accounts/fireworks/routers/${name}`;
const lane = (id: string, serverless_mode: string, row: { readonly [field: string]: unknown }) => ({ id, serverless_mode, input_modalities: ["text"], output_modalities: ["text"], ...row });
const LISTING = [
  lane(model("glm-5p3"), "standard", { display_name: "GLM 5.3", context_length: 1_000_000, pricing: pricing("1.4", "4.4", "0.14") }),
  lane(model("glm-5p3"), "fast", { usage_identifier: router("glm-5p3-fast"), display_name: "GLM 5.3 Fast", pricing: pricing("2.1", "6.6", "0.21") }),
  lane(model("glm-5p3"), "standard", { usage_identifier: router("glm-5p3-us"), display_name: "GLM 5.3 (US)", pricing: pricing("2", "6") }),
  lane(model("glm-5p3"), "spot", { usage_identifier: router("glm-5p3-spot"), service_tier: "spot", display_name: "GLM 5.3 Spot", pricing: pricing("0.7", "2.2") }),
  lane(model("kimi-k3p1-pro"), "standard", { display_name: "Kimi K3.1 Pro", input_modalities: ["text", "image"], pricing: pricing("2", "8") }),
  lane(model("kimi-k3p1-pro"), "fast", { usage_identifier: router("kimi-k3p1-pro-fast"), display_name: "Kimi K3.1 Pro Fast", pricing: pricing("3", "12") }),
  lane(model("kimi-k3p1-pro"), "ultrafast", { usage_identifier: router("kimi-k3p1-pro-ultrafast"), display_name: "Kimi K3.1 Pro Ultra-fast", pricing: pricing("5", "20") }),
  lane(model("gpt-oss-120b"), "standard", { display_name: "GPT OSS 120B", context_length: 131_072, pricing: pricing("0.15", "0.6") }),
  lane(model("qwen3-embedding-8b"), "standard", { display_name: "Qwen3 Embedding 8B", output_modalities: ["embedding"], pricing: pricing("0.1", "0") }),
  lane(router("glm-latest"), "standard", { display_name: "GLM Latest", pricing: pricing("1.4", "4.4") }),
  { id: "firerouter/auto", kind: "router", usage_identifier: "auto", display_name: "FireRouter Auto", pricing_mode: "selected_model" },
];
const metadataRow = (id: string, efforts: readonly string[]) => ({
  id, name: `models.dev ${id}`, tool_call: true, reasoning: true, reasoning_options: [{ type: "effort", values: efforts }],
  modalities: { input: ["text"], output: ["text"] }, cost: { input: 9, output: 99 }, limit: { context: 262_144, output: 131_072 },
});

/** The service's answer to a body without messages for a model that the account can use. */
const missingMessages = () => Response.json({ error: { code: "INVALID_ARGUMENT", message: "messages is required" } }, { status: 400 });
const notFound = (param: string) => Response.json({ error: { code: "NOT_FOUND", param, message: "Model not found, inaccessible, and/or not deployed" } }, { status: 404 });

/** One signed-in Nexus account. Each listing starts with only the saved files, as a new process does, and runs as the
 *  background refresh does. */
async function nexusAccount() {
  const root = temporaryDirectory("flywheel-nexus-listing-");
  const access = await new AuthProfileStore(root).create("default");
  const authDir = access.authDirectory;
  access.close();
  const credential = { type: "api_key", key: "fw_test" } as const;
  writeFileSync(join(authDir, "auth.json"), JSON.stringify({ fireworks_nexus: [{ id: "plan", identity: "plan", lineageId: LINEAGE, credential }] }), { mode: 0o600 });
  const document = modelsDevDocument();
  const rows = [metadataRow(model("glm-5p3"), ["low", "high", "max"]), metadataRow(router("glm-5p3-fast"), ["low"]), metadataRow(model("kimi-k3p1-pro"), ["none", "low", "high"]), metadataRow(model("catalog-only"), ["low"])];
  document["fireworks-ai"] = { id: "fireworks-ai", name: "Fireworks AI", npm: "@ai-sdk/openai-compatible", models: Object.fromEntries(rows.map((row) => [row.id, row])) };
  return async function list(answer: () => Response, check: (wireModelId: string) => Response = missingMessages) {
    const original = globalThis.fetch;
    const authorizations = new Set<string | null>();
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url !== CHAT_URL && url !== LIST_URL) return Response.json(combinedModelsDevProviders(document));
      authorizations.add(new Headers(init?.headers).get("authorization"));
      if (url === LIST_URL) return answer();
      const body = JSON.parse(String(init?.body));
      // A body that holds only the model can never be served, so a check never bills.
      expect(body).toEqual({ model: expect.any(String) });
      return check(body.model);
    }, { preconnect: original.preconnect });
    try {
      const modelsClient = createModelsClient(join(root, "models.json"));
      await modelsClient.refresh(new AbortController().signal);
      const client = createModelListingClient({
        classifySlot, authDir, providers: testProviderSelection(), modelsClient,
        captureSubscriptions: () => new Map([["fireworks_nexus", [{ instanceId: "plan", lineageId: LINEAGE, credential: { type: "api_key", key: Redacted.make(credential.key) } }]]]),
      });
      const catalogs = await client.getModelCatalogs(AUTH_NONE, { mode: "refresh" });
      expect([...authorizations]).toEqual(["Bearer fw_test"]);
      return catalogs.candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "fireworks_nexus", instanceId: "plan" }));
    } finally {
      globalThis.fetch = original;
    }
  };
}

const listed = () => Response.json({ object: "list", data: LISTING });

test("Fireworks Nexus lists each served model once, with its own facts first, its faster lane as Fast, and Auto without a price", async () => {
  const list = await nexusAccount();
  const candidate = await list(listed, (wireModelId) => wireModelId === model("gpt-oss-120b") ? notFound("model") : missingMessages());

  expect(candidate?.outcome).toMatchObject({ kind: "catalog", provenance: "first-party" });
  const routes = [...candidate?.models ?? []].map(([modelId, offerings]) => {
    expect(offerings).toHaveLength(1);
    const offering = offerings[0]!;
    expect(isListableRoute(offering)).toBe(true);
    const { wireModelId, transport, resolvedMetadata: info } = offering;
    return [modelId, {
      wireModelId, transport, name: info?.name, contextLimit: info?.contextLimit, outputLimit: info?.outputLimit,
      efforts: info?.reasoningEfforts, input: info?.modalities.input, pricing: info?.pricing, fast: info?.fast,
    }] as const;
  });
  const price = (wire: string, rateCard: ModelCost): ModelPricing => ({ status: "available", rateCard, provenance: { source: "provider-api", provider: "fireworks-ai", model: wire } });
  expect(Object.fromEntries(routes)).toEqual({
    "glm-5.3": {
      wireModelId: model("glm-5p3"), transport: "chat-completions", name: "GLM 5.3", contextLimit: 1_000_000, outputLimit: 131_072, efforts: ["low", "high", "max"], input: ["text"],
      pricing: price(model("glm-5p3"), { input: 1.4, output: 4.4, cacheRead: 0.14 }),
      fast: { pricing: price(router("glm-5p3-fast"), { input: 2.1, output: 6.6, cacheRead: 0.21 }), description: "Fast on Nexus. 1.5x token price" },
    },
    // The list states no context size for this model, so models.dev fills it.
    "kimi-k3.1-pro": {
      wireModelId: model("kimi-k3p1-pro"), transport: "chat-completions", name: "Kimi K3.1 Pro", contextLimit: 262_144, outputLimit: 131_072, efforts: ["none", "low", "high"], input: ["text", "image"],
      pricing: price(model("kimi-k3p1-pro"), { input: 2, output: 8 }),
      fast: { pricing: price(router("kimi-k3p1-pro-ultrafast"), { input: 5, output: 20 }), description: "Ultra-fast on Nexus. 2.5x token price" },
    },
    "nexus-auto": {
      wireModelId: "auto", transport: "chat-completions", name: "Nexus Auto", contextLimit: 1_048_573, outputLimit: undefined, efforts: ["none", "low", "medium", "high", "xhigh", "max"], input: ["text", "image"],
      pricing: { status: "unavailable", reason: "response-stated" }, fast: undefined,
    },
  });
});

test("a check without the exact refusal keeps a Fireworks Nexus model listed", async () => {
  const list = await nexusAccount();
  const candidate = await list(listed, (wireModelId) => {
    if (wireModelId === model("gpt-oss-120b")) return notFound("messages");
    if (wireModelId === model("glm-5p3")) throw new TypeError("connection reset");
    return new Response("busy", { status: 503 });
  });

  expect([...candidate?.models?.keys() ?? []].toSorted()).toEqual(["glm-5.3", "gpt-oss-120b", "kimi-k3.1-pro", "nexus-auto"]);
});

test("a failed Fireworks Nexus list keeps the saved list, and models.dev never stands in for it", async () => {
  const unavailable = () => new Response("unavailable", { status: 503 });
  const unsaved = await (await nexusAccount())(unavailable);
  expect(unsaved?.outcome).toMatchObject({ kind: "unavailable", reason: "discovery-failed" });
  expect([...unsaved?.models?.keys() ?? []]).toEqual([]);

  const list = await nexusAccount();
  const fresh = await list(listed);
  const saved = await list(unavailable);
  expect(saved?.models?.get("nexus-auto")?.[0]?.resolvedMetadata?.pricing).toEqual({ status: "unavailable", reason: "response-stated" });
  expect([...saved?.models?.keys() ?? []]).toEqual([...fresh?.models?.keys() ?? []]);
});
