import { createHash } from "node:crypto";
import { Redacted } from "effect";
import { apiKey } from "../../../infra/providers/auth/auth-context.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { customProviderModelUnavailableReason, customProviders, type CustomProviderDefinition } from "../../../infra/providers/llm/custom-provider-registry.js";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { fetchCatalog, type RequestHeaders } from "../../../infra/providers/llm/access/model-listing.js";
import { canonicalizeIdCatalogRow, extractDataCatalogRows, normalizeResolvedCatalogRows, type CatalogDiscovery, type CatalogSourceRow } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { ApiError } from "./routing/runtime-errors.js";
import { providerAdapter, type AccessProviderFactory } from "./routing/client-factory.js";
import { describeProvider, requireModelMetadata } from "./provider-description.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";

/**
 * Materializes one capability module per [custom_providers] and
 * [local_providers] entry in the installed registry. Each module is shaped
 * exactly like a first-party provider module, so composition, planning,
 * listing, and client construction need no custom-provider special case.
 * Entries are declarative config, not code: every one speaks the Chat
 * Completions wire against its configured base URL. A custom provider takes
 * its stored API key; a local provider takes none (ARCH-PROVIDERS-003).
 */
export function customProviderModules(): FirstPartyModule[] {
  return customProviders().map((entry) => {
    let module = modulesByEntry.get(entry);
    if (module === undefined) {
      module = customProviderModule(entry);
      modulesByEntry.set(entry, module);
    }
    return module;
  });
}

/** Each published entry is a frozen value that the registry replaces on every edit of its section, so one module per
 *  entry gives every composition of a generation the same provider definition, and an edit a new one. Caches keyed by
 *  a definition, such as the shared model listing, thereby end with the entry that they were built from. */
const modulesByEntry = new WeakMap<CustomProviderDefinition, FirstPartyModule>();

const LISTING = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

/** One `GET <baseUrl>/models` of an OpenAI-compatible endpoint: the listing that an entry without `models` serves,
 *  and the probe that adding a local server makes before it writes the entry. */
export function fetchEndpointModels(baseUrl: string, signal: AbortSignal, headers?: RequestHeaders): Promise<CatalogDiscovery> {
  return fetchCatalog(`${baseUrl}/models`, headers, LISTING, signal);
}

/** The model ids that an entry without `models` serves from these listing rows, in the endpoint's own spelling, or
 *  undefined when the catalog refuses the listing as a whole, for example for an id with a terminal control character.
 *  Adding a local server reads its listing through here, so it reports only models that the entry can route. */
