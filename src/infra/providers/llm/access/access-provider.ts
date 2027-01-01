import { Schema, type Redacted } from "effect";
import type { AuthContext, CapturedSubscriptionCredential, OAuthPersistencePolicy, ProviderConnection, RuntimeCredential, RuntimeOAuthCredential, SubscriptionCredentials } from "../../auth/auth-context.js";
import type { CredentialLineages, CredentialSlotClassifier } from "../../auth/store/auth-store-types.js";
import { credentialIdOf, type AccessProviderAccountIdentity, type CredentialProvider, type CredentialProviderCli, type CredentialStrategy, type ExternalAccount } from "../../auth/provider-account.js";
import type { ExternalUrlOpener } from "../../../substrate/output/notify/open-external-url.js";
import type { LauncherScope } from "../../../process-supervisor.js";
import type { CapacityWaitReason } from "../../../substrate/events/session-notice.js";
import type { CatalogDiscovery, ModelCatalogContribution } from "../catalog/model-catalog-resolution.js";
import type { CatalogJsonValue, CatalogModelOffering, OfferingTransport } from "../../catalog-model-offering.js";
import { offeringTransportFamily, type ModelFamily } from "../models/model-family.js";
import { canonicalModelId, type CatalogDataUse } from "../../model-id.js";
import type { ModelInfo } from "../models/models.js";
import { providerOptionsUnservableReason, type ProviderRequestOptions, type CacheRetentionPolicy } from "./provider-options.js";
/** Open provider identity. Installed membership belongs to the injected catalog. */
export type AccessProviderId = string;
export const AccessProviderIdSchema = Schema.NonEmptyString;

type AccessProviderSpendMode = "included" | "prepaid" | "automatic" | "direct_api" | "aggregator";
const SPEND_CLASS = { included: 0, prepaid: 1, automatic: 2, direct_api: 3, aggregator: 4 } satisfies { [Mode in AccessProviderSpendMode]: number };

/** The order automatic selection walks candidates in: cheapest spend class
 *  first, then provider rank. A subscription spend class always sorts before a
 *  metered one. Metadata merging reads routes in this same order. */
export function compareAutomaticSelection(
  left: { readonly spendMode: AccessProviderSpendMode; readonly rank: number },
  right: { readonly spendMode: AccessProviderSpendMode; readonly rank: number },
): number {
  return SPEND_CLASS[left.spendMode] - SPEND_CLASS[right.spendMode] || left.rank - right.rank;
}
export type AccessProviderCandidate =
  | ({ readonly spendMode: "included" | "prepaid" | "automatic" | "direct_api" } & Extract<AccessProviderAccountIdentity, { readonly kind: "subscription" }>)
  | ({ readonly spendMode: "direct_api" | "aggregator" } & Extract<AccessProviderAccountIdentity, { readonly kind: "singleton" }>);

export type AccessProviderCatalogProvenance = "live" | "last-known-good" | "bundled" | "static";
export const AccessProviderCatalogProvenanceSchema = Schema.Union([
  Schema.Literal("live"), Schema.Literal("last-known-good"), Schema.Literal("bundled"), Schema.Literal("static"),
]);

export interface AccessProviderCandidateAttribution {
  readonly candidate: AccessProviderCandidate;
  readonly wireModelId: string;
  readonly dataUse: CatalogDataUse;
  readonly routeKind?: "free";
  readonly catalogProvenance?: AccessProviderCatalogProvenance;
  readonly catalogMetadata?: CatalogJsonValue;
  readonly resolvedModelMetadata?: ModelInfo;
  readonly transport?: OfferingTransport;
  readonly eligibilityProfileId?: string;
  readonly eligibilityRevision?: number;
}

/** One candidate that a request walk passed before another one served the request: why it could not serve, and until
 *  when, for a spent limit whose reset the provider stated or a rate limit. */
export interface PassedRoute {
  readonly candidate: AccessProviderCandidate;
  readonly reason: CapacityWaitReason;
  readonly untilMs?: number;
}

/** The route that served one request, as its walk reports it after the answer (`onServed` of a model request run). */
export interface ServedRequest {
  readonly model: string;
  readonly attribution: AccessProviderCandidateAttribution;
  /** The serving subscription account as a person reads it. Absent for a provider's single key. */
  readonly accountLabel?: string;
  readonly passed: readonly PassedRoute[];
  /** When the walk chose the route, so that a slow answer cannot pass for news about a later choice. */
  readonly chosenAtMs: number;
}

export const AccessProviderCandidateSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("subscription"), providerId: AccessProviderIdSchema, instanceId: Schema.NonEmptyString, spendMode: Schema.Literals(["included", "prepaid", "automatic", "direct_api"]) }),
  Schema.Struct({ kind: Schema.Literal("singleton"), providerId: AccessProviderIdSchema, spendMode: Schema.Literals(["direct_api", "aggregator"]) }),
]);

