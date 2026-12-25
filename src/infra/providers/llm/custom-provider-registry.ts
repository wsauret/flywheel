import { authoredCatalogModelId, canonicalCatalogModelId } from "../model-id.js";
import type { FIXED_EFFORTS } from "./models/reasoning-effort.js";

/**
 * Custom access-provider registry.
 *
 * Config-declared OpenAI-compatible providers ([custom_providers.<id>] and
 * [local_providers.<id>] in flywheel.toml) are the one part of the provider catalog that cannot be a
 * static whitelist module: their identities and model vocabularies exist only
 * in user configuration. This registry is the process-local projection of
 * that config section, installed by the config loader after decode so every
 * realm that reads config gets the same projection. The config file remains
 * the single source of truth; this module only mirrors it for the pure
 * readers (family detection, model info, listing, auth vocabulary) that
 * cannot take a config parameter.
 *
 * Replace semantics: each install overwrites the previous projection. Live
 * consumers cache compositions built from an earlier projection, so a config
 * edit to this section takes full effect on the next start.
 */

/** The flywheel.toml table that declares a provider: a keyed endpoint, or a self-hosted server that takes no key. */
export type ConfigProviderSection = "custom_providers" | "local_providers";

/** The API that a configured endpoint speaks, as the `api` field of its entry states it. */
export const CONFIG_PROVIDER_APIS = ["chat-completions", "responses"] as const;
export type ConfigProviderApi = (typeof CONFIG_PROVIDER_APIS)[number];

/** What an entry states about a model. An absent fact is not stated. */
export interface ConfiguredModelFacts {
  readonly contextLimit?: number;
  readonly outputLimit?: number;
  /** The efforts that the model takes. Empty states that it takes none. */
  readonly efforts?: readonly (typeof FIXED_EFFORTS)[number][];
}

export interface CustomProviderDefinition {
  /** Access-provider and credential-store identity, unique across the catalog. */
  readonly id: string;
  readonly section: ConfigProviderSection;
  readonly displayName: string;
  /** OpenAI-compatible base URL, e.g. "http://localhost:8080/v1". */
  readonly baseUrl: string;
  readonly api: ConfigProviderApi;
  /** The complete model vocabulary this provider serves, as the declared wire spellings. Absent when the entry
   *  declares none: the endpoint's own model listing is then the vocabulary. */
  readonly modelIds: ReadonlySet<string> | undefined;
  /** models.dev provider key whose entries carry this endpoint's limits and
   *  API-equivalent pricing. Absent: inferred from `id` when a models.dev
   *  key matches, else declared models price at zero. */
  readonly catalogId: string | undefined;
  /** What the entry states for all its models. It fills only what no source knows of a model. */
  readonly sharedFacts: ConfiguredModelFacts;
  /** What the entry states for one listed model, by canonical model id. It wins over models.dev. */
  readonly modelFacts: ReadonlyMap<string, ConfiguredModelFacts>;
}

/** The installed entry that lists `modelId` in its `models`, or undefined. */
export function customProviderDeclaring(modelId: string): CustomProviderDefinition | undefined {
  const canonical = canonicalCatalogModelId(modelId).modelId;
  for (const definition of installed.values()) {
    if ([...definition.modelIds ?? []].some((candidate) => authoredCatalogModelId(candidate).modelId === canonical)) return definition;
  }
  return undefined;
}

/** A [custom_providers] or [local_providers] entry the loader refused, kept so auth surfaces can
 *  show the user what is wrong instead of silently hiding the provider. */
export interface CustomProviderRejection {
  readonly id: string;
  readonly section: ConfigProviderSection;
  readonly reason: string;
}

export interface CustomProviderSlice {
  readonly definitions: readonly CustomProviderDefinition[];
  readonly rejections: readonly CustomProviderRejection[];
}