export function endpointModelIds(rows: readonly unknown[]): readonly string[] | undefined {
  const normalized = normalizeResolvedCatalogRows(rows.flatMap((row) => {
    const canonical = canonicalizeEndpointRow(row);
    return canonical === undefined ? [] : [canonical];
  }), LISTING.limits);
  return normalized.kind === "valid" ? normalized.rows.flatMap(({ offerings }) => offerings.map(({ wireModelId }) => wireModelId)) : undefined;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: one row of an endpoint's model-listing response
function canonicalizeEndpointRow(row: unknown): CatalogSourceRow | undefined {
  const canonical = canonicalizeIdCatalogRow(row);
  return canonical === undefined ? undefined : { modelId: canonical.modelId, wireModelId: canonical.modelId, metadata: canonical.metadata, transport: "chat-completions" };
}

/** A model listing for an entry that declares no models: the endpoint's own `GET /models` is its whole lineup. Each
 *  reported id is the exact wire id, and every row speaks Chat Completions like the client does, whatever the row or
 *  models.dev states. The rows carry no metadata from the entry's config, because saved rows outlive a config edit:
 *  `routeModelInfo` applies the current entry's `context_limit` when models.dev does not describe the model. */
function endpointCatalog(entry: CustomProviderDefinition): NonNullable<AccessProviderDefinition["dynamicCatalog"]> {
  return {
    ...LISTING,
    canonicalize: canonicalizeEndpointRow,
    modelsDevCatalogIds: [entry.catalogId ?? entry.id],
    membership: "first-party",
    emptyListingIsLineup: true,
    fetch: async ({ credential, signal }) => {
      if (credential.type === "none") {
        const discovery = await fetchEndpointModels(entry.baseUrl, signal);
        // No credential can be at fault, so a refusal is a failed listing, which keeps the last good rows.
        return { discovery: discovery.kind === "auth-invalid" ? { kind: "failed", reason: "http", ...(discovery.status === undefined ? {} : { status: discovery.status }) } : discovery, credential };
      }
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      // Provider-call adapter: the key is unwrapped only into the header.
      return { discovery: await fetchEndpointModels(entry.baseUrl, signal, { Authorization: `Bearer ${Redacted.value(credential.key)}` }), credential };
    },
  };
}

/** A local provider's auth strategy. Its lineage is a name-based UUID of the endpoint address, so usage records and
 *  saved model evidence keep one identity for the endpoint and start a new one when its address changes. The address
 *  is hashed because a URL can carry user info. */
function keylessAuth(entry: CustomProviderDefinition): AccessProviderDefinition["auth"] {
  const hex = createHash("sha256").update(`flywheel-local-provider:${entry.baseUrl}`).digest("hex");
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return { kind: "none", statusRank: 50, lineage: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}` };
}

function customProviderModule(entry: CustomProviderDefinition): FirstPartyModule {
  const keyless = entry.section === "local_providers";
  const definition: AccessProviderDefinition = {
    id: entry.id,
    displayName: entry.displayName,
    shortName: entry.displayName,
    defaultChatTransport: "chat-completions",
    configHints: keyless ? [] : [`flywheel auth login --provider ${entry.id}`],
    cli: { name: entry.displayName },
    billing: "metered",
    spendMode: "direct_api",
    // Explicit endpoints follow first-party providers for shared model names.
    rank: 90,
    catalogId: entry.catalogId ?? entry.id,
    auth: keyless ? keylessAuth(entry) : { kind: "api_key", statusRank: 50 },
    ...(entry.modelIds === undefined ? { dynamicCatalog: endpointCatalog(entry) } : {}),
    staticModelUnavailableReason: (model) => customProviderModelUnavailableReason(entry.id, model),
    // Without a source that describes the model, only the entry's context window is known of it.
    routeModelInfo: (modelId, { resolvedMetadata }) => resolvedMetadata
      ?? providerModelInfo({ provider: entry.id, family: "chat-completions", id: modelId, contextLimit: entry.contextLimit }),
  };

  const createClient: AccessProviderFactory = async (build) => {
    const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
    return providerAdapter(build, (attribution) => describeProvider(build.model, {
      accessProvider: entry.id,
      protocol: "chat-completions",
      providerHint: entry.catalogId ?? entry.id,
      resolvedModelMetadata: requireModelMetadata(build.model, attribution.resolvedModelMetadata),
    }), async () => {
      const key = keyless ? undefined : apiKey(build.connection.auth, entry.id);
      if (!keyless && !key) throw new ApiError({ message: `No ${entry.displayName} API key in the active auth profile. Run: flywheel auth login --provider ${entry.id}`, recovery: { kind: "none" } });
      const [{ default: OpenAI }, { createChatCompletionsAdapter }] = await Promise.all([import("openai"), import("./adapters/chat-completions/chat-completions.js")]);
      const headers = await providerRequestHeaders();
      // The SDK refuses a client with no key, and reads OPENAI_API_KEY when none is passed. A local provider passes a
      // fixed non-secret placeholder and removes the Authorization header, so no secret is read or sent.
      const client = key === undefined
        ? new OpenAI({ apiKey: KEYLESS_PLACEHOLDER, baseURL: entry.baseUrl, defaultHeaders: { ...headers, Authorization: null }, maxRetries: 0 })
        : new OpenAI({ apiKey: Redacted.value(key), baseURL: entry.baseUrl, defaultHeaders: headers, maxRetries: 0 });
      return createChatCompletionsAdapter(client, build.wireModelId, info, {
        accessProvider: entry.id,
        candidate: build.candidate,
        sendsOpenAIOptions: true,
      });
    }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)));
  };

  return {
    id: `provider-custom-${entry.id}`,
    dependencies: [],
    contributions: [{ domain: "providers", id: entry.id, value: { definition, createClient } }],
  };
}

const KEYLESS_PLACEHOLDER = "flywheel-keyless";