export function accessProviderCandidateKey(candidate: AccessProviderCandidate): string {
  return JSON.stringify([candidate.kind, candidate.providerId, candidate.kind === "subscription" ? candidate.instanceId : null, candidate.spendMode]);
}

/** Canonical account identity for catalogs, credentials, and eligibility shared by all spend modes. */
export function accessProviderAccountIdentity(candidate: AccessProviderCandidate): AccessProviderAccountIdentity {
  return candidate.kind === "subscription"
    ? { kind: "subscription", providerId: candidate.providerId, instanceId: candidate.instanceId }
    : { kind: "singleton", providerId: candidate.providerId };
}


export function candidateProviderId(candidate: AccessProviderCandidate): AccessProviderId {
  return candidate.providerId;
}

export interface OAuthLoginPrompt {
  readonly message: string;
  readonly placeholder?: string;
  readonly allowEmpty?: boolean;
}

/** The ports every OAuth login draws on. The client supplies them per attempt:
 *  the browser its placement allows and the abort signal of the one
 *  outstanding flow. */
interface OAuthLoginPorts {
  /** Opens a page in a browser on the machine that runs the login. Absent
   *  when the person started the login from a client that can be on another
   *  machine, such as the phone: that client opens the reported page itself,
   *  and nothing opens a page on this machine. */
  readonly openBrowser?: ExternalUrlOpener;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
  /** The credential being reconnected, so a flow keeps what the account
   *  answered before (an enterprise domain) instead of asking again. */
  readonly previous?: RuntimeOAuthCredential;
}

export interface DeviceCodeLoginPorts extends OAuthLoginPorts {
  readonly onUserCode?: (instructions: { readonly userCode?: string; readonly url: string }) => void;
  /** Answers a question the flow asks before it starts. Absent, the flow uses
   *  its default answer. */
  readonly onPrompt?: (prompt: OAuthLoginPrompt) => Promise<string>;
}

export interface BrowserLoginPorts extends OAuthLoginPorts {
  readonly onAuthorizeUrl?: (instructions: { readonly url: string }) => void;
  /** What the person pastes: an authorization code, a redirect URL, or a
   *  login token (`PastedLoginToken`), raced against the callback the browser
   *  delivers. A flow asks again after it refused a token, and then `refusal`
   *  says why, for the client to show beside the field. */
  readonly onManualCodeInput?: (refusal?: string) => Promise<Redacted.Redacted<string>>;
  readonly loginHint?: string;
}

/** What a completed OAuth flow yields: the account identity as the provider
 *  names it, and the credential still redacted. The auth store serializes it
 *  at its own boundary. */
export interface OAuthLoginResult {
  readonly identity?: string;
  readonly credential: RuntimeOAuthCredential;
}

/** A long-lived token of the provider that a person can paste where a browser login asks for its code. */
export interface PastedLoginToken {
  /** The start of every such token, and of no code, so a client can hide the token as the person enters it. */
  readonly prefix: string;
  /** The sentence that offers the token, which every client shows beside the field. */
  readonly hint: string;
}

/** The flow discriminant states what a client must show, a device code or an
 *  authorize URL, and selects the ports the flow receives. */
type AccessProviderOAuthLogin =
  | { readonly flow: "device-code"; readonly start: (ports: DeviceCodeLoginPorts) => Promise<OAuthLoginResult> }
  | { readonly flow: "browser"; readonly start: (ports: BrowserLoginPorts) => Promise<OAuthLoginResult> };

/** The routes an account's captured billing classification permits, before admission checks. */
function accountSpendModes(account: { readonly billing?: "metered" }, paidModes: readonly ("prepaid" | "automatic")[]): readonly Extract<AccessProviderCandidate, { readonly kind: "subscription" }>["spendMode"][] {
  return account.billing === "metered" ? ["direct_api"] : ["included", ...paidModes];
}

/** The ports an external login draws on: a browser flow's, and the launch
 *  authority that runs the program. When `openBrowser` is present, the
 *  program opens the browser, itself or through `openBrowser`, and when it
 *  is absent nothing opens one on this machine, so
 *  `onAuthorizeUrl` reports the URL that the program prints, and
 *  `onManualCodeInput` supplies a code the person pastes. */
export interface ExternalLoginPorts extends BrowserLoginPorts {
  readonly launcher: LauncherScope;
  /** Automatic recovery defers renewal until the runtime settles this exact question's complete login flow. */
  readonly loginQuestionId?: string;
}

export type LoginWaitAnswer = "renewed" | "declined";

