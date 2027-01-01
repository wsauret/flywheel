import { Redacted } from "effect";
import { apiKey } from "../../../infra/providers/auth/auth-context.js";
import type { AccessProviderCandidateAttribution, AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { asRecord } from "../../../infra/guards/record.js";
import { extractDataCatalogRows, type CatalogDiscovery } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { fetchCatalog } from "../../../infra/providers/llm/access/model-listing.js";
import { openRouterRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { providerAdapter, type AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import { createModelReminders } from "../../agent-runtime/llm/history/runtime-reminders.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import type { ProviderAffordabilityFactory } from "../../agent-runtime/llm/routing/provider-affordability.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { createOpenRouterAffordability } from "./affordability.js";
import { OPENROUTER_API_BASE, OPENROUTER_API_HOST } from "./api.js";
import { canonicalizeOpenRouterCatalogRow, canonicalizeOpenRouterWireId, openRouterModelOutputCap } from "./model-support.js";
import { openRouterReportedChargeUsd } from "./usage-charge.js";

const catalog = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

const FLASH = "deepseek/deepseek-v4.1-flash-1214"; // provider-model-literal-allow: identity -- only this exact snapshot has a verified priority route
const FLASH_DETAILS = "/api/v1/models/deepseek/deepseek-v4.1-flash-20261214/endpoints"; // provider-model-literal-allow: identity -- OpenRouter links to the dated snapshot

/** Endpoint evidence augments only the matching wire. A failed details lookup leaves the model listing usable. */
async function withPriority(discovery: CatalogDiscovery, signal: AbortSignal): Promise<CatalogDiscovery> {
  if (discovery.kind !== "rows") return discovery;
  const flash = asRecord(discovery.rows.find((row) => asRecord(row)?.id === FLASH));
  if (asRecord(flash?.links)?.details !== FLASH_DETAILS) return discovery;
  const details = await fetchCatalog(`https://${OPENROUTER_API_HOST}${FLASH_DETAILS}`, undefined, {
    limits: catalog.limits,
    extractRows(body) {
      const data = asRecord(asRecord(body)?.data);
      return data?.id === FLASH && Array.isArray(data.endpoints) ? data.endpoints : [];
    },
  }, signal);
  if (details.kind !== "rows" || !details.rows.some((raw) => {
    const endpoint = asRecord(raw);
    return endpoint?.model_id === FLASH && endpoint.service_tier === "priority";
  })) return discovery;
  return {
    kind: "decoded-rows",
    rows: discovery.rows.flatMap((raw) => {
      const row = canonicalizeOpenRouterCatalogRow(raw);
      if (!row) return [];
      if (raw !== flash || !row.resolvedMetadata) return [row];
      const fast = { description: "Prefers priority endpoints. Prices vary by provider", pricing: { status: "unavailable", reason: "missing-rate-card" } } as const;
      return [{ ...row, resolvedMetadata: { ...row.resolvedMetadata, fast } }];
    }),
  };
}

const definition = {
  id: "openrouter",
  displayName: "OpenRouter API Key",
  shortName: "OpenRouter",
 
  defaultChatTransport: "chat-completions",
  configHints: ["flywheel auth login --openrouter"],
  cli: { flag: "openrouter", name: "OpenRouter" },
  billing: "metered",
  spendMode: "aggregator",
  rank: 80,
  catalogId: undefined,
  apiHosts: [OPENROUTER_API_HOST],
  dynamicCatalog: {
    ...catalog,
    fastSource: "listing",
    canonicalize: canonicalizeOpenRouterCatalogRow,
    canonicalizeWireId: canonicalizeOpenRouterWireId,
    modelsDevCatalogIds: ["openrouter"],
    fetch: async ({ credential, signal }) => {
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      // Provider-call adapter: the key is unwrapped only into the header.
      const headers = { ...await openRouterRequestHeaders(), Authorization: `Bearer ${Redacted.value(credential.key)}` };
      // The model list is public and answers any key, so only the key endpoint tells whether OpenRouter accepts this one.
      const [key, discovery] = await Promise.all([
        fetchCatalog(`${OPENROUTER_API_BASE}/key`, headers, { limits: catalog.limits, extractRows: () => [] }, signal),
        fetchCatalog(`${OPENROUTER_API_BASE}/models`, headers, catalog, signal),
      ]);
      if (key.kind === "auth-invalid" && key.status === 401) return { discovery: key, credential };
      return { discovery: await withPriority(discovery, signal), credential };
    },
  },
  auth: { kind: "api_key", statusRank: 40, keyPrefix: { prefix: "sk-or-", description: "an OpenRouter API key" } },
} as const satisfies AccessProviderDefinition;

const createClient: AccessProviderFactory = async (build) => {
  const outputCapOf = (attribution: AccessProviderCandidateAttribution) => attribution.catalogProvenance === "live"
    ? openRouterModelOutputCap(attribution.catalogMetadata)
    : undefined;
  const outputCap = outputCapOf(build.attribution);
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  // The adapter names the canonical model in its history target and sends the wire ID only on the wire, so the model
  // reminder names the canonical model too, and a request to this route reads it.
  return providerAdapter(build, async (attribution) => {
    const requested = requireModelMetadata(build.model, attribution.resolvedModelMetadata);
    const requestedCap = outputCapOf(attribution);
    const described = await describeProvider(build.model, { accessProvider: definition.id, protocol: "chat-completions", providerHint: "openrouter", resolvedModelMetadata: requested, ...(requestedCap === undefined ? {} : { providerOutputCap: requestedCap }) });
    return { ...described, messagesToAppend: createModelReminders(build.model, described.totalContextLimit ?? described.contextLimit, requested) };
  }, async () => {
    const key = apiKey(build.connection.auth, definition.id);
    if (!key) throw new ApiError({ message: "No OpenRouter API key in the active auth profile. Run: flywheel auth login --openrouter", recovery: { kind: "none" } });
    const [{ default: OpenAI }, { createChatCompletionsAdapter }] = await Promise.all([import("openai"), import("../../agent-runtime/llm/adapters/chat-completions/chat-completions.js")]);
    const client = new OpenAI({ apiKey: Redacted.value(key), baseURL: OPENROUTER_API_BASE, defaultHeaders: await openRouterRequestHeaders(), maxRetries: 0 });
    return createChatCompletionsAdapter(client, build.model, info, {
      accessProvider: definition.id, candidate: build.candidate, wireModelId: build.wireModelId,
      reportedChargeUsd: openRouterReportedChargeUsd,
      ...(outputCap === undefined ? {} : { providerOutputCap: outputCap }),
    });
  }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata), outputCapOf(attribution)));
};

const createAffordability: ProviderAffordabilityFactory = (connection) => {
  const key = apiKey(connection.auth, definition.id);
  const credentialLineage = connection.auth.credentialLineages[definition.id];
  if (key === undefined || credentialLineage === undefined) return undefined;
  return createOpenRouterAffordability({ profileId: connection.profileId, credentialLineage, apiKey: key });
};

export const openrouterModule = {
  id: "provider-openrouter",
  dependencies: [],
  contributions: [
    { domain: "providers", id: "openrouter", value: { definition, createClient, affordability: createAffordability } },
    { domain: "settings", id: "provider-openrouter", value: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: definition.displayName, description: "Use models with an OpenRouter API key." } },
  ],
} as const satisfies FirstPartyModule;
