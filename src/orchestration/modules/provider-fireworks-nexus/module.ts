import { Redacted } from "effect";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { extractDataCatalogRows, type CatalogDiscovery } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { fetchCatalog } from "../../../infra/providers/llm/access/model-listing.js";
import { withoutRefusedModels } from "../../../infra/providers/llm/access/unbilled-access-check.js";
import { asRecord } from "../../../infra/guards/record.js";
import { statesMissingModel } from "../../agent-runtime/llm/errors.js";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { credentialForCandidate, providerAdapter, type AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { captureNexusAllowance } from "./allowance-admission.js";
import { canonicalizeNexusWireId, nexusCatalogRows } from "./model-support.js";
import { requireNexusPlan } from "./plan.js";
import { createNexusUsageReader } from "./usage-reader.js";
import { FIREWORKS_HOSTED_ONLY, FIREWORKS_METADATA_PROVIDER, FIREWORKS_ORIGIN, FIREWORKS_V1_BASE, NEXUS_AUTO_WIRE_ID, NEXUS_BILLING_URL } from "./wire.js";

const catalog = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

/** The account's models. The list also names models that Nexus answers with a 404. */
async function discoverModels(key: Redacted.Redacted<string>, signal: AbortSignal): Promise<CatalogDiscovery> {
  const discovery = await fetchCatalog(`${FIREWORKS_ORIGIN}/v1/serverless/models`, { Authorization: `Bearer ${Redacted.value(key)}` }, catalog, signal);
  if (discovery.kind !== "rows") return discovery;
  const check = { provider: "fireworks_nexus", baseUrl: FIREWORKS_V1_BASE, refusal: { status: 404, stated: statesMissingModel } };
  return { kind: "decoded-rows", rows: await withoutRefusedModels(check, key, nexusCatalogRows(discovery.rows), (row) => row.wireModelId, signal) };
}

/** The cost in USD that a response states for the whole request. Some models state none. */
function statedCostUsd(usage: unknown): number | undefined {
  const cost = asRecord(usage)?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

const definition = {
  id: "fireworks_nexus",
  displayName: "Fireworks Nexus Subscription",
  shortName: "Fireworks Nexus",
  billingUrl: NEXUS_BILLING_URL,
  defaultChatTransport: "chat-completions",
  configHints: ["flywheel auth login --fireworks-nexus"],
  cli: { flag: "fireworks-nexus", name: "Fireworks Nexus" },
  billing: "subscription",
  paidModes: ["automatic"],
  rank: 35,
  catalogId: FIREWORKS_METADATA_PROVIDER,
  apiHosts: [new URL(FIREWORKS_ORIGIN).host],
  dynamicCatalog: {
    ...catalog,
    canonicalize: () => undefined,
    canonicalizeWireId: canonicalizeNexusWireId,
    fastSource: "listing",
    modelsDevCatalogIds: [FIREWORKS_METADATA_PROVIDER],
    membership: "first-party",
    fetch: async ({ credential, signal }) => {
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      return { discovery: await discoverModels(credential.key, signal), credential };
    },
  },
  auth: { kind: "api_key", statusRank: 36, keyPrefix: { prefix: "fw_", description: "a Fireworks API key" }, checkKey: requireNexusPlan },
} as const satisfies AccessProviderDefinition;

const createClient: AccessProviderFactory = async (build) => {
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  return providerAdapter(build, (attribution) => describeProvider(build.model, { accessProvider: definition.id, protocol: "chat-completions", providerHint: definition.catalogId, resolvedModelMetadata: requireModelMetadata(build.model, attribution.resolvedModelMetadata) }), async () => {
    const credential = credentialForCandidate(build.connection, build.candidate);
    if (credential?.type !== "api_key") throw new ApiError({ message: "No Fireworks Nexus API key in the active auth profile. Run: flywheel auth login --fireworks-nexus", recovery: { kind: "none" } });
    const [{ default: OpenAI }, { createChatCompletionsAdapter }] = await Promise.all([import("openai"), import("../../agent-runtime/llm/adapters/chat-completions/chat-completions.js")]);
    const client = new OpenAI({ apiKey: Redacted.value(credential.key), baseURL: FIREWORKS_V1_BASE, defaultHeaders: await providerRequestHeaders(), maxRetries: 0 });
    const fast = info.fast?.pricing;
    const routing = build.wireModelId === NEXUS_AUTO_WIRE_ID ? FIREWORKS_HOSTED_ONLY : {};
    return createChatCompletionsAdapter(client, build.model, info, {
      accessProvider: definition.id, candidate: build.candidate, wireModelId: build.wireModelId,
      ...(fast?.status === "available" ? { fastWireModelId: fast.provenance.model } : {}),
      extraHeaders: (options) => ({ ...routing, ...(options.providerSessionKey === undefined ? {} : { "x-session-affinity": options.providerSessionKey }) }),
      reportedChargeUsd: statedCostUsd,
    });
  }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)));
};

export const fireworksNexusModule = {
  id: "provider-fireworks-nexus",
  dependencies: [],
  contributions: [
    { domain: "providers", id: "fireworks_nexus", value: { definition, createClient, usageReader: createNexusUsageReader(), allowance: captureNexusAllowance } },
    { domain: "settings", id: "provider-fireworks-nexus", value: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: definition.displayName, description: "Use open models with a Fireworks Nexus plan." } },
  ],
} as const satisfies FirstPartyModule;