/** A process-local refusal episode. Paths stay inside the runtime; clients receive only the opaque id and display data. */
export interface ExternalLoginQuestion {
  readonly id: string;
  readonly authDir: string;
  readonly account: ExternalAccount;
  readonly phase: "asking" | "logging-in";
}

/** What keeps one account of an external login from serving, with the step that repairs it in `message`. */
export type ExternalLoginProblem =
  /** The provider refused the account's login at its last request. */
  | { readonly kind: "login-rejected"; readonly accountId: string; readonly message: string }
  /** The program exited while it served a request of the account. */
  | { readonly kind: "program-exited"; readonly accountId: string; readonly message: string }
  /** The program could not start for a request of the account: it is missing or cannot run on this machine. */
  | { readonly kind: "program-cannot-start"; readonly accountId: string; readonly message: string };

/** A login that another program owns: the program runs the OAuth flow,
 *  stores the token, and refreshes it. Flywheel finds the program's accounts
 *  and runs the program's own login and logout commands. It never reads,
 *  stores, or sends a token of such a login, except a `tokenLogin` that the
 *  person gives to it.
 *  The program's own login outside Flywheel is never one. */
interface AccessProviderExternalLogin {
  /** The program as a person reads it: the product name of the vendor CLI that owns the login. Each client names it
   *  when it says what a logout leaves in place. */
  readonly program: string;
  /** The problems of the auth profile in `authDir`, with no launch: a program that is missing or that this
   *  process found unable to serve, and each account whose last request in this process failed for its login or
   *  for its program. A later response of the account, or a new login, clears its problem. */
  readonly problems: (authDir: string) => readonly ExternalLoginProblem[];
  /** Calls `listener` when `accounts` or `problems` can answer differently, because this process observed
   *  something that no file shows. Returns the unsubscribe. */
  readonly observe: (listener: () => void) => () => void;
  /** Joins this account's refusal, or renews immediately if it cleared. Abort rejects with signal.reason and removes only this waiter. */
  readonly awaitLogin: (authDir: string, accountId: string, signal: AbortSignal) => Promise<LoginWaitAnswer>;
  /** Active refusal episodes, including a claimed login. Declined episodes remain private until real recovery. */
  readonly loginQuestions: () => readonly ExternalLoginQuestion[];
  /** Claims only the exact asking episode, once. Renewed starts login; declined ends its waits. Stale answers return undefined. */
  readonly answerLogin: (questionId: string, answer: LoginWaitAnswer) => ExternalLoginQuestion | undefined;
  /** Settles only the exact claimed logging-in episode after the complete runtime login flow. Stale settlements do nothing. */
  readonly settleLogin: (questionId: string, answer: LoginWaitAnswer) => void;
  /** Runs the program's login. With `account`, the account logs in again in
   *  its own place; without it, the login adds an account. Resolves with the
   *  account that the program then holds, and rejects when the program holds
   *  none. */
  readonly login: (authDir: string, ports: ExternalLoginPorts, account?: ExternalAccount) => Promise<ExternalAccount>;
  /** Disconnects the account from the auth profile in `authDir` through provider-owned behavior: every place of the
   *  profile that holds `accountId` ends, and the program forgets what it observed about each login that ended. An
   *  account that the profile no longer holds is already gone. */
  readonly logout: (authDir: string, accountId: string, ports: { readonly launcher: LauncherScope; readonly signal?: AbortSignal }) => Promise<void>;
  /** Ends every login that the program keeps inside the auth profile directory `authDir`, before Flywheel removes
   *  that directory with the profile. The program keeps each token in its own store, such as the macOS keychain,
   *  so removing the directory alone would leave a token that no surface can show or end. Rejects after it tried
   *  every login when one of them did not end. */
  readonly logoutProfile: (authDir: string, ports: { readonly launcher: LauncherScope }) => Promise<void>;
  /** A login that the person made with the program itself as a long-lived token. The person can paste it where
   *  `login` asks for a code, which keeps it as an account of the profile (`ExternalAccount.token`). For a headless
   *  run on a machine that has no login of the program, a headless auth snapshot carries one or more such tokens, each
   *  its own account of the run. Only the program receives a token. Absent, `login` takes no token and a snapshot
   *  carries nothing for the provider. */
  readonly tokenLogin?: ExternalTokenLogin;
}

/** How a provider takes a token login (`AccessProviderExternalLogin.tokenLogin`). */
export interface ExternalTokenLogin extends PastedLoginToken {
  /** The host environment variable from which `flywheel headless snapshot-auth` reads the tokens, one per line. */
  readonly hostVariable: string;
  /** A headless run's account as a person reads it. The program states no account for a token. */
  readonly identity: string;
  /** Makes a new private directory in which the program keeps its state for the token whose fingerprint is
   *  `fingerprint`. The directory holds no token, and the run removes it when it ends. */
  readonly configDir: (fingerprint: string) => string;
}

