import { createHash } from "node:crypto";
import { Redacted } from "effect";
import { apiKey } from "../../../infra/providers/auth/auth-context.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { providerModelInfo, withConfiguredFacts } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { customProviderModelUnavailableReason, customProviders, type ConfiguredModelFacts, type ConfigProviderApi, type CustomProviderDefinition } from "../../../infra/providers/llm/custom-provider-registry.js";
import { offeringTransportFamily } from "../../../infra/providers/llm/models/model-family.js";
import { boundProviderDetail, extractProviderErrorDetail } from "../../../infra/providers/llm/errors/provider-error-copy.js";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { fetchCatalog, type RequestHeaders } from "../../../infra/providers/llm/access/model-listing.js";
import { canonicalizeIdCatalogRow, extractDataCatalogRows, normalizeResolvedCatalogRows, type CatalogDiscovery, type CatalogSourceRow } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { ApiError } from "./routing/runtime-errors.js";
import { providerAdapter, type AccessProviderFactory } from "./routing/client-factory.js";
import { describeProvider, requireModelMetadata } from "./provider-description.js";
import { httpStatusOf, ProviderAttemptFailure } from "./stream/provider-failure.js";
import { FUNCTION_TOOL_PRESENTATION, type LLMClient } from "./types.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";

/**
 * Materializes one capability module per [custom_providers] and
 * [local_providers] entry in the installed registry. Each module is shaped
 * exactly like a first-party provider module, so composition, planning,
 * listing, and client construction need no custom-provider special case.
 * Entries are declarative config, not code: each speaks the API that it states,
 * through a shipped adapter, against its configured base URL. A custom provider
 * takes its stored API key; a local provider takes none (ARCH-PROVIDERS-003).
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

/** Each API that an entry can state: how its requests travel, the route that they go to, and its name. */
const APIS = {
  "chat-completions": { transport: "chat-completions", route: "chat/completions", name: "Chat Completions" },
  responses: { transport: "openai-responses", route: "responses", name: "Responses" },
} as const satisfies { readonly [api in ConfigProviderApi]: { readonly transport: CatalogSourceRow["transport"]; readonly route: string; readonly name: string } };

/** The context window assumed of a model when neither its entry nor any other source states one. */
const ASSUMED_CONTEXT_LIMIT = 128_000;

const LISTING = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

/** One `GET <baseUrl>/models` of an OpenAI-compatible endpoint: the listing that an entry without `models` serves,
 *  and the probe that adding a server makes before it writes the entry. */
export function fetchEndpointModels(baseUrl: string, signal: AbortSignal, headers?: RequestHeaders): Promise<CatalogDiscovery> {
  return fetchCatalog(`${baseUrl}/models`, headers, LISTING, signal);
}

/** What one endpoint answers to an empty request for a route that takes a model request. */
export type EndpointRouteAnswer =
  /** The endpoint does not have the route. */
  | "missing"
  /** The endpoint asks for a key, or refuses the one it got. */
  | "unauthorized"
  /** The endpoint has the route: it refused the empty request, or took it. */
  | "present"
  /** No answer came, so nothing is known. */
  | "unknown";

const ROUTE_PROBE_TIMEOUT_MS = 10_000;

/** Whether an HTTP status says that the endpoint does not have the route. */
const lacksRoute = (status: number): boolean => status === 404 || status === 405;

/** Asks whether `baseUrl` has the route of `api`, with a request that names no model and no input, so that no model
 *  runs. The body of the answer is not read. */
export async function probeEndpointRoute(baseUrl: string, api: ConfigProviderApi, signal: AbortSignal, headers?: RequestHeaders): Promise<EndpointRouteAnswer> {
  try {
    const response = await fetch(`${baseUrl}/${APIS[api].route}`, {
      method: "POST", body: "{}", redirect: "manual",
      headers: { ...await providerRequestHeaders(), ...headers, "content-type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(ROUTE_PROBE_TIMEOUT_MS)]),
    });
    await response.body?.cancel();
    return lacksRoute(response.status) ? "missing" : response.status === 401 ? "unauthorized" : "present";
  } catch {
    return "unknown";
  }
}

/** The model ids that an entry without `models` serves from these listing rows, in the endpoint's own spelling, or
 *  undefined when the catalog refuses the listing as a whole, for example for an id with a terminal control character.
 *  Adding a server reads its listing through here, so it reports only models that the entry can route. */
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
  return canonical === undefined ? undefined : { ...canonical, wireModelId: canonical.modelId };
}

/** A model listing for an entry that declares no models: the endpoint's own `GET /models` is its whole lineup. Each
 *  reported id is the exact wire id, and every row speaks the entry's API like the client does, whatever the row or
 *  models.dev states. The rows carry no metadata from the entry's config, because saved rows outlive a config edit:
 *  `routeModelInfo` applies what the current entry states. */
