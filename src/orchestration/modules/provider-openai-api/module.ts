import { Redacted } from "effect";
import { apiKey, type AuthContext } from "../../../infra/providers/auth/auth-context.js";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { canonicalizeIdCatalogRow, extractDataCatalogRows } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { fetchCatalog } from "../../../infra/providers/llm/access/model-listing.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { currentOpenAiStandardPricing, openAiPricingFromMetadata, openAiPricingMetadata, refreshOpenAiStandardPricing } from "../../../infra/providers/llm/models/openai-pricing.js";
import { isRecord } from "../../../infra/guards/record.js";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { providerAdapter, type AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import type { ImageRoute } from "../../agent-runtime/llm/routing/image-route.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";

const catalog = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

function canonicalizeOpenAiRow(row: unknown) {
  const canonical = canonicalizeIdCatalogRow(row);
  if (canonical === undefined) return undefined;
  const pricing = isRecord(row) ? openAiPricingFromMetadata(row.standard_pricing, canonical.modelId) : undefined;
  return {
    ...canonical,
    resolvedMetadata: providerModelInfo({
      provider: "openai",
      id: canonical.modelId,
      ...(pricing === undefined ? {} : { pricing }),
    }),
  };
}

const definition = {
  id: "openai_api",
  displayName: "OpenAI API Key",
  shortName: "OpenAI",
  defaultChatTransport: "openai-responses",
  cacheRetentionPolicies: ["provider", "in_memory", "24h"],
  configHints: ["flywheel auth login --openai"],
  cli: { flag: "openai", name: "OpenAI" },
  billing: "metered",
  spendMode: "direct_api",
  rank: 60,
  catalogId: undefined,
  dynamicCatalog: {
    ...catalog,
    canonicalize: canonicalizeOpenAiRow,
    modelsDevCatalogIds: ["openai"],
    fastSource: "models-dev",
    fetch: async ({ credential, signal }) => {
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      // Provider-call adapter: the key is unwrapped only into the header.
      void refreshOpenAiStandardPricing();
      const discovery = await fetchCatalog("https://api.openai.com/v1/models", { Authorization: `Bearer ${Redacted.value(credential.key)}` }, catalog, signal);
      const pricing = currentOpenAiStandardPricing();
      return {
        discovery: discovery.kind === "rows" && pricing.size > 0
          ? {
              kind: "rows",
              rows: discovery.rows.map((row) => {
                if (!isRecord(row) || typeof row.id !== "string") return row;
                const supplement = openAiPricingMetadata(row.id, pricing);
                return supplement === undefined ? row : { ...row, standard_pricing: supplement };
              }),
            }
          : discovery,
        credential,
      };
    },
  },
  // The broad "sk-" prefix claims a key only after every longer prefix declined it.
  auth: { kind: "api_key", statusRank: 20, keyPrefix: { prefix: "sk-", description: "an OpenAI API key" } },
} as const satisfies AccessProviderDefinition;

function requireApiKey(auth: AuthContext) {
  const key = apiKey(auth, definition.id);
  if (!key) throw new ApiError({ message: "No OpenAI API key in the active auth profile. Run: flywheel auth login --openai", recovery: { kind: "none" } });
  return key;
}

const imageRoute: ImageRoute = {
  model: "gpt-image-2",
  family: "openai",
  limits: { edgeMultiple: 16 },
  connect: async ({ connection }) => {
    const { createOpenAiImageClient } = await import("./image-client.js");
    return createOpenAiImageClient(requireApiKey(connection.auth), imageRoute.model);
  },
};

const createClient: AccessProviderFactory = async (build) => {
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  return providerAdapter(build, (attribution) => describeProvider(build.model, { accessProvider: definition.id, protocol: "openai-responses", providerHint: "openai", resolvedModelMetadata: requireModelMetadata(build.model, attribution.resolvedModelMetadata) }), async () => {
    const key = requireApiKey(build.connection.auth);
    const { createOpenAIAdapter } = await import("../../agent-runtime/llm/adapters/openai/openai.js");
    return createOpenAIAdapter({ kind: "apiKey", apiKey: key }, build.wireModelId, info, {
      availability: build.availability, candidate: build.candidate,
    });
  }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)));
};

export const openaiApiModule = {
  id: "provider-openai-api",
  dependencies: [],
  contributions: [
    { domain: "providers", id: "openai_api", value: { definition, createClient, imageRoute } },
    { domain: "settings", id: "provider-openai-api", value: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: definition.displayName, description: "Use OpenAI models with an API key." } },
  ],
} as const satisfies FirstPartyModule;