interface AccessProviderOAuthStrategy extends Extract<CredentialStrategy, { readonly kind: "oauth" }> {
  readonly statusRank: number;
  /** Rotates `credential` now, whatever its remaining lifetime, and returns the new credential without persisting
   *  it: the caller persists it through the profile's compare-and-set. A provider declares this only when its
   *  refresh token serves this rotation and nothing else, so an access-only copy of the credential, such as a
   *  headless auth snapshot, carries no refresh token for it. Rejects when the provider refuses the rotation. */
  readonly refresh?: (credential: RuntimeOAuthCredential, signal?: AbortSignal) => Promise<RuntimeOAuthCredential>;
}

type AccessProviderAuthStrategy =
  | (Extract<CredentialStrategy, { readonly kind: "api_key" }> & {
    readonly statusRank: number;
    /** A key format the provider owns. A login that receives a key carrying another
     *  provider's prefix is refused before it is stored, because the store would
     *  report success and then serve no models. */
    readonly keyPrefix?: { readonly prefix: string; readonly description: string };
    /** Checks a key that a login or a reconnect is about to store, for a provider whose keys can be valid and still
     *  not belong to what Flywheel connects. It rejects with an error that names the cause for the person, and the
     *  login then stores nothing. */
    readonly checkKey?: (key: Redacted.Redacted<string>) => Promise<void>;
    /** Finds the provider project of a key that is being added, for a provider that addresses every request to the
     *  key's project. The login saves the project with the key. It throws an error that names the cause for the
     *  person, such as a key that the provider rejects, and the login then stores nothing. */
    readonly discoverProject?: (key: Redacted.Redacted<string>) => Promise<string>;
  })
  | (Extract<CredentialStrategy, { readonly kind: "none" }> & { readonly statusRank: number })
  | (AccessProviderOAuthStrategy & AccessProviderOAuthLogin)
  | (Extract<CredentialStrategy, { readonly kind: "external" }> & { readonly statusRank: number } & AccessProviderExternalLogin);

/** A definition whose login another program owns. */
export type ExternalLoginDefinition = AccessProviderDefinition & { readonly auth: { readonly kind: "external" } };

/** One immutable user eligibility revision captured for a provider-chain plan. */
export interface AccessProviderModelEligibility {
  /** Canonical identities in this immutable exact-account catalog revision. Planning still decides reachability. */
  readonly modelIds: ReadonlySet<string>;
  /** The connected providers that refused the credential of an account, which serve it again only after a reconnect. */
  readonly refusedProviders: ReadonlySet<AccessProviderId>;
  readonly profileId?: string;
  readonly revision?: number;
  readonly modelUnavailableReason: (provider: AccessProviderId, model: string) => string | undefined;
  readonly candidateModelUnavailableReason: (candidate: AccessProviderCandidate, model: string) => string | undefined;
  /** The offerings that `candidate` serves `model` through, in the order the chain tries them. */
  readonly candidateOfferings: (candidate: AccessProviderCandidate, model: string, allowTrainingRoutes: boolean) => readonly AccessProviderCandidateAttribution[];
  /** Whether no account can serve a request yet because a configured account's model access is still being checked. */
  readonly accessPending: (allowTrainingRoutes?: boolean) => boolean;
}

export interface AccessProviderCatalogFetchInput {
  /** The credential the listing is fetched with: the subscription instance's
   *  own, or the singleton key. */
  readonly credential: RuntimeCredential;
  /** The subscription instance the candidate is, when it is one. A fetch that
   *  rotates its token replaces this instance's stored credential. */
  readonly instance?: CapturedSubscriptionCredential;
  readonly authDir: string;
  /** Classifies every credential in the profile when a token rotation persists the whole store. */
  readonly classifySlot: CredentialSlotClassifier;
  readonly oauthPersistence: OAuthPersistencePolicy;
  readonly signal: AbortSignal;
  /** The listing caller's launch authority, for a fetch that runs a local process. Absent when the caller holds
   *  none; such a fetch then reports a failed discovery. */
  readonly launcher?: LauncherScope;
}

export interface AccessProviderCatalogFetchResult {
  readonly discovery: CatalogDiscovery;
  /** The credential the listing settled on: the input credential, or the
   *  rotated one when the fetch refreshed a token. */
  readonly credential: RuntimeCredential;
}

/** A provider's dynamic model discovery: the one fetch that reaches the
 *  provider, plus the contribution that extracts, canonicalizes, limits, and
 *  falls back. A provider with no first-party listing omits the fetch; its
 *  catalog is its models.dev rows, which the process always holds. */
