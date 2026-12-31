/** Provider model discovery with one first-party then models.dev fallback. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Redacted } from "effect";
import { currentCredentialLineage, singletonApiKeyCredential, usableCredential, type AuthContext, type CapturedSubscriptionCredential, type OAuthPersistencePolicy, type RuntimeCredential, type SubscriptionCredentials, type ProviderModelAccessSnapshot } from "../../auth/auth-context.js";
import type { CredentialLineages, CredentialSlotClassifier } from "../../auth/store/auth-store-types.js";
import { deleteProviderModelCatalog, liveModelRefusals, writeProviderModelCatalog, writeProviderModelCandidates, type CatalogProfile, type ModelRefusal, type SavedModelRefusals } from "../../auth/provider-models/provider-model-catalog-store.js";
import { openExistingAuthProfileDirectory } from "../../auth/store/auth-profile-store.js";
import { createSavedListingEvidence } from "./model-listing-evidence.js";
import { accessCandidateRows, assembleAuditedCatalog, readSavedAudit, runAccessAudit, type AccessAuditProgressListener } from "./model-access-audit.js";
import { BoundedJsonError, readBoundedJson, readBoundedJsonWithByteLength } from "../../auth/bounded-json.js";
import { accessProviderAccountIdentity, compareAutomaticSelection, type AccessProviderCandidate, type AccessProviderCatalogFetchResult, type AccessProviderDefinition, type AccessProviderId, type AccessProviderSelection } from "./access-provider.js";
import { customProviderById, type CustomProviderDefinition } from "../custom-provider-registry.js";
import { recordCatalogDiscoveryDiagnostics, recordProviderCatalogFailure } from "../catalog/model-catalog-diagnostics.js";
import { membershipFallback, resolveModelCatalog, type CatalogDiscovery, type ModelCatalogContribution, type ResolvedModelCatalog } from "../catalog/model-catalog-resolution.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS, type CatalogCanonicalRow, type CatalogLimits } from "../../model-catalog-rows.js";
import type { CatalogJsonValue, CatalogModelOffering } from "../../catalog-model-offering.js";
import { catalogRowsToModelMap, decodeDiscoveryRows, joinCatalogRows, modelsDevBaseline, preferredCatalog, reconcileSavedCatalogRows, staticOfferingMap, withModelRefusals, type AccessProviderCandidateModels, type JoinedCatalogRows, type SharedModelsDevBaseline } from "./model-listing-rows.js";
import { settleTasks } from "./model-listing-settlement.js";
import type { ModelInfo, ModelsClient } from "../models/models.js";
import { canonicalCatalogModelId } from "../../model-id.js";
import { providerRequestHeaders } from "../provider-request-identity.js";
import type { LauncherScope } from "../../../process-supervisor.js";
import { fillCatalogRouteModelInfos, sharedModelInfos } from "../catalog/provider-model-info.js";
import { DebugLog } from "../../../diagnostics/debug-log.js";
import { awaitWithAbortSignal } from "../../../timing/abort.js";
import { type AccessProviderAccountIdentity, accessProviderAccountKey } from "../../auth/provider-account.js";

const REQUEST_TIMEOUT_MS = 10_000;
/** The shared deadline of one listing call. A caller about to route requests waits no longer than this for the
 *  access audit that follows a listing either. */
export const LISTING_SETTLEMENT_MS = 15_000;
const MAX_FETCH_CONCURRENCY = 4;

export interface RequestHeaders { [name: string]: string }

/** The offerings of the models that a config entry lists, each on the API that the entry states. */
function declaredOfferings(modelIds: ReadonlySet<string>, definition: Pick<AccessProviderDefinition, "catalogId" | "defaultChatTransport"> | undefined, modelsClient: ModelsClient | undefined): ReadonlyMap<string, readonly CatalogModelOffering[]> {
  const catalog = definition?.catalogId === undefined || modelsClient === undefined ? [] : modelsClient.getProviderCatalog([definition.catalogId], DEFAULT_DYNAMIC_CATALOG_LIMITS.canonicalRows);
  return staticOfferingMap(modelIds, definition?.defaultChatTransport ?? "chat-completions", catalog);
}

/** What is known of a model that the config entry of `definition` lists, from the entry and its models.dev provider
 *  alone. A listing holds only the models of configured accounts, so this describes a model whose key is not stored. */
export function declaredModelInfo(modelId: string, entry: CustomProviderDefinition, definition: AccessProviderDefinition, modelsClient: ModelsClient): ModelInfo | undefined {
  const canonical = canonicalCatalogModelId(modelId).modelId;
  const offering = declaredOfferings(entry.modelIds ?? new Set(), definition, modelsClient).get(canonical)?.[0];
  return offering === undefined ? undefined : definition.routeModelInfo?.(canonical, offering);
}

