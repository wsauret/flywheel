import { Redacted } from "effect";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { canonicalizeProviderIdCatalogRow, extractDataCatalogRows, type CatalogSourceRow } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { listedReasoningEfforts } from "../../../infra/providers/llm/models/models.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { isRecord } from "../../../infra/guards/record.js";
import { fetchCatalog } from "../../../infra/providers/llm/access/model-listing.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { apiKey } from "../../../infra/providers/auth/auth-context.js";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { providerAdapter, type AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { createDeepSeekUsageReader } from "./usage-reader.js";

const BASE_URL = "https://api.deepseek.com";
const catalog = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

function canonicalizeDeepSeekRow(row: unknown): CatalogSourceRow | undefined {
  const canonical = canonicalizeProviderIdCatalogRow("deepseek", row);
  if (canonical === undefined || !isRecord(row)) return canonical;
  const efforts = isRecord(row.effort) ? listedReasoningEfforts(row.effort.supported_levels) : undefined;
  return {
    ...canonical,
    resolvedMetadata: providerModelInfo({
      provider: "deepseek",
      id: canonical.modelId,
      ...(efforts?.length ? { reasoning: true, reasoningEfforts: efforts } : {}),
    }),
  };
}

const definition = {
  id: "deepseek",
  displayName: "DeepSeek API Key",
  shortName: "DeepSeek",
  billingUrl: "https://platform.deepseek.com",
  defaultChatTransport: "chat-completions",
  configHints: ["flywheel auth login --deepseek"],
  cli: { flag: "deepseek", name: "DeepSeek" },
  billing: "metered",
  spendMode: "direct_api",
  // A first-party endpoint ahead of the aggregator that also serves its models.
  rank: 78,
  catalogId: undefined,
  apiHosts: [new URL(BASE_URL).host],
  dynamicCatalog: {
    ...catalog,
    canonicalize: canonicalizeDeepSeekRow,
    modelsDevCatalogIds: ["deepseek"],
    // deepseek-flash moves to each new Flash snapshot.
    modelIdentity: "models-dev-snapshot",
    fetch: async ({ credential, signal }) => {
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      // Provider-call adapter: the key is unwrapped only into the header.
      return { discovery: await fetchCatalog(`${BASE_URL}/models`, { Authorization: `Bearer ${Redacted.value(credential.key)}` }, catalog, signal), credential };
    },
  },
  // DeepSeek keys share OpenAI's broad "sk-" prefix, so no prefix can claim one.
  auth: { kind: "api_key", statusRank: 45 },
} as const satisfies AccessProviderDefinition;

const createClient: AccessProviderFactory = async (build) => {
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  return providerAdapter(build, (attribution) => describeProvider(build.model, { accessProvider: definition.id, protocol: "chat-completions", providerHint: "deepseek", resolvedModelMetadata: requireModelMetadata(build.model, attribution.resolvedModelMetadata) }), async () => {
    const key = apiKey(build.connection.auth, definition.id);
    if (!key) throw new ApiError({ message: "No DeepSeek API key in the active auth profile. Run: flywheel auth login --deepseek", recovery: { kind: "none" } });
    const [{ default: OpenAI }, { createChatCompletionsAdapter }] = await Promise.all([import("openai"), import("../../agent-runtime/llm/adapters/chat-completions/chat-completions.js")]);
    const client = new OpenAI({ apiKey: Redacted.value(key), baseURL: BASE_URL, defaultHeaders: await providerRequestHeaders(), maxRetries: 0 });
    return createChatCompletionsAdapter(client, build.wireModelId, info, {
      accessProvider: definition.id, candidate: build.candidate,
    });
  }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)));
};

export const deepseekModule = {
  id: "provider-deepseek",
  dependencies: [],
  contributions: [
    { domain: "providers", id: "deepseek", value: { definition, createClient, usageReader: createDeepSeekUsageReader() } },
    { domain: "settings", id: "provider-deepseek", value: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: definition.displayName, description: "Use DeepSeek models with an API key." } },
  ],
} as const satisfies FirstPartyModule;