type AccessProviderDynamicCatalog = ModelCatalogContribution & {
  readonly fetch?: (input: AccessProviderCatalogFetchInput) => Promise<AccessProviderCatalogFetchResult>;
} & (
  | { readonly probeAccess?: undefined; readonly liveMembership?: undefined; readonly inconclusiveEndsPass?: undefined }
  | {
    /** Marks an account whose usable models.dev rows are access candidates. The listing audits each candidate through
     *  this one probe and persists every conclusive result; a candidate serves only after its probe completed. */
    readonly probeAccess: (input: AccessProviderAccessProbeInput) => Promise<AccessProviderAccessOutcome>;
    /** An audited catalog offers models.dev rows as access candidates, so its own listing is never its whole lineup. */
    readonly membership?: undefined;
    /** What the fetch states. Absent, the fetch only validates the credential, and every candidate waits for its
     *  probe. `extends-baseline` is for a listing that states only part of what the login serves: the listed models
     *  serve at once, and only the models.dev rows that the listing does not name wait for their probe (PI-MODEL-065).
     *  Only an audited catalog can declare it, so no models.dev row joins a listing without a completed probe. */
    readonly liveMembership?: "extends-baseline";
    /** Set for a probe whose inconclusive answers speak for the whole account, such as a spent allowance or a login
     *  that fails, and whose each probe is costly, such as an engine launch. The first inconclusive probe then ends
     *  the audit pass, and the models after it stay due for the next pass. Absent, the pass probes every due model. */
    readonly inconclusiveEndsPass?: true;
  }
);

/** `completed` admits the model, `refused` hides it, and `inconclusive`
 *  leaves the model as it was. Only a conclusive outcome is persisted. */
export type AccessProviderAccessOutcome = "completed" | "refused" | "inconclusive";

export interface AccessProviderAccessProbeInput extends AccessProviderCatalogFetchInput {
  readonly wireModelId: string;
  /** The credential lineage of the checked account, when it has one. A probe that saves a fact about the
   *  credential saves it only while this lineage is current. */
  readonly lineage?: string;
}

/** A provider's numeric settings for one profile, keyed by the declared
 *  setting key, with declared defaults filled in. */
export interface ProviderSettingValues {
  readonly [key: string]: number;
}

/** How usage views read this provider's metrics. */
interface AccessProviderUsage {
  /** A metric that is provider detail most readers never need; both clients
   *  hide it until asked. */
  readonly metricDetail?: (metricKey: string) => boolean;
  /** Flywheel's own cap on the provider's allowance metric, read from the
   *  provider's settings for the profile; undefined when no cap applies. */
  readonly allowanceCap?: (settings: ProviderSettingValues) => number | undefined;
  /** The metric of the window whose included quota expires at its reset,
   *  for a provider whose accounts reset it at different moments. Included
   *  use spends the account that resets it soonest first (PI-MODEL-058). */
  readonly expiringWindow?: string;
  /** Whether the plan that a usage reading of an account names is a free plan. A free-plan account never rotates
   *  (PI-MODEL-038). Absent, every account of the provider counts as paid. */
  readonly freePlan?: (reading: SubscriptionPlanReading) => boolean;
}

/** The plan and tier that a provider's usage reading names for one account. */
export interface SubscriptionPlanReading {
  readonly plan?: string;
  readonly tier?: string;
}

interface AccessProviderDefinitionBase {
  readonly id: AccessProviderId;
  readonly displayName: string;
  readonly shortName: string;
  readonly billingUrl?: string;
  readonly rank: number;
  /** Chat transport for first-party rows that predate their models.dev metadata. */
  readonly defaultChatTransport?: OfferingTransport;
  /** Configurable cache policies accepted by this provider's request protocol.
   *  Individual models can still refuse a policy at the provider boundary. */
  readonly cacheRetentionPolicies?: readonly CacheRetentionPolicy[];
  readonly configHints: readonly string[];
  readonly cli: CredentialProviderCli;
  readonly catalogId: string | undefined;
  /** The hosts that this provider's requests reach, for a caller that must
   *  allow them through a network allowlist. A provider that declares none
   *  has hosts that no such caller knows. */
  readonly apiHosts?: readonly string[];
  readonly dynamicCatalog?: AccessProviderDynamicCatalog;
  readonly auth: AccessProviderAuthStrategy;
  /** Configured providers use this predicate to keep their user-authored static membership. */
  readonly staticModelUnavailableReason?: (model: string) => string | undefined;
  /** The facts of one listed route as this provider serves it, when they differ from the metadata that its listing and
   *  models.dev give. The listing applies it last and never saves its result, so it also describes saved rows, and
   *  every label, role, and request reads the same facts. */
  readonly routeModelInfo?: (modelId: string, route: CatalogModelOffering) => ModelInfo | undefined;
  readonly usage?: AccessProviderUsage;
}

