import { Redacted } from "effect";
import { Log } from "../../../infra/diagnostics/log.js";
import { isRecord } from "../../../infra/guards/record.js";
import { readBoundedJson } from "../../../infra/providers/auth/bounded-json.js";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";
import { extractDataCatalogRows, type CatalogDiscovery } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { ompPassRequestHeaders, providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { fetchCatalog } from "../../../infra/providers/llm/access/model-listing.js";
import { OMP_PASS_ORIGIN, OMP_PASS_V1_BASE } from "../../../infra/providers/llm/access/stencil-cloud.js";
import { CLIENT_RESTRICTED_GRANT } from "../../agent-runtime/llm/errors.js";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { credentialForCandidate, providerAdapter, type AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import { createModelReminders } from "../../agent-runtime/llm/history/runtime-reminders.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import type { StreamOptions } from "../../agent-runtime/llm/types.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { canonicalizeOmpPassCatalogRow, canonicalizeOmpPassWireId } from "./model-support.js";
import { createOmpPassUsageReader } from "./usage-reader.js";
import { OMP_PASS_BILLING_URL, OMP_PASS_METADATA_PROVIDER } from "./wire.js";

const catalog = { limits: DEFAULT_DYNAMIC_CATALOG_LIMITS, extractRows: extractDataCatalogRows } as const;

const log = Log.create({ service: "provider-omp-pass" });

const ACCESS_CHECK_TIMEOUT_MS = 10_000;
const ACCESS_CHECK_RESPONSE_BYTES = 64 * 1024;

/** Whether Stencil Cloud refuses `wireModelId` to this account. Its model list also names the models that a grant
 *  keeps to the service's own client, and marks them available. The service decides that before it reads the rest of a
 *  request, so a body without messages states it and can never be served or billed. Only the refusal itself is an
 *  answer: any other response, or none, leaves the model listed. */
async function refusesModel(key: Redacted.Redacted<string>, wireModelId: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${OMP_PASS_V1_BASE}/chat/completions`, {
      method: "POST",
      headers: { ...await providerRequestHeaders(), "content-type": "application/json", Authorization: `Bearer ${Redacted.value(key)}` },
      body: JSON.stringify({ model: wireModelId }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(ACCESS_CHECK_TIMEOUT_MS)]),
    });
    if (response.status !== 403) {
      await response.body?.cancel();
      return false;
    }
    const body = await readBoundedJson(response, ACCESS_CHECK_RESPONSE_BYTES);
    return isRecord(body) && isRecord(body.error) && body.error.type === CLIENT_RESTRICTED_GRANT;
  } catch {
    if (signal.aborted) throw signal.reason;
    return false;
  }
}

/** The account's model list without the models that the service refuses to it. Every discovery checks each model
 *  again, so a model that the account gains is listed by the next one (PI-MODEL-109). */
async function discoverModels(key: Redacted.Redacted<string>, signal: AbortSignal): Promise<CatalogDiscovery> {
  const discovery = await fetchCatalog(`${OMP_PASS_V1_BASE}/models`, { Authorization: `Bearer ${Redacted.value(key)}` }, catalog, signal);
  if (discovery.kind !== "rows") return discovery;
  const checked = await Promise.all(discovery.rows.map(async (row) => {
    const wireModelId = canonicalizeOmpPassCatalogRow(row)?.wireModelId;
    return { row, refused: wireModelId !== undefined && await refusesModel(key, wireModelId, signal) };
  }));
  const rows = checked.flatMap(({ row, refused }) => refused ? [] : [row]);
  log.debug("OMP Pass models checked", { listed: discovery.rows.length, refused: discovery.rows.length - rows.length });
  return { ...discovery, rows };
}

const definition = {
  id: "omp_pass",
  displayName: "OMP Pass Subscription",
  shortName: "OMP Pass",
  billingUrl: OMP_PASS_BILLING_URL,
  defaultChatTransport: "chat-completions",
  configHints: ["flywheel auth login --omp-pass"],
  cli: { flag: "omp-pass", name: "OMP Pass" },
  billing: "subscription",
  rank: 35,
  catalogId: undefined,
  apiHosts: [new URL(OMP_PASS_ORIGIN).host],
  dynamicCatalog: {
    ...catalog,
    canonicalize: canonicalizeOmpPassCatalogRow,
    canonicalizeWireId: canonicalizeOmpPassWireId,
    // Stencil Cloud does not state the snapshot. On 2026-12-23, its first-token probabilities over 60 prompts matched
    // two hosts of 1214 as closely as those hosts match each other (distance 0.08 to 0.09), against 0.41 for 1017 and
    // 0.52 for the original. Compare again when Stencil Cloud moves the id, and remove this once models.dev lists OMP Pass.
    servedSnapshots: new Map([["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash-1214"]]),
    // models.dev has no OMP Pass provider. Its OpenRouter rows describe the same models under the same vendor
    // prefixes; `first-party` membership keeps every other OpenRouter model out of the catalog.
    modelsDevCatalogIds: ["openrouter"],
    membership: "first-party",
    fetch: async ({ credential, signal }) => {
      if (credential.type !== "api_key") return { discovery: { kind: "not-attempted" }, credential };
      return { discovery: await discoverModels(credential.key, signal), credential };
    },
  },
  auth: { kind: "api_key", statusRank: 35, keyPrefix: { prefix: "sk-omp-", description: "an OMP Pass API key" } },
} as const satisfies AccessProviderDefinition;

const createClient: AccessProviderFactory = async (build) => {
  const endpoint = build.attribution.transport;
  if (endpoint === undefined || endpoint === "google") throw new ApiError({ message: `OMP Pass has no supported transport for "${build.model}".`, recovery: { kind: "none" } });
  const protocol = endpoint === "anthropic-messages" ? "anthropic" : endpoint;
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  // The adapters name the canonical model, because per-model request rules do not know a vendor prefix, and send the
  // wire id only on the wire. The model reminder names the canonical model too, so a request to this route reads it.
  return providerAdapter(build, async (attribution) => {
    const requested = requireModelMetadata(build.model, attribution.resolvedModelMetadata);
    const described = await describeProvider(build.model, { accessProvider: definition.id, protocol, providerHint: OMP_PASS_METADATA_PROVIDER, resolvedModelMetadata: requested });
    return { ...described, messagesToAppend: createModelReminders(build.model, described.totalContextLimit ?? described.contextLimit, requested) };
  }, async () => {
    const credential = credentialForCandidate(build.connection, build.candidate);
    if (credential?.type !== "api_key") throw new ApiError({ message: "No OMP Pass API key in the active auth profile. Run: flywheel auth login --omp-pass", recovery: { kind: "none" } });
    const key = credential.key;
    const route = {
      accessProvider: definition.id,
      candidate: build.candidate,
      wireModelId: build.wireModelId,
      extraHeaders: (options: StreamOptions) => ompPassRequestHeaders(options.providerSessionKey),
    };
    if (endpoint === "anthropic-messages") {
      const { createAnthropicAdapter } = await import("../../agent-runtime/llm/adapters/anthropic/anthropic.js");
      return createAnthropicAdapter(key, build.model, info, { ...route, baseURL: OMP_PASS_ORIGIN });
    }
    const [{ default: OpenAI }, { createOpenAIAdapter }, { createChatCompletionsAdapter }] = await Promise.all([
      import("openai"), import("../../agent-runtime/llm/adapters/openai/openai.js"), import("../../agent-runtime/llm/adapters/chat-completions/chat-completions.js"),
    ]);
    const client = new OpenAI({ apiKey: Redacted.value(key), baseURL: OMP_PASS_V1_BASE, defaultHeaders: await providerRequestHeaders(), maxRetries: 0 });
    return endpoint === "openai-responses"
      ? createOpenAIAdapter({ kind: "apiKey", apiKey: key }, build.model, info, { ...route, client })
      : createChatCompletionsAdapter(client, build.model, info, route);
  }, (client, { attribution }) => client.withModelInfo(requireModelMetadata(build.model, attribution.resolvedModelMetadata)));
};

export const ompPassModule = {
  id: "provider-omp-pass",
  dependencies: [],
  contributions: [
    { domain: "providers", id: "omp_pass", value: { definition, createClient, usageReader: createOmpPassUsageReader() } },
    { domain: "settings", id: "provider-omp-pass", value: { control: "binary", topic: "Accounts & models", shortcutRank: 220, label: definition.displayName, description: "Allow supported models through an OMP Pass subscription" } },
  ],
} as const satisfies FirstPartyModule;
