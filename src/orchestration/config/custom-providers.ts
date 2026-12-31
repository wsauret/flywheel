import { canonicalize } from "../../infra/providers/canonical-name.js";
import { buildCustomProviderSlice, publishCustomProviderSlice, type ConfiguredModelFacts, type ConfigProviderSection, type CustomProviderDefinition, type CustomProviderRejection, type CustomProviderSlice } from "../../infra/providers/llm/custom-provider-registry.js";
import { catalogCredentialProviderIds } from "../module-contract/module-composition.js";
import { modelIdHasTerminalControl } from "../../infra/providers/model-catalog-rows.js";
import { authoredCatalogModelId } from "../../infra/providers/model-id.js";
import { Log } from "../../infra/diagnostics/log.js";
import type { FlywheelConfig } from "./schema/schema.js";

/** Lowercase, starts with a letter, at most 32 chars: the id doubles as the
 *  access-provider identity and the auth.json credential key. */
const CUSTOM_PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const log = Log.create({ service: "custom-providers" });

/** Why an id cannot name a [custom_providers] or [local_providers] entry. */
export const PROVIDER_ID_RULE = "provider ids must be lowercase, start with a letter, and use only a-z, 0-9, _ or - (max 32 chars).";

export function isConfigProviderId(id: string): boolean {
  return CUSTOM_PROVIDER_ID_RE.test(id);
}

/** A validated custom-provider replacement and its boundary warnings. */
export interface CustomProviderConfigCandidate {
  readonly slice: CustomProviderSlice;
  readonly warnings: readonly string[];
}

/** The config tables that declare providers: keyed [custom_providers] and keyless [local_providers]. */
export type ConfigProviderSections = Pick<FlywheelConfig, ConfigProviderSection>;

/** Validates the decoded external sections without changing the live registry. Ids are unique across both tables
 *  and the shipped catalog; a [local_providers] id that a [custom_providers] entry already uses is refused, so an
 *  existing custom provider keeps working. */
export function buildCustomProvidersFromConfig(sections: ConfigProviderSections): CustomProviderConfigCandidate {
  const warnings: string[] = [];
  const definitions: CustomProviderDefinition[] = [];
  const rejections: CustomProviderRejection[] = [];
  const claimedModels = new Map<string, string>();
  const reservedIds = new Set(catalogCredentialProviderIds());
  const customIds = new Set(Object.keys(sections.custom_providers));
  const entries = (["custom_providers", "local_providers"] as const).flatMap((section) =>
    Object.entries(sections[section]).toSorted(([left], [right]) => left.localeCompare(right)).map(([id, entry]) => ({ section, id, entry })));
  for (const { section, id, entry } of entries) {
    const reject = (reason: string): void => {
      warnings.push(`WARNING: Ignored [${section}.${id}]: ${reason}`);
      rejections.push({ id, section, reason });
    };
    if (!isConfigProviderId(id)) {
      reject(PROVIDER_ID_RULE);
      continue;
    }
    if (reservedIds.has(id)) {
      reject(`"${id}" is a first-party provider id.`);
      continue;
    }
    if (section === "local_providers" && customIds.has(id)) {
      reject(`"${id}" is already declared under [custom_providers]. Give each provider its own id.`);
      continue;
    }
    if (!isHttpUrl(entry.base_url)) {
      reject("base_url must be an http(s) URL.");
      continue;
    }
    const modelIds = entry.models === undefined ? undefined : new Set<string>();
    const modelFacts = new Map<string, ConfiguredModelFacts>();
    const claimed: string[] = [];
    let invalidModelId = false;
    for (const item of entry.models ?? []) {
      const model = typeof item === "string" ? item : item.id;
      if (modelIdHasTerminalControl(model)) {
        reject("model ids must not contain terminal control characters.");
        invalidModelId = true;
        break;
      }
      const canonical = canonicalize(model);
      const owner = claimedModels.get(canonical);
      if (owner) {
        warnings.push(`WARNING: [${section}.${id}] model "${model}" is already declared by [${owner}]; the first declaration wins.`);
        claimed.push(`"${model}" in [${owner}]`);
        continue;
      }
      claimedModels.set(canonical, `${section}.${id}`);
      // The declared spelling is the wire id the endpoint expects; readers match it by canonical identity.
      modelIds?.add(model.trim());
      if (typeof item !== "string") modelFacts.set(authoredCatalogModelId(model).modelId, statedFacts(item));
    }
    if (invalidModelId) continue;
    if (modelIds?.size === 0) {
      reject(claimed.length === 0
        ? "it declares no models. List at least one model id in `models`, or remove `models` to use the models that the endpoint lists."
        : `other entries already declare all its models: ${claimed.join(", ")}. Remove each model from one of the entries.`);
      continue;
    }
    definitions.push({
      id,
      section,
      displayName: entry.display_name ?? id,
      baseUrl: entry.base_url.replace(/\/+$/, ""),
      modelIds,
      catalogId: entry.catalog_id,
      api: entry.api ?? "chat-completions",
      sharedFacts: statedFacts(entry),
      modelFacts,
    });
  }
  return { slice: buildCustomProviderSlice(definitions, rejections), warnings };
}

function statedFacts(stated: { readonly context_limit?: number; readonly output_limit?: number; readonly efforts?: ConfiguredModelFacts["efforts"] }): ConfiguredModelFacts {
  return {
    ...(stated.context_limit === undefined ? {} : { contextLimit: stated.context_limit }),
    ...(stated.output_limit === undefined ? {} : { outputLimit: stated.output_limit }),
    ...(stated.efforts === undefined ? {} : { efforts: stated.efforts }),
  };
}

/** Emit only aggregate, fixed-code diagnostics for authored provider config. */
function logCustomProviderDiagnostics(candidate: CustomProviderConfigCandidate): void {
  if (candidate.slice.rejections.length > 0) log.warn("custom-provider-config-rejected", { code: "custom-provider-config-rejected", count: candidate.slice.rejections.length });
  const warningCount = candidate.warnings.length - candidate.slice.rejections.length;
  if (warningCount > 0) log.warn("custom-provider-config-warning", { code: "custom-provider-config-warning", count: warningCount });
}

/** Validates the sections, publishes them as the live registry, and records their aggregate diagnostics. Every owner
 *  that applies [custom_providers] and [local_providers] publishes through here, so all share one diagnostic policy.
 *  Registry publication retires prior cache identities. Returns the published candidate. */
export function publishCustomProvidersFromConfig(sections: ConfigProviderSections): CustomProviderConfigCandidate {
  const candidate = buildCustomProvidersFromConfig(sections);
  publishCustomProviderSlice(candidate.slice);
  logCustomProviderDiagnostics(candidate);
  return candidate;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