/** Whether a request may move between the accounts of one provider. Absent, it moves in account order when an account
 *  cannot serve (PI-MODEL-058). `never` is for a provider whose terms forbid that move (PI-MODEL-094): each request
 *  captures one account of the provider, and when that account cannot serve, the request moves to another provider.
 *  The captured account is the one that `preferredAccount` names for the request's chat tree, when the request can use
 *  it, else the first usable account in account order. */
type AccessProviderAccountRotation =
  | { readonly accountRotation?: undefined; readonly preferredAccount?: undefined }
  | {
    readonly accountRotation: "never";
    /** The account (`instanceId`) that the chat tree rooted at `treeRootSessionId` already uses, from the provider's
     *  own live state, such as the engine process that serves the tree; undefined when the tree uses none. Read at
     *  each request's candidate capture, so it returns at once and never fails. */
    readonly preferredAccount?: (treeRootSessionId: string) => string | undefined;
  };

/** A subscription declares each rollover mode its adapter supports. An omitted list offers no paid rollover. */
export type AccessProviderDefinition = AccessProviderDefinitionBase & AccessProviderAccountRotation & (
  | { readonly billing: "subscription"; readonly spendMode?: never; readonly paidModes?: readonly ("prepaid" | "automatic")[] }
  | { readonly billing: "metered"; readonly spendMode: "direct_api" | "aggregator" }
);

/** Whether the account holds a usable credential for this provider, or the provider takes none. A
 *  subscription provider's API-key accounts are captured as instances, not as
 *  an account state, so they never configure a singleton candidate. */
/** `lineages` with the lineage of each provider that takes no credential. Such a provider has no stored entry, so its
 *  definition is the only source of the identity that serving and usage attribution record. */
export function withKeylessLineages(definitions: readonly AccessProviderDefinition[], lineages: CredentialLineages): CredentialLineages {
  const keyless = definitions.flatMap(({ id, auth }) => auth.kind === "none" ? [[id, auth.lineage] as const] : []);
  return keyless.length === 0 ? lineages : Object.freeze({ ...lineages, ...Object.fromEntries(keyless) });
}

function isProviderConfigured(definition: Pick<AccessProviderDefinition, "id" | "auth">, auth: AuthContext): boolean {
  return definition.auth.kind === "none" || auth.providers.has(credentialIdOf(definition));
}

/** Reason to refuse `key` for `providerId`, or undefined to accept.
 *
 *  Refuses only on positive evidence of mis-slotting: the key carries another
 *  installed provider's prefix. A key that matches no known prefix is always
 *  accepted, so a new key format never locks a user out, and a provider that
 *  owns no prefix (a [custom_providers] entry, a web provider) accepts any
 *  format. The longest prefix wins, so a specific prefix claims its keys
 *  before a broad one does. */
export function apiKeyRejectionReason(definitions: readonly AccessProviderDefinition[], providerId: string, key: string): string | undefined {
  const owners = definitions.flatMap((definition) => definition.auth.kind === "api_key" && definition.auth.keyPrefix ? [{ definition, ...definition.auth.keyPrefix }] : []);
  const target = owners.find((owner) => owner.definition.id === providerId);
  if (target === undefined) return undefined;
  const match = owners.filter((owner) => key.startsWith(owner.prefix)).toSorted((a, b) => b.prefix.length - a.prefix.length)[0];
  if (match === undefined || match.definition.id === providerId) return undefined;
  return `This looks like ${match.description} ("${match.prefix}..."). Use the ${match.definition.displayName} provider for it, or enter a key for ${target.definition.displayName}.`;
}

export interface AdmittedFailoverPlan {
  readonly kind: "admitted";
  readonly connectionId: string;
  readonly model: string;
  readonly family: ModelFamily;
  readonly candidates: readonly AccessProviderCandidate[];
  readonly candidateAttributions: readonly AccessProviderCandidateAttribution[];
}

/** What a plan that admits no candidate lacks: any model provider at all, a
 *  provider that offers the model, or a finished check of the account's model
 *  access. Each needs a different remedy: setting up a provider, choosing
 *  another model, or trying again in a moment. */
export type ModelUnavailableMissing = "provider" | "offering" | "access";

export type FailoverPlan =
  | AdmittedFailoverPlan
  | { readonly kind: "unavailable"; readonly connectionId: string; readonly model: string; readonly reason: string; readonly missing: ModelUnavailableMissing };

/** Whether this exact offering includes Fast, regardless of its current availability. */
export function offersFast(attribution: AccessProviderCandidateAttribution): boolean {
  return attribution.resolvedModelMetadata?.fast !== undefined;
}

/** Fast restricts the eligible plan before account selection and spend admission. With no matching offer the
 *  request keeps its standard plan, including any explicit service tier (PI-MODEL-107). */