export function classifyFetchFailure(error: unknown): CatalogDiscovery {
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return { kind: "failed", reason: "timeout" };
  if (error instanceof BoundedJsonError) {
    return { kind: "failed", reason: error.kind === "body_too_large" ? "oversized" : "malformed" };
  }
  if (error instanceof Error && /exceeds|too large|content-length/i.test(error.message)) return { kind: "failed", reason: "oversized" };
  // Bun's fetch rejects a refused, reset, or unresolved connection with a TypeError that carries a system error
  // code, such as ECONNREFUSED; a TypeError of a row extractor carries none. A listing never follows a redirect, and
  // Bun refuses one with the code UnexpectedRedirect: the server answered, so that is an HTTP failure.
  if (error instanceof TypeError && "code" in error && typeof error.code === "string") return { kind: "failed", reason: error.code === "UnexpectedRedirect" ? "http" : "transport" };
  if (error instanceof SyntaxError || error instanceof TypeError) return { kind: "failed", reason: "malformed" };
  return { kind: "failed", reason: "transport" };
}

/** One unpaginated provider listing request, classified for the resolver. Provider modules call it from their catalog fetch. */
export async function fetchCatalog(url: string, headers: RequestHeaders | undefined, contribution: Pick<ModelCatalogContribution, "limits" | "extractRows">, signal: AbortSignal): Promise<CatalogDiscovery> {
  try {
    const response = await fetch(url, { headers: { ...await providerRequestHeaders(), ...headers }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
    if (response.status === 401 || response.status === 403) return { kind: "auth-invalid", status: response.status };
    if (!response.ok) return { kind: "failed", reason: "http", status: response.status };
    const body = await readBoundedJson(response, contribution.limits.responseBytes);
    const rows = contribution.extractRows(body);
    if (rows.length > contribution.limits.canonicalRows) throw new TypeError("model catalog exceeds the row limit");
    return { kind: "rows", rows };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    return classifyFetchFailure(error);
  }
}

/** A provider listing that pages: `nextPage` reads the page's cursor from its body, or ends the walk. A provider that
 *  refuses a key with another status than 401 or 403 states in `refusesKey` which body of a 400 is that refusal. */
export async function fetchPaginatedCatalog(
  url: string,
  headers: RequestHeaders,
  contribution: Pick<ModelCatalogContribution, "limits" | "extractRows">,
  signal: AbortSignal,
  nextPage: (body: CatalogJsonValue, currentUrl: string) => string | undefined,
  refusesKey?: (body: CatalogJsonValue) => boolean,
): Promise<CatalogDiscovery> {
  const rows: unknown[] = [];
  const visited = new Set<string>();
  let pageUrl: string | undefined = url;
  let pages = 0;
  let retainedBytes = 0;
  while (pageUrl !== undefined) {
    try {
      if (visited.has(pageUrl) || pages >= contribution.limits.canonicalRows) {
        throw new TypeError("model catalog pagination did not make bounded progress");
      }
      visited.add(pageUrl);
      pages += 1;
      const response = await fetch(pageUrl, { headers: { ...await providerRequestHeaders(), ...headers }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
      if (response.status === 401 || response.status === 403) return { kind: "auth-invalid", status: response.status };
      if (response.status === 400 && refusesKey !== undefined) {
        const refusal = await readBoundedJson(response, contribution.limits.responseBytes).catch(() => null);
        signal.throwIfAborted();
        if (refusesKey(refusal)) return { kind: "auth-invalid", status: response.status };
      }
      if (!response.ok) return { kind: "failed", reason: "http", status: response.status };
      const page = await readBoundedJsonWithByteLength(response, contribution.limits.responseBytes);
      retainedBytes += page.byteLength;
      if (retainedBytes > contribution.limits.responseBytes) throw new BoundedJsonError("body_too_large");
      const body = page.value;
      const pageRows = contribution.extractRows(body);
      if (rows.length + pageRows.length > contribution.limits.canonicalRows) {
        throw new TypeError("model catalog pagination exceeds the row limit");
      }
      rows.push(...pageRows);
      const nextUrl = nextPage(body, pageUrl);
      if (nextUrl !== undefined && visited.has(nextUrl)) {
        throw new TypeError("model catalog pagination cursor did not advance");
      }
      pageUrl = nextUrl;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      return classifyFetchFailure(error);
    }
  }
  return { kind: "rows", rows };
}

/** Runs the definition's own listing fetch for one candidate, or nothing when
 *  the provider has no first-party listing or the account holds no usable
 *  credential. It waits for the command or the variable that a key names. */
async function fetchProviderCatalog(
  definition: AccessProviderDefinition,
  held: RuntimeCredential,
  instance: CapturedSubscriptionCredential | undefined,
  options: ModelListingClientOptions,
  signal: AbortSignal,
  launcher: LauncherScope | undefined,
): Promise<AccessProviderCatalogFetchResult | undefined> {
  const contribution = definition.dynamicCatalog;
  if (contribution?.fetch === undefined) return undefined;
  const credential = held.type === "api_key_deferred" ? await awaitWithAbortSignal(usableCredential(held), signal) : held;
  if (credential === undefined) return undefined;
  return contribution.fetch({
    credential,
    ...(instance === undefined ? {} : { instance: { ...instance, credential } }),
    authDir: options.authDir,
    classifySlot: options.classifySlot,
    oauthPersistence: options.oauthPersistence ?? "profile",
    signal,
    ...(launcher === undefined ? {} : { launcher }),
  });
}

/** The credential of a provider's one singleton account: its stored key or how to read the key, or
 *  none for a provider that takes none. */
function singletonCredential(definition: AccessProviderDefinition, auth: AuthContext): RuntimeCredential | undefined {
  return definition.auth.kind === "none" ? { type: "none" } : singletonApiKeyCredential(auth, definition.id);
}

function runtimeCredentialIdentity(credential: RuntimeCredential): string {
  return createHash("sha256").update(credentialMaterial(credential)).digest("hex");
}

/** What tells one credential of an account from its replacement. */
function credentialMaterial(credential: RuntimeCredential): string {
  switch (credential.type) {
    case "api_key": return Redacted.value(credential.key);
    case "api_key_deferred":
    case "api_key_reference": return Redacted.value(credential.reference);
    case "external": return credential.configDir;
    case "none": return "";
    case "oauth": return `${Redacted.value(credential.access)}\0${credential.refresh === undefined ? "" : Redacted.value(credential.refresh)}`;
  }
}

/** Candidate-key map entries carry the typed candidate: the key is an opaque
 *  identity string, so readers take the candidate from the value and never
 *  decode the key. */
interface AccessProviderCandidateCatalog extends AccessProviderCandidateModels {
  readonly candidate: AccessProviderCandidate;
}

interface AccessProviderModelCatalogs {
  readonly providers: ReadonlyMap<AccessProviderId, ReadonlySet<string>>;
  readonly candidates: ReadonlyMap<string, AccessProviderCandidateCatalog>;
}

type ModelsDevBaselineForListing = (contribution: ModelCatalogContribution) => SharedModelsDevBaseline;

/** Whether two contributions derive the same baseline (`modelsDevBaseline`): they read the same models.dev rows within
 *  the same limits and name each model in the same way. OMP Pass and OpenRouter read the same rows but name them
 *  differently, so neither can take the other's baseline. */
function sharesBaseline(left: ModelCatalogContribution, right: ModelCatalogContribution): boolean {
  return left.canonicalizeWireId === right.canonicalizeWireId && left.isFreeWire === right.isFreeWire && left.modelIdentity === right.modelIdentity
    && left.unionMakerEfforts === right.unionMakerEfforts
    && isDeepStrictEqual([left.modelsDevCatalogIds, left.limits, left.fastWire], [right.modelsDevCatalogIds, right.limits, right.fastWire]);
}

export interface ModelListingClient {
  getModelCatalogs(auth: AuthContext, request?: ModelListingRequest): Promise<AccessProviderModelCatalogs>;
  /** Saves what a served request proved about one wire model for the exact account lineage that `auth` and
   *  `subscriptions` hold, and the next listing applies it. Returns false, and saves nothing, for an access-only
   *  connection, a provider without a saved catalog, or a credential that is no longer current. A failed write is a
   *  warning, never an error. */
  recordModelRefusal(input: ModelRefusalInput): Promise<boolean>;
}

interface ModelRefusalInput {
  readonly auth: AuthContext;
  readonly subscriptions: SubscriptionCredentials;
  readonly candidate: AccessProviderCandidate;
  readonly wireModelId: string;
  readonly refusal: ModelRefusal;
}

/** One candidate's listing and the live and ended refusals saved for its account lineage. */
interface ListedCandidate {
  readonly listed: AccessProviderCandidateModels;
  readonly refusals: SavedModelRefusals;
}

/** The inputs that belong to one listing call. */
interface ModelListingRequest {
  readonly signal?: AbortSignal;
  /** `cached-first` when absent. */
  readonly mode?: ModelDiscoveryMode;
  /** Reports each conclusive probe result of an `audit` listing; no other mode probes. */
  readonly onAccessAudit?: AccessAuditProgressListener;
  /** Scopes an `audit` listing to that one exact account and marks it manual: every current candidate of the account is probed again, and no other account is probed. */
  readonly recheckAccount?: AccessProviderAccountIdentity;
  /** The one exact account that a `fresh` listing confirms, such as the account that signs in. Every other account is
   *  listed as under `refresh`, so one that cannot list keeps its saved models and access results. `fresh` applies to
   *  every account when absent. */
  readonly freshAccount?: AccessProviderAccountIdentity;
  /** Scopes a `fresh` or `refresh` listing to these providers; every other provider reads as it does under
   *  `cached-first`. Every provider when absent. */
  readonly providerIds?: ReadonlySet<AccessProviderId>;
  /** The caller's launch authority. A provider whose listing runs a local process launches it only in this scope, so
   *  the process ends with the caller; without a scope that listing fails and its fallback applies. */
  readonly launcher?: LauncherScope;
}

/** One candidate account to list, captured once with the evidence saved for its exact account lineage. */
interface ListingCandidateContext {
  readonly definition: AccessProviderDefinition;
  readonly contribution: NonNullable<AccessProviderDefinition["dynamicCatalog"]>;
  readonly auth: AuthContext;
  readonly candidate: AccessProviderCandidate;
  readonly instance: CapturedSubscriptionCredential | undefined;
  readonly credential: RuntimeCredential;
  readonly lineage: string | undefined;
  readonly savedRows: readonly CatalogCanonicalRow[] | undefined;
  readonly signal: AbortSignal;
}

/** What the candidates that one listing call lists in the same mode share. */
interface ListingPass {
  readonly mode: ModelDiscoveryMode;
  readonly baselineForListing: ModelsDevBaselineForListing;
  readonly onAccessAudit: AccessAuditProgressListener | undefined;
  readonly recheckAccount: AccessProviderAccountIdentity | undefined;
  readonly launcher: LauncherScope | undefined;
}
/** `cached-first` reads saved evidence only. `fresh` (interactive) and `refresh`
 *  (owned) fetch the provider listing and record audit candidates, and probe
 *  nothing. When the fetch fails, `fresh` ignores the saved evidence and
 *  `refresh` keeps it. `audit` fetches no listing and probes what saved audits leave due
 *  and every refused candidate again;
 *  every other provider reads as it does under `cached-first`. */
export type ModelDiscoveryMode = "cached-first" | "refresh" | "fresh" | "audit";

export interface ModelListingClientOptions {
  readonly authDir: string;
  readonly classifySlot: CredentialSlotClassifier;
  readonly providers: AccessProviderSelection;
  readonly oauthPersistence?: OAuthPersistencePolicy;
  readonly modelAccess?: readonly ProviderModelAccessSnapshot[];
  readonly modelsClient?: ModelsClient;
  readonly captureSubscriptions?: () => SubscriptionCredentials;
  readonly captureCredentialLineages?: () => CredentialLineages;
  readonly settlementTimeoutMs?: number;
  readonly maxFetchConcurrency?: number;
  /** The latest discovery diagnostic recorded for each provider. A process
   *  shares one across the listing generations it replaces, so an unchanged
   *  condition records once per process, not once per generation. */
  readonly diagnosedDiscoveries?: Map<string, string>;
  /** The clock that decides whether a saved refusal still applies. */
  readonly now?: () => number;
}

function isDiscoveredListing(discovery: CatalogDiscovery | undefined): boolean {
  return discovery?.kind === "rows" || discovery?.kind === "decoded-rows" || discovery?.kind === "resolved-rows";
}

/** Whether the shared settlement deadline, not a caller, ended the signal. */
function settlementTimedOut(signal: AbortSignal): boolean {
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
}

export function createModelListingClient(options: ModelListingClientOptions): ModelListingClient {
  const captureSubscriptions: () => SubscriptionCredentials = options.captureSubscriptions
    ?? (() => new Map<string, readonly CapturedSubscriptionCredential[]>());
  const definitions = new Map(options.providers.definitions.map((definition) => [definition.id, definition]));
  const now = options.now ?? Date.now;
  const diagnosedDiscoveries = options.diagnosedDiscoveries ?? new Map<string, string>();
  /** A singleton account's lineage: its stored key's, or the endpoint identity of a provider that takes no key. */
  function singletonLineage(providerId: AccessProviderId, lineages: CredentialLineages): string | undefined {
    const auth = definitions.get(providerId)?.auth;
    return auth?.kind === "none" ? auth.lineage : lineages[providerId];
  }

  function capturedCredentialLineage(candidate: AccessProviderCandidate, auth: AuthContext, instance: CapturedSubscriptionCredential | undefined): string | undefined {
    return candidate.kind === "subscription" ? instance?.lineageId : singletonLineage(candidate.providerId, auth.credentialLineages);
  }

  function credentialIsCurrent(candidate: AccessProviderCandidate, auth: AuthContext, instance: CapturedSubscriptionCredential | undefined, effectiveCredential?: RuntimeCredential): boolean {
    const expected = capturedCredentialLineage(candidate, auth, instance);
    if (expected === undefined) {
      if (candidate.kind !== "subscription" || instance === undefined || effectiveCredential === undefined) return false;
      const currentCredential = captureSubscriptions().get(candidate.providerId)?.find((entry) => entry.instanceId === candidate.instanceId)?.credential;
      return currentCredential !== undefined && runtimeCredentialIdentity(currentCredential) === runtimeCredentialIdentity(effectiveCredential);
    }
    const current = candidate.kind === "subscription"
      ? captureSubscriptions().get(candidate.providerId)?.find((entry) => entry.instanceId === candidate.instanceId)?.lineageId
      : undefined;
    const liveLineages = options.captureCredentialLineages?.();
    const actual = candidate.kind === "subscription"
      ? current ?? "removed"
      : singletonLineage(candidate.providerId, liveLineages ?? auth.credentialLineages) ?? "removed";
    return actual === expected;
  }

  async function fetchSettled(
    definition: AccessProviderDefinition,
    instance: CapturedSubscriptionCredential | undefined,
    credential: RuntimeCredential,
    signal: AbortSignal,
    launcher: LauncherScope | undefined,
  ): Promise<AccessProviderCatalogFetchResult | undefined> {
    const timedOut: AccessProviderCatalogFetchResult = { discovery: { kind: "failed", reason: "timeout" }, credential };
    if (signal.aborted) {
      if (settlementTimedOut(signal)) return timedOut;
      throw signal.reason;
    }
    try {
      return await fetchProviderCatalog(definition, credential, instance, options, signal, launcher);
    } catch (error) {
      if (!settlementTimedOut(signal)) throw error;
      return timedOut;
    }
  }

  async function withProfile<T>(use: (profile: CatalogProfile) => T | Promise<T>): Promise<T> {
    const access = openExistingAuthProfileDirectory(options.authDir);
    try {
      return await use({ access, currentLineage: (account) => currentCredentialLineage(options.providers.definitions, options.authDir, options.classifySlot, account) });
    } finally {
      access.close();
    }
  }

  const evidence = createSavedListingEvidence({ withProfile, now });
  const readSaved = (account: AccessProviderAccountIdentity, lineage: string, limits: CatalogLimits) =>
    options.oauthPersistence === "access-only" ? Promise.resolve(undefined) : evidence.read({ account, lineage }, limits);

  async function recordModelRefusal(input: ModelRefusalInput): Promise<boolean> {
    const { candidate, wireModelId, refusal } = input;
    const instance = candidate.kind === "subscription" ? input.subscriptions.get(candidate.providerId)?.find(({ instanceId }) => instanceId === candidate.instanceId) : undefined;
    const lineage = capturedCredentialLineage(candidate, input.auth, instance);
    const limits = definitions.get(candidate.providerId)?.dynamicCatalog?.limits;
    if (lineage === undefined || limits === undefined || options.oauthPersistence === "access-only") return false;
    const saved = await evidence.recordRefusal({ account: accessProviderAccountIdentity(candidate), lineage }, wireModelId, refusal, limits);
    DebugLog.record({ type: "model.refusal.recorded", payload: {
      providerId: candidate.providerId, wireModelId, kind: refusal.kind, ...(refusal.kind === "extended-context" ? { contextLimit: refusal.contextLimit } : {}), saved,
    } });
    return saved;
  }

  /** Lists an audited account. Its models.dev candidates show at once, pending until the account's probe succeeds. A
   *  listing that extends the baseline serves the models it names at once, so its candidates are only the models.dev
   *  rows it does not name; its entry saves those listed rows, from which every later mode reads them. An `audit`
   *  pass probes what the saved audit leaves due and every refused candidate again (`runAccessAudit`). */
  async function listAuditedAccountModels(
    { definition, contribution, auth, candidate, instance, credential: capturedCredential, lineage, savedRows, signal }: ListingCandidateContext,
    probe: NonNullable<NonNullable<AccessProviderDefinition["dynamicCatalog"]>["probeAccess"]>,
    { mode, baselineForListing, onAccessAudit, recheckAccount, launcher }: ListingPass,
  ): Promise<AccessProviderCandidateModels> {
    const account = accessProviderAccountIdentity(candidate);
    const durableLineage = options.oauthPersistence === "access-only" ? undefined : lineage;
    const fallback = baselineForListing(contribution);
    const extendsBaseline = contribution.liveMembership === "extends-baseline";
    let listed = extendsBaseline && savedRows !== undefined ? reconcileSavedCatalogRows(savedRows, fallback, contribution).rows : [];
    let listedProvenance: "first-party" | "first-party-cached" = "first-party-cached";
    let candidates = accessCandidateRows(fallback.canonicalRows, listed);
    let joined: JoinedCatalogRows | undefined;
    // The rows the account's entry saves: the listing's own rows, or the candidates of an account whose fetch lists nothing it serves.
    const entryRows = () => extendsBaseline ? listed : candidates;
    const readAudit = async () => durableLineage === undefined ? undefined : readSavedAudit(withProfile, account, durableLineage, contribution.limits);
    let audit = await readAudit();
    const invalid = (): AccessProviderCandidateModels => ({ models: null, visibleModels: catalogRowsToModelMap([...listed, ...candidates], definition.defaultChatTransport), outcome: { kind: "unavailable", reason: "authentication-invalid" }, audit: { remaining: candidates.length, refused: 0 } });
    let discoveryFailure: ResolvedModelCatalog | undefined;
    let credential = capturedCredential;
    if (mode === "fresh" || mode === "refresh") {
      const fetched = await fetchSettled(definition, instance, credential, signal, launcher);
      if (fetched?.discovery.kind === "auth-invalid") {
        if (durableLineage !== undefined) {
          await withProfile((profile) => deleteProviderModelCatalog(profile, { account, lineage: durableLineage }, contribution.limits));
          evidence.forget({ account, lineage: durableLineage });
        }
        return invalid();
      }
      credential = fetched?.credential ?? credential;
      if (!credentialIsCurrent(candidate, auth, instance, credential)) return invalid();
      // An interactive listing states whether the account answered; an owned refresh keeps saved candidates through a failed listing.
      if (mode === "fresh" && contribution.fetch !== undefined && !isDiscoveredListing(fetched?.discovery)) {
        discoveryFailure = { kind: "unavailable", reason: "discovery-failed", discoveryReason: fetched?.discovery.kind === "failed" ? fetched.discovery.reason : "malformed" };
      }
      const decoded = extendsBaseline && fetched !== undefined ? decodeDiscoveryRows(fetched.discovery, contribution) : undefined;
      joined = decoded === undefined ? undefined : joinCatalogRows(decoded, fallback, contribution);
      if (joined !== undefined && joined.rows.length > 0) {
        listed = joined.rows;
        listedProvenance = "first-party";
        candidates = accessCandidateRows(fallback.canonicalRows, listed);
      }
      const saved = entryRows();
      if (discoveryFailure === undefined && durableLineage !== undefined && saved.length > 0
        && await withProfile((profile) => writeProviderModelCandidates(profile, { account, lineage: durableLineage }, saved, candidates.map((row) => row.modelId), contribution.limits))) {
        evidence.keepRows({ account, lineage: durableLineage }, saved);
        audit = await readAudit();
      }
    } else if (mode === "audit" && durableLineage !== undefined && (recheckAccount === undefined ? audit !== undefined : accessProviderAccountKey(recheckAccount) === accessProviderAccountKey(account))) {
      if (!credentialIsCurrent(candidate, auth, instance, credential)) return invalid();
      audit = await runAccessAudit({
        probe,
        probeInput: { credential, ...(instance === undefined ? {} : { instance }), ...(lineage === undefined ? {} : { lineage }), authDir: options.authDir, classifySlot: options.classifySlot, oauthPersistence: options.oauthPersistence ?? "profile", signal, ...(launcher === undefined ? {} : { launcher }) },
        account,
        lineage: durableLineage,
        limits: contribution.limits,
        inconclusiveEndsPass: contribution.inconclusiveEndsPass === true,
        withProfile,
        // A committed result can end a saved refusal, so every read after it, starting with the progress listing,
        // reads the entry again.
        onAccessAudit: async (progress) => {
          evidence.forget({ account, lineage: durableLineage });
          await onAccessAudit?.(progress);
        },
        audit,
        entryRows: entryRows(),
        candidates,
        manual: recheckAccount !== undefined,
      });
      signal.throwIfAborted();
    }
    const transferred = options.oauthPersistence === "access-only"
      ? options.modelAccess?.find((entry) => entry.lineage === lineage && accessProviderAccountKey(entry.account) === accessProviderAccountKey(account))
      : undefined;
    return assembleAuditedCatalog({ contribution, defaultChatTransport: definition.defaultChatTransport, fallback, listed, listedProvenance, candidates, audit, transferred, joined, discoveryFailure });
  }

  /** Lists one candidate with the evidence saved for its exact account lineage, which is read once. */
  async function resolveCandidate(
    definition: AccessProviderDefinition,
    auth: AuthContext,
    candidate: AccessProviderCandidate,
    instance: CapturedSubscriptionCredential | undefined,
    signal: AbortSignal,
    pass: ListingPass,
  ): Promise<ListedCandidate> {
    const credential = instance?.credential ?? singletonCredential(definition, auth);
    const contribution = definition.dynamicCatalog;
    if (!credential || !contribution) return { listed: { models: null }, refusals: {} };
    const lineage = capturedCredentialLineage(candidate, auth, instance);
    const reading = lineage === undefined ? Promise.resolve(undefined) : readSaved(accessProviderAccountIdentity(candidate), lineage, contribution.limits);
    // A fresh listing never reads saved rows, so its fetch starts before the saved read settles.
    const savedRows = pass.mode === "fresh" ? undefined : (await reading)?.rows;
    const context: ListingCandidateContext = { definition, contribution, auth, candidate, instance, credential, lineage, savedRows, signal };
    const listed = contribution.probeAccess !== undefined
      ? await listAuditedAccountModels(context, contribution.probeAccess, pass)
      : await listAccountModels(context, pass);
    // An audit that committed a result forgot the entry, so it is read again with the refusals that the audit left.
    const refusals = pass.mode === "audit" && lineage !== undefined ? readSaved(accessProviderAccountIdentity(candidate), lineage, contribution.limits) : reading;
    return { listed, refusals: (await refusals)?.refusals ?? {} };
  }

  async function listAccountModels(
    { definition, contribution, auth, candidate, instance, credential, lineage, savedRows, signal }: ListingCandidateContext,
    pass: ListingPass,
  ): Promise<AccessProviderCandidateModels> {
    const { mode, baselineForListing } = pass;
    const account = accessProviderAccountIdentity(candidate);
    if (mode === "cached-first" || mode === "audit") {
      const fallback = baselineForListing(contribution);
      const projection = { contribution, rows: fallback.rows };
      const reconciledSaved = savedRows === undefined
        ? undefined
        : reconcileSavedCatalogRows(
            savedRows,
            fallback,
            contribution,
          );
      const outcome = resolveModelCatalog({
        authenticated: true,
        live: { kind: "not-attempted" },
        contribution,
        canonicalFallback: fallback.canonicalRows,
        fallbackProvenance: fallback.provenance,
        cachedFirstParty: reconciledSaved?.rows,
        firstPartyProvenance: "first-party-cached",
      });
      // A provider with no first-party listing takes its whole catalog from
      // models.dev, so the document the process holds is its saved evidence.
      if (outcome.kind === "catalog" && (outcome.provenance === "first-party-cached" || contribution.fetch === undefined)) {
        const models = catalogRowsToModelMap(outcome.rows, definition.defaultChatTransport, projection);
        return {
          models,
          visibleModels: models,
          outcome,
        };
      }
      return {
        models: null,
        visibleModels: catalogRowsToModelMap(preferredCatalog(undefined, reconciledSaved?.rows, membershipFallback(contribution, fallback.canonicalRows)), definition.defaultChatTransport, projection),
        outcome: { kind: "unavailable", reason: "discovery-pending" },
      };
    }
    const fetched = await fetchSettled(definition, instance, credential, signal, pass.launcher);
    const decodedDiscovery = decodeDiscoveryRows(fetched?.discovery ?? { kind: "not-attempted" }, contribution);
    const fallback = baselineForListing(contribution);
    const projection = { contribution, rows: fallback.rows };
    const joinedDiscovery = decodedDiscovery === undefined ? undefined : joinCatalogRows(decodedDiscovery, fallback, contribution);
    const eligibleDiscovery: CatalogDiscovery = joinedDiscovery === undefined
      ? fetched?.discovery ?? { kind: "not-attempted" }
      : { kind: "resolved-rows", rows: joinedDiscovery.rows };
    const catalogInput = {
      authenticated: true,
      live: eligibleDiscovery,
      contribution,
    } as const;
    const discoveryCatalog = joinedDiscovery?.rows;
    const reconciledSaved = savedRows === undefined
      ? undefined
      : reconcileSavedCatalogRows(
          savedRows,
          fallback,
          contribution,
        );
    let outcome = resolveModelCatalog({
      ...catalogInput,
      canonicalFallback: fallback.canonicalRows,
      fallbackProvenance: fallback.provenance,
    });
    if (mode === "refresh" && reconciledSaved !== undefined && fetched?.discovery.kind !== "auth-invalid" && (outcome.kind !== "catalog" || outcome.provenance !== "first-party")) {
      outcome = resolveModelCatalog({
        authenticated: true,
        live: eligibleDiscovery,
        contribution,
        canonicalFallback: fallback.canonicalRows,
        fallbackProvenance: fallback.provenance,
        cachedFirstParty: reconciledSaved.rows,
        firstPartyProvenance: "first-party-cached",
      });
    }
    if (fetched) recordProviderCatalogFailure(definition.id, fetched.discovery, outcome);
    const effectiveCredential = fetched?.credential ?? credential;
    // A rejected credential and a lineup that the provider states empty both end the rows saved for the account.
    const savedRowsEnd = fetched?.discovery.kind === "auth-invalid" || (outcome.kind === "catalog" && outcome.rows.length === 0);
    if (savedRowsEnd && lineage !== undefined && options.oauthPersistence !== "access-only") {
      await withProfile((profile) => deleteProviderModelCatalog(profile, { account, lineage }, contribution.limits));
      evidence.forget({ account, lineage });
    }
    if (!credentialIsCurrent(candidate, auth, instance, effectiveCredential)) {
      return { models: null, outcome: { kind: "unavailable", reason: "authentication-invalid" } };
    }
    if (discoveryCatalog !== undefined && discoveryCatalog.length > 0 && lineage !== undefined && options.oauthPersistence !== "access-only"
      && await withProfile((profile) => writeProviderModelCatalog(profile, { account, lineage }, discoveryCatalog, contribution.limits))) {
      evidence.keepRows({ account, lineage }, discoveryCatalog);
    }
    if (outcome.kind !== "catalog") {
      return {
        models: null,
        visibleModels: catalogRowsToModelMap(preferredCatalog(discoveryCatalog, reconciledSaved?.rows, membershipFallback(contribution, fallback.canonicalRows)), definition.defaultChatTransport, projection),
        outcome,
        ...(joinedDiscovery === undefined ? {} : {
          diagnostics: {
            baselineGeneration: fallback.generation,
            unknownWireModelIds: joinedDiscovery.unknownWireModelIds,
            collisions: joinedDiscovery.collisions,
          },
        }),
      };
    }
    const models = catalogRowsToModelMap(outcome.rows, definition.defaultChatTransport, projection);
    return Object.freeze({
      models,
      visibleModels: models,
      outcome,
      ...(joinedDiscovery === undefined ? {} : {
        diagnostics: {
          baselineGeneration: fallback.generation,
          unknownWireModelIds: joinedDiscovery.unknownWireModelIds,
          collisions: joinedDiscovery.collisions,
        },
      }),
    });
  }

  async function getModelCatalogs(auth: AuthContext, request: ModelListingRequest = {}): Promise<AccessProviderModelCatalogs> {
    const mode = request.mode ?? "cached-first";
    const subscriptions = auth.subscriptionCredentials ?? captureSubscriptions();
    const configured = [...new Set([...options.providers.getConfigured(auth), ...subscriptions.keys()])];
    const tasks: Array<(signal: AbortSignal) => Promise<{ providerId: AccessProviderId; candidate?: AccessProviderCandidate; result: AccessProviderCandidateModels; refusals?: SavedModelRefusals }>> = [];
    const baselines: { readonly contribution: ModelCatalogContribution; readonly baseline: SharedModelsDevBaseline }[] = [];
    const baselineForListing: ModelsDevBaselineForListing = (contribution) => {
      const shared = baselines.find((entry) => sharesBaseline(entry.contribution, contribution));
      if (shared !== undefined) return shared.baseline;
      const baseline = modelsDevBaseline(contribution, options.modelsClient);
      baselines.push({ contribution, baseline });
      return baseline;
    };
    const scopedPass: ListingPass = { mode, baselineForListing, onAccessAudit: request.onAccessAudit, recheckAccount: request.recheckAccount, launcher: request.launcher };
    const savedPass: ListingPass = { ...scopedPass, mode: "cached-first" };
    const refreshPass: ListingPass = { ...scopedPass, mode: "refresh" };
    const freshKey = mode === "fresh" && request.freshAccount !== undefined ? accessProviderAccountKey(request.freshAccount) : undefined;
    const passFor = (candidate: AccessProviderCandidate): ListingPass => {
      if (request.providerIds !== undefined && !request.providerIds.has(candidate.providerId)) return savedPass;
      return freshKey === undefined || accessProviderAccountKey(candidate) === freshKey ? scopedPass : refreshPass;
    };
    for (const providerId of configured) {
      const custom = customProviderById(providerId);
      // An entry with no declared models lists its endpoint like any provider with a dynamic catalog.
      if (custom?.modelIds !== undefined) {
        const candidate: AccessProviderCandidate = { kind: "singleton", providerId, spendMode: options.providers.spendMode(providerId) };
        const models = declaredOfferings(custom.modelIds, definitions.get(providerId), options.modelsClient);
        tasks.push(async () => ({ providerId, candidate, result: { models } }));
        continue;
      }
      const definition = definitions.get(providerId);
      if (!definition) continue;
      const instances = subscriptions.get(providerId);
      if (instances && instances.length > 0) {
        for (const instance of instances) {
          const candidate: AccessProviderCandidate = { kind: "subscription", providerId, instanceId: instance.instanceId, spendMode: "included" };
          tasks.push(async (signal) => {
            const { listed, refusals } = await resolveCandidate(definition, auth, candidate, instance, signal, passFor(candidate));
            return { providerId, candidate, result: listed, refusals };
          });
        }
      } else {
        const candidate: AccessProviderCandidate = { kind: "singleton", providerId, spendMode: options.providers.spendMode(providerId) };
        tasks.push(async (signal) => {
          const { listed, refusals } = await resolveCandidate(definition, auth, candidate, undefined, signal, passFor(candidate));
          return { providerId, candidate, result: listed, refusals };
        });
      }
    }
    const settled = await settleTasks(tasks, request.signal, mode === "audit" ? undefined : options.settlementTimeoutMs ?? LISTING_SETTLEMENT_MS, options.maxFetchConcurrency ?? MAX_FETCH_CONCURRENCY);
    recordCatalogDiscoveryDiagnostics(diagnosedDiscoveries, settled.map(({ providerId, result }) => ({ providerId, diagnostics: result.diagnostics })));
    const byProvider = new Map<AccessProviderId, ReadonlySet<string>>();
    const byCandidate = new Map<string, AccessProviderCandidateCatalog>();
    const at = now();
    // Refusals apply after the shared metadata fill, so a narrowed window stays with its own account.
    for (const { providerId, candidate, result: filled, refusals } of completeRouteMetadata(settled)) {
      const result = refusals === undefined ? filled : withModelRefusals(filled, liveModelRefusals(refusals, at));
      if (result.models && result.models.size > 0) byProvider.set(providerId, new Set([...(byProvider.get(providerId) ?? []), ...result.models.keys()]));
      if (candidate) byCandidate.set(accessProviderAccountKey(candidate), { candidate, ...result });
    }
    return { providers: byProvider, candidates: byCandidate };
  }

  /** Resolves each model once across every account that offers it, then fills
   *  what a route's own provider and catalog left as defaults from that shared
   *  record. A provider that lists only model IDs thereby still carries the
   *  price, efforts, and limits another source states for the same model. What
   *  a provider states about its own route (`routeModelInfo`) applies after the
   *  fill, so it never describes the model on another route. */
  function completeRouteMetadata<Settled extends { readonly providerId: AccessProviderId; readonly candidate?: AccessProviderCandidate; readonly result: AccessProviderCandidateModels }>(
    settled: readonly Settled[],
  ): readonly Settled[] {
    const rank = ({ providerId, candidate }: Settled) => ({ spendMode: candidate?.spendMode ?? "aggregator" as const, rank: definitions.get(providerId)?.rank ?? Number.MAX_SAFE_INTEGER });
    const ordered = settled.toSorted((left, right) => compareAutomaticSelection(rank(left), rank(right)));
    const shared = sharedModelInfos(ordered.flatMap(({ result }) => [...(result.visibleModels ?? result.models ?? [])]));
    return settled.map((entry) => {
      const definition = definitions.get(entry.providerId);
      const provider = definition?.dynamicCatalog?.modelsDevCatalogIds[0] ?? entry.providerId;
      const fill = (catalog: ReadonlyMap<string, readonly CatalogModelOffering[]>) => {
        const filled = fillCatalogRouteModelInfos(catalog, shared, provider);
        const routeModelInfo = definition?.routeModelInfo;
        return routeModelInfo === undefined ? filled : new Map([...filled].map(([modelId, routes]) =>
          [modelId, Object.freeze(routes.map((route) => Object.freeze({ ...route, resolvedMetadata: routeModelInfo(modelId, route) })))] as const));
      };
      const models = entry.result.models === null ? null : fill(entry.result.models);
      const visibleModels = entry.result.visibleModels === entry.result.models ? models ?? undefined : entry.result.visibleModels && fill(entry.result.visibleModels);
      return { ...entry, result: { ...entry.result, models, ...(visibleModels === undefined ? {} : { visibleModels }) } };
    });
  }

  return { getModelCatalogs, recordModelRefusal };
}