let installed: ReadonlyMap<string, CustomProviderDefinition> = new Map();
let rejected: readonly CustomProviderRejection[] = [];
let generation = 0;
let fingerprint = "";
const retirementListeners = new Set<(generation: number) => void>();

/** The content of one definition as a string: two definitions are the same entry exactly when their keys are equal.
 *  Each publication builds new definition objects, so object identity does not name an entry. */
export function customProviderDefinitionKey(definition: CustomProviderDefinition): string {
  return JSON.stringify([definition.id, definition.section, definition.displayName, definition.baseUrl, definition.modelIds === undefined ? null : [...definition.modelIds].sort(), definition.catalogId ?? null, definition.api, definition.sharedFacts, [...definition.modelFacts]]);
}

function projectionFingerprint(definitions: readonly CustomProviderDefinition[], rejections: readonly CustomProviderRejection[]): string {
  return JSON.stringify([
    definitions.map(customProviderDefinitionKey),
    rejections.map((rejection) => [rejection.id, rejection.section, rejection.reason]),
  ]);
}

/** Builds an immutable registry candidate without changing the published slice. */
export function buildCustomProviderSlice(definitions: readonly CustomProviderDefinition[], rejections: readonly CustomProviderRejection[] = []): CustomProviderSlice {
  const next = new Map<string, CustomProviderDefinition>();
  for (const definition of definitions) {
    if (next.has(definition.id)) throw new Error(`Duplicate custom provider id: ${definition.id}`);
    next.set(definition.id, Object.freeze({ ...definition, modelIds: definition.modelIds === undefined ? undefined : new Set(definition.modelIds) }));
  }
  return Object.freeze({
    definitions: Object.freeze([...next.values()]),
    rejections: Object.freeze(rejections.map((rejection) => Object.freeze({ ...rejection }))),
  });
}

/** Publishes a validated replacement, then retires caches from the prior generation. */
export function publishCustomProviderSlice(candidate: CustomProviderSlice): void {
  const nextFingerprint = projectionFingerprint(candidate.definitions, candidate.rejections);
  if (nextFingerprint === fingerprint) return;
  const previousGeneration = generation;
  installed = new Map(candidate.definitions.map((definition) => [definition.id, definition]));
  rejected = candidate.rejections;
  fingerprint = nextFingerprint;
  generation += 1;
  for (const retire of retirementListeners) retire(previousGeneration);
}

/** Registers a runtime cache that must drop runtimes from a replaced provider slice. */
export function subscribeCustomProviderRetirement(retire: (generation: number) => void): () => void {
  retirementListeners.add(retire);
  return () => retirementListeners.delete(retire);
}

/** Monotonic identity of the installed projection. Consumers that cache a
 *  derived structure (the composed module snapshot) include it in their cache
 *  key, so a config reload invalidates exactly when the section changed. */
export function customProviderGeneration(): number {
  return generation;
}

export function customProviderRejections(): readonly CustomProviderRejection[] {
  return rejected;
}

export function customProviders(): readonly CustomProviderDefinition[] {
  return [...installed.values()];
}

export function customProviderIds(): readonly string[] {
  return [...installed.keys()];
}

export function customProviderById(id: string): CustomProviderDefinition | undefined {
  return installed.get(id);
}

/** Definition-owned reason `provider` cannot serve `modelId`, or undefined. An entry that declares no models
 *  serves what its endpoint lists, which the listing decides. */
export function customProviderModelUnavailableReason(providerId: string, modelId: string): string | undefined {
  const definition = installed.get(providerId);
  if (!definition) return `Unknown custom provider: ${providerId}`;
  if (definition.modelIds === undefined) return undefined;
  const canonical = canonicalCatalogModelId(modelId).modelId;
  return [...definition.modelIds].some((candidate) => authoredCatalogModelId(candidate).modelId === canonical)
    ? undefined
    : `${definition.displayName} serves only the models declared under [${definition.section}.${providerId}] in flywheel.toml, not "${modelId}".`;
}