export function fastProviderPlan(plan: AdmittedFailoverPlan, options?: ProviderRequestOptions): AdmittedFailoverPlan | undefined {
  const candidateAttributions = plan.candidateAttributions.filter((attribution) =>
    offersFast(attribution) && providerOptionsUnservableReason(attribution.candidate.providerId, plan.family, options) === undefined);
  if (candidateAttributions.length === 0) return undefined;
  if (candidateAttributions.length === plan.candidateAttributions.length) return plan;
  return Object.freeze({ ...plan, ...planCandidates(candidateAttributions) });
}

function planCandidates(candidateAttributions: readonly AccessProviderCandidateAttribution[]) {
  return {
    candidates: Object.freeze([...new Map(candidateAttributions.map(({ candidate }) => [accessProviderCandidateKey(candidate), candidate])).values()]),
    candidateAttributions: Object.freeze(candidateAttributions),
  };
}

export interface AccessProviderSelection {
  readonly definitions: readonly AccessProviderDefinition[];
  readonly getConfigured: (auth: AuthContext) => AccessProviderId[];
  readonly displayName: (id: AccessProviderId) => string;
  readonly shortName: (id: AccessProviderId) => string;
  readonly billing: (id: AccessProviderId) => CredentialProvider["billing"];
  readonly billingUrl: (id: AccessProviderId) => string | undefined;
  /** models.dev source for provider-specific model metadata. */
  readonly catalogId: (id: AccessProviderId) => string | undefined;
  readonly spendMode: (id: AccessProviderId) => "direct_api" | "aggregator";
  /** Every connected account of `connection` in each spend mode it supports, in automatic order. It says nothing about
   *  a model: `plan` keeps the candidates whose catalog offers one, and an image route serves without a catalog. */
  readonly candidates: (connection: ProviderConnection) => readonly AccessProviderCandidate[];
  readonly plan: (model: string, connection: ProviderConnection, eligibility?: AccessProviderModelEligibility, allowTrainingRoutes?: boolean) => FailoverPlan;
}