function endpointCatalog(entry: CustomProviderDefinition): NonNullable<AccessProviderDefinition["dynamicCatalog"]> {
  return {
    ...LISTING,
    canonicalize: (row) => {
      const canonical = canonicalizeEndpointRow(row);
      return canonical === undefined ? undefined : { ...canonical, transport: APIS[entry.api].transport };
    },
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

/** The client with a failure that says what the person can change when the endpoint may not have the route of its
 *  entry's API: a 404 or 405, or a 400 whose text names a route (PI-MODEL-036). A server also answers 404 for a model
 *  that it does not have, so the text keeps the server's own words and states no cause. */
function namingEntryApi(client: LLMClient, entry: CustomProviderDefinition): LLMClient {
  return {
    ...client,
    async *streamWithTools(options) {
      try {
        yield* client.streamWithTools(options);
      } catch (error) {
        throw (error instanceof ProviderAttemptFailure ? routeFailure(error, entry) : undefined) ?? error;
      }
    },
  };
}

function routeFailure(attempt: ProviderAttemptFailure, entry: CustomProviderDefinition): ProviderAttemptFailure | undefined {
  let status = attempt.failure._tag === "AuthConditionFailure" ? undefined : attempt.failure.status;
  for (let cause = attempt.cause; status === undefined && cause instanceof Error; cause = cause.cause) status = httpStatusOf(cause);
  if (status === undefined || !(lacksRoute(status) || (status === 400 && /chat\/completions|\/responses\b/i.test(attempt.message)))) return undefined;
  const other = entry.api === "responses" ? "chat-completions" : "responses";
  const message = `${entry.displayName} answered HTTP ${status} to a request on the ${APIS[entry.api].name} API. If the server speaks only the ${APIS[other].name} API, set api = "${other}" under [${entry.section}.${entry.id}] in flywheel.toml. The server said: ${boundProviderDetail(extractProviderErrorDetail(attempt.message))}`;
  return new ProviderAttemptFailure(attempt.failure, new ApiError({
    message, recovery: { kind: "none" },
    copy: { presentation: "provider.request_failed", title: "Model request failed", message, guidance: "Check the model and the entry, then start a new session to use the change." },
  }));
}

function customProviderModule(entry: CustomProviderDefinition): FirstPartyModule {
  const keyless = entry.section === "local_providers";
  const { transport } = APIS[entry.api];
  const definition: AccessProviderDefinition = {
    id: entry.id,
    displayName: entry.displayName,
    shortName: entry.displayName,
    defaultChatTransport: transport,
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
    routeModelInfo: (modelId, { resolvedMetadata }) => {
      const own = entry.modelFacts.get(modelId) ?? {};
      if (resolvedMetadata !== undefined) return withConfiguredFacts(resolvedMetadata, own, entry.sharedFacts);
      // Without a source that describes the model, only what the entry states is known of it.
      const shared: ConfiguredModelFacts = { contextLimit: ASSUMED_CONTEXT_LIMIT, ...entry.sharedFacts };
      return withConfiguredFacts(providerModelInfo({ provider: entry.id, family: offeringTransportFamily(transport), id: modelId }), own, shared);
    },
  };
  // An endpoint can serve any model under any name, so no name says which tool form it takes (ARCH-PROVIDERS-098).
  const toolPresentation = FUNCTION_TOOL_PRESENTATION;

  const createClient: AccessProviderFactory = async (build) => {
    const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
    return providerAdapter(build, (attribution) => describeProvider(build.model, {
      accessProvider: entry.id,
      protocol: transport,
      toolPresentation,
      providerHint: entry.catalogId ?? entry.id,
      resolvedModelMetadata: requireModelMetadata(build.model, attribution.resolvedModelMetadata),
    }), async () => {
      const key = keyless ? undefined : apiKey(build.connection.auth, entry.id);
      if (!keyless && !key) throw new ApiError({ message: `No ${entry.displayName} API key in the active auth profile. Run: flywheel auth login --provider ${entry.id}`, recovery: { kind: "none" } });
      const { default: OpenAI } = await import("openai");
      const headers = await providerRequestHeaders();
      // The SDK refuses a client with no key, and reads OPENAI_API_KEY when none is passed. A local provider passes a
      // fixed non-secret placeholder and removes the Authorization header, so no secret is read or sent.
      const client = key === undefined
        ? new OpenAI({ apiKey: KEYLESS_PLACEHOLDER, baseURL: entry.baseUrl, defaultHeaders: { ...headers, Authorization: null }, maxRetries: 0 })
        : new OpenAI({ apiKey: Redacted.value(key), baseURL: entry.baseUrl, defaultHeaders: headers, maxRetries: 0 });
      const route = { accessProvider: entry.id, candidate: build.candidate };
      if (entry.api === "responses") {
        const { createOpenAIAdapter } = await import("./adapters/openai/openai.js");
        return createOpenAIAdapter({ kind: "apiKey", apiKey: key ?? Redacted.make(KEYLESS_PLACEHOLDER) }, build.wireModelId, info, { ...route, client, toolPresentation });
      }
      const { createChatCompletionsAdapter } = await import("./adapters/chat-completions/chat-completions.js");
      return createChatCompletionsAdapter(client, build.wireModelId, info, { ...route, sendsOpenAIOptions: true });
    }, (client, { attribution }) => namingEntryApi(client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)), entry));
  };

  return {
    id: `provider-custom-${entry.id}`,
    dependencies: [],
    contributions: [{ domain: "providers", id: entry.id, value: { definition, createClient } }],
  };
}

const KEYLESS_PLACEHOLDER = "flywheel-keyless";