/** Binds pure provider selection to one immutable enabled definition population. */
export function createAccessProviderSelection(installed: readonly AccessProviderDefinition[]): AccessProviderSelection {
  const accessProviderDefinitions = Object.freeze([...installed]);
  const ids = new Set<AccessProviderId>();
  for (const definition of accessProviderDefinitions) {
    if (ids.has(definition.id)) throw new Error(`Duplicate access provider definition: ${definition.id}`);
    ids.add(definition.id);
  }

  function providerDefinitions(): readonly AccessProviderDefinition[] {
    return accessProviderDefinitions;
  }

/** Automatic-selection order derives from provider billing and rank. */
function orderedDefinitions(): AccessProviderDefinition[] {
  return [...providerDefinitions()]
    .sort((a, b) => Number(a.billing === "metered") - Number(b.billing === "metered") || a.rank - b.rank);
}

function definitionForProvider(id: AccessProviderId): AccessProviderDefinition {
  const definition = providerDefinitions().find((entry) => entry.id === id);
  if (!definition) throw new Error(`Missing access provider definition: ${id}`);
  return definition;
}



function getConfiguredAccessProviders(auth: AuthContext): AccessProviderId[] {
  return orderedDefinitions()
    .filter((definition) => isProviderConfigured(definition, auth))
    .map((definition) => definition.id);
}

function accessProviderDisplayName(id: AccessProviderId): string {
  return providerDefinitions().find((d) => d.id === id)?.displayName ?? id;
}

function accessProviderShortName(id: AccessProviderId): string {
  return providerDefinitions().find((d) => d.id === id)?.shortName ?? id;
}

function accessProviderBilling(id: AccessProviderId): CredentialProvider["billing"] {
  return definitionForProvider(id).billing;
}

function accessProviderBillingUrl(id: AccessProviderId): string | undefined {
  return providerDefinitions().find((definition) => definition.id === id)?.billingUrl;
}

function accessProviderSpendMode(id: AccessProviderId): "direct_api" | "aggregator" {
  const definition = definitionForProvider(id);
  if (definition.billing !== "metered") throw new Error(`Subscription provider has no singleton spend mode: ${id}`);
  return definition.spendMode;
}

/** Resolves the provider's explicit pricing catalog or its declared models.dev source. */
function providerCatalogId(id: AccessProviderId): string | undefined {
  const definition = definitionForProvider(id);
  return definition.catalogId ?? definition.dynamicCatalog?.modelsDevCatalogIds[0];
}

/** A model id may carry a context-window suffix (`gpt-5.4[large]`), which names
 *  a runtime variant rather than a model any provider serves. */
const CONTEXT_SUFFIX_RE = /\[\w+\]$/;


/** Why the capture cannot build `provider`, or undefined when it can. */
function missingSubscriptionCredentialReason(provider: AccessProviderId, credentials: SubscriptionCredentials): string | undefined {
  const definition = definitionForProvider(provider);
  if (definition.billing !== "subscription" || (credentials.get(provider)?.length ?? 0) > 0) return undefined;
  return `${definition.displayName} is logged in but its credentials were not captured. Run: ${definition.configHints[0]}.`;
}

function candidatesForProvider(provider: AccessProviderId, connection: ProviderConnection): AccessProviderCandidate[] {
  const definition = definitionForProvider(provider);
  if (definition.billing === "metered") return [{ kind: "singleton", providerId: provider, spendMode: definition.spendMode }];
  const accounts = connection.subscriptionCredentials.get(provider) ?? [];
  return accounts.flatMap((account) =>
    accountSpendModes(account, definition.paidModes ?? []).map((spendMode) => ({ kind: "subscription" as const, providerId: provider, instanceId: account.instanceId, spendMode })),
  );
}

function connectedCandidates(connection: ProviderConnection): readonly AccessProviderCandidate[] {
  return configuredDefinitions(connection)
    .filter((definition) => missingSubscriptionCredentialReason(definition.id, connection.subscriptionCredentials) === undefined)
    .flatMap((definition) => candidatesForProvider(definition.id, connection).map((candidate) => ({ candidate, rank: definition.rank })))
    .sort((left, right) => compareAutomaticSelection({ spendMode: left.candidate.spendMode, rank: left.rank }, { spendMode: right.candidate.spendMode, rank: right.rank }))
    .map(({ candidate }) => candidate);
}

function configuredDefinitions(connection: ProviderConnection): readonly AccessProviderDefinition[] {
  return providerDefinitions().filter((definition) =>
    isProviderConfigured(definition, connection.auth)
    || (connection.subscriptionCredentials.get(definition.id)?.length ?? 0) > 0
  );
}

/** Plans the candidate chain for `model` on one captured connection. Pure: it
 *  reads no credential file, no model cache and no provider, so the same plan
 *  serves a preflight check and the client build that follows it. */
function planProviderChain(model: string, connection: ProviderConnection, eligibility?: AccessProviderModelEligibility, allowTrainingRoutes = false): FailoverPlan {
  const normalized = canonicalModelId(model.replace(CONTEXT_SUFFIX_RE, ""));
  const missing: ModelUnavailableMissing = configuredDefinitions(connection).length === 0 ? "provider" : eligibility?.accessPending(allowTrainingRoutes) === true ? "access" : "offering";
  const unavailable = (reason: string): FailoverPlan =>
    Object.freeze({ kind: "unavailable" as const, connectionId: connection.id, model: normalized, reason, missing });
  if (eligibility !== undefined) {
    const candidateAttributions = connectedCandidates(connection)
      .flatMap((candidate) => {
        if (eligibility.modelUnavailableReason(candidate.providerId, normalized) !== undefined) return [];
        if (eligibility.candidateModelUnavailableReason(candidate, normalized) !== undefined) return [];
        return eligibility.candidateOfferings(candidate, normalized, allowTrainingRoutes).flatMap((offering) => {
          const transport = offering.transport ?? definitionForProvider(candidate.providerId).defaultChatTransport;
          return transport === undefined ? [] : [Object.freeze({
            ...offering,
            candidate: Object.freeze({ ...candidate }),
            transport,
            ...(eligibility.profileId === undefined ? {} : { eligibilityProfileId: eligibility.profileId }),
            ...(eligibility.revision === undefined ? {} : { eligibilityRevision: eligibility.revision }),
          })];
        });
      });
    const family = candidateAttributions[0]?.transport === undefined
      ? undefined
      : offeringTransportFamily(candidateAttributions[0].transport);
    if (family === undefined || candidateAttributions.length === 0) {
      return unavailable(`No captured provider catalog maps "${normalized}" to a wire model id.`);
    }
    return Object.freeze({
      kind: "admitted" as const,
      connectionId: connection.id,
      model: normalized,
      family,
      ...planCandidates(candidateAttributions),
    });
  }
  return unavailable(`Provider catalog eligibility is not ready for "${normalized}".`);
}
  return Object.freeze({
    definitions: accessProviderDefinitions,
    getConfigured: getConfiguredAccessProviders,
    displayName: accessProviderDisplayName,
    shortName: accessProviderShortName,
    billing: accessProviderBilling,
    billingUrl: accessProviderBillingUrl,
    catalogId: providerCatalogId,
    spendMode: accessProviderSpendMode,
    candidates: connectedCandidates,
    plan: planProviderChain,
  });
}
