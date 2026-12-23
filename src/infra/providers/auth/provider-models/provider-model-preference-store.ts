import { createHash } from "node:crypto";
import { malformedPreferences, parsePreferenceFile, readPreferenceFile, writePreferenceFile, type PreferenceFile } from "./provider-model-preference-file.js";
import type { AuthProfileAccess } from "../store/auth-profile-store.js";
import { authStoreRevision } from "../store/auth-store.js";
import { accessProviderAccountKey, type AccessProviderAccountIdentity, type ModelPreferenceSource } from "../provider-account.js";
import { canonicalModelId } from "../../model-id.js";
import { transitionProviderAutoEnableNewModels, type ProviderModelDeltas } from "./provider-model-preferences.js";

const PROVIDER_ID = /^[a-z][a-z0-9_-]{1,31}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/;

/** The model a provider spelling belongs to, and whether that spelling is one of the model's free routes. */
export interface GroupedOffering {
  readonly modelId: string;
  readonly freeRoute: boolean;
}

/** Every provider spelling of one provider's catalog, keyed by its canonical spelling. Decoding a saved preference
 *  reads it to move a delta that names a provider spelling onto the model that the spelling belongs to. */
export type GroupedOfferingIndex = ReadonlyMap<string, GroupedOffering>;

export type ProviderModelPreferenceState = "default" | "enabled" | "disabled";
export interface AccountProviderModelPreference extends ProviderModelDeltas {
  readonly account: AccessProviderAccountIdentity;
  readonly preferFreeRoutes: boolean;
}
export interface ProviderModelPreferences {
  readonly manualProviders: ReadonlySet<string>;
  readonly accounts: ReadonlyMap<string, AccountProviderModelPreference>;
}

export function readProviderModelPreferences(
  access: AuthProfileAccess,
  offeringIndexes: ReadonlyMap<string, GroupedOfferingIndex>,
): ProviderModelPreferences {
  return decode(readPreferenceFile(access), offeringIndexes);
}

/** The saved choices for a command that only reads the profile. A legacy file
 *  converts against `currentAccounts` in memory, with no lock and no write. */
export function readSavedProviderModelPreferences(profile: Pick<AuthProfileAccess, "readFile">, currentAccounts: Accounts): ProviderModelPreferences {
  return decode(readPreferenceFile(profile), new Map(), currentAccounts);
}

/** A change of authority invalidates a pending edit even if the imported bytes were identical. */
export function providerModelPreferencesRevision(access: AuthProfileAccess): string {
  return preferenceRevision(readPreferenceFile(access));
}

function preferenceRevision(file: PreferenceFile | undefined): string {
  const hash = createHash("sha256").update(file?.name ?? "absent");
  if (file) hash.update(file.bytes);
  return hash.digest("hex");
}

type Accounts = readonly AccessProviderAccountIdentity[];
type MigrationSources = (version: 1 | 4) => readonly ModelPreferenceSource[];
type MigrationAccounts = Accounts | MigrationSources;

/** Converts the old profile switch before a login can change which providers it applies to.
 *  Remove with the v4 reader after 2027-12-13. */
export async function adoptProviderModelDefaults(access: AuthProfileAccess, configuredAccounts: () => readonly ModelPreferenceSource[]): Promise<void> {
  const candidate = readPreferenceFile(access);
  if (!candidate || parsePreferenceFile(candidate).version !== 4) return;
  await access.withLock(() => {
    const file = readPreferenceFile(access);
    if (!file) return;
    const value = parsePreferenceFile(file);
    if (value.version === 4) save(access, decodeDocument(file, value, new Map(), configuredAccounts));
  });
}

/** Reads legacy choices against the profile's accounts. Only a complete, still-current capture can publish a conversion. */
export async function loadAndMigrateProviderModelPreferences(
  access: AuthProfileAccess,
  capturedAuthRevision: string,
  currentAccounts: MigrationAccounts,
  currentAuthRevision: () => string,
  offeringIndexes: ReadonlyMap<string, GroupedOfferingIndex>,
  persistence: "persist" | "read-only" = "persist",
): Promise<ProviderModelPreferences | undefined> {
  const load = () => {
    const file = readPreferenceFile(access);
    const preferences = decode(file, offeringIndexes, currentAccounts);
    if (persistence === "persist" && file !== undefined) save(access, preferences, file);
    return preferences;
  };
  if (persistence === "read-only") return load();
  return access.withLock(() => currentAuthRevision() === capturedAuthRevision ? load() : undefined);
}

/** The auth and preference revisions that one eligibility read captured. A preference write commits only while
 *  both are still current. */
export interface EligibilityInputRevision {
  readonly auth: string;
  readonly preferences: string;
  /** Sparse choices converted on a read-only discovery, consumed only by the first fenced write. */
  readonly migration?: ProviderModelPreferences;
}

function capturedPreferences(access: AuthProfileAccess, expected: EligibilityInputRevision, currentAccounts: Accounts): ProviderModelPreferences {
  const file = readPreferenceFile(access);
  if (authStoreRevision(access) !== expected.auth || preferenceRevision(file) !== expected.preferences) {
    throw new Error("auth profile inputs changed during provider-model preference mutation");
  }
  return expected.migration ?? decode(file, new Map(), currentAccounts);
}

function editAccount(
  access: AuthProfileAccess,
  account: AccessProviderAccountIdentity,
  currentAccounts: Accounts,
  expected: EligibilityInputRevision,
  edit: (preference: MutableAccountPreference) => void,
): Promise<string> {
  const key = accessProviderAccountKey(requireAccount(account));
  return access.withLock(() => {
    const decoded = capturedPreferences(access, expected, currentAccounts);
    if (!currentAccounts.some((current) => accessProviderAccountKey(current) === key)) throw new Error("provider-model target is not a current account");
    const accounts = new Map(decoded.accounts);
    const current = mutableAccount(account, accounts.get(key));
    edit(current);
    if (emptyPreference(current)) accounts.delete(key);
    else accounts.set(key, current);
    save(access, { manualProviders: decoded.manualProviders, accounts });
    return providerModelPreferencesRevision(access);
  });
}

export async function setProviderModelPreference(
  access: AuthProfileAccess,
  account: AccessProviderAccountIdentity | string,
  modelId: string,
  state: ProviderModelPreferenceState,
  currentAccounts: Accounts,
  expected: EligibilityInputRevision,
): Promise<string> {
  const normalizedAccount = typeof account === "string" ? { kind: "singleton" as const, providerId: account } : account;
  const canonicalModel = requireModelId(modelId);
  return editAccount(access, normalizedAccount, currentAccounts, expected, (current) => {
    current.enabled.delete(canonicalModel);
    current.disabled.delete(canonicalModel);
    if (state === "enabled") current.enabled.add(canonicalModel);
    if (state === "disabled") current.disabled.add(canonicalModel);
  });
}

export async function deselectAllProviderModels(
  access: AuthProfileAccess,
  account: AccessProviderAccountIdentity,
  modelIds: readonly string[],
  currentAccounts: Accounts,
  expected: EligibilityInputRevision,
): Promise<string> {
  return editAccount(access, account, currentAccounts, expected, (current) => {
    for (const modelId of modelIds.map(requireModelId)) {
      current.enabled.delete(modelId);
      current.disabled.add(modelId);
    }
  });
}

/** Sets one exact account's free-route policy under the auth and preference revision fence. */
export async function setProviderFreeRoutePreference(
  access: AuthProfileAccess,
  account: AccessProviderAccountIdentity,
  preferFreeRoutes: boolean,
  currentAccounts: Accounts,
  expected: EligibilityInputRevision,
): Promise<string> {
  return editAccount(access, account, currentAccounts, expected, (current) => { current.preferFreeRoutes = preferFreeRoutes; });
}

/** Changes how unseen catalog rows default while preserving every current check and explicit deselection. */
export async function setProviderAutoEnableNewModels(
  access: AuthProfileAccess,
  providerId: string,
  enabled: boolean,
  accountCatalogs: ReadonlyMap<string, { readonly account: AccessProviderAccountIdentity; readonly effectiveModelIds: readonly string[]; readonly catalogModelIds: readonly string[] }>,
  currentAccounts: readonly AccessProviderAccountIdentity[],
  expected: EligibilityInputRevision,
): Promise<string> {
  return access.withLock(() => {
    const decoded = capturedPreferences(access, expected, currentAccounts);
    requireProviderId(providerId);
    const matching = currentAccounts.filter((account) => account.providerId === providerId);
    if (matching.length === 0) throw new Error("provider-model target is not a current account");
    const manualProviders = new Set(decoded.manualProviders);
    if (enabled) manualProviders.delete(providerId);
    else manualProviders.add(providerId);
    const accounts = new Map(decoded.accounts);
    for (const account of matching) {
      const key = accessProviderAccountKey(requireAccount(account));
      const snapshot = accountCatalogs.get(key);
      if (!snapshot || accessProviderAccountKey(snapshot.account) !== key) throw new Error("provider account catalog is unavailable");
      const current = accounts.get(key) ?? mutableAccount(account);
      const transition = transitionProviderAutoEnableNewModels(current, new Set(snapshot.effectiveModelIds.map(requireModelId)), new Set(snapshot.catalogModelIds.map(requireModelId)), enabled);
      const next = { ...current, ...transition };
      if (emptyPreference(next)) accounts.delete(key);
      else accounts.set(key, next);
    }
    save(access, { manualProviders, accounts });
    return providerModelPreferencesRevision(access);
  });
}

/** Moves account choices and provider defaults to a replacement provider under the profile lock.
 *  Existing destination account choices win. Returns the number of account choices moved. */
export async function transferProviderModelPreferences(
  access: AuthProfileAccess,
  transfers: readonly { readonly from: AccessProviderAccountIdentity; readonly to: AccessProviderAccountIdentity }[],
  configuredAccounts: MigrationSources = () => [],
  replacement?: { readonly from: string; readonly to: string },
): Promise<number> {
  return access.withLock(() => {
    const file = readPreferenceFile(access);
    if (file === undefined || (!replacement && transfers.length === 0)) return 0;
    const decoded = decode(file, new Map(), (version) => [
      ...configuredAccounts(version),
      ...transfers.map(({ from }) => from),
      ...(replacement ? [{ kind: "provider" as const, providerId: replacement.from }] : []),
    ]);
    const accounts = new Map(decoded.accounts);
    const manualProviders = new Set(decoded.manualProviders);
    const replacements = replacement ? [replacement] : transfers.map(({ from, to }) => ({ from: from.providerId, to: to.providerId }));
    let policyMoved = false;
    for (const { from, to } of replacements) {
      if (from === to || !manualProviders.delete(from)) continue;
      manualProviders.add(requireProviderId(to));
      policyMoved = true;
    }
    let moved = 0;
    for (const { from, to } of transfers) {
      const entry = accounts.get(accessProviderAccountKey(from));
      if (entry === undefined) continue;
      accounts.delete(accessProviderAccountKey(from));
      const key = accessProviderAccountKey(requireAccount(to));
      if (!accounts.has(key)) accounts.set(key, { ...entry, account: to });
      moved += 1;
    }
    if (moved > 0 || policyMoved) save(access, { manualProviders, accounts });
    return moved;
  });
}

interface MutableAccountPreference { account: AccessProviderAccountIdentity; enabled: Set<string>; disabled: Set<string>; preferFreeRoutes: boolean }

function decode(file: PreferenceFile | undefined, offeringIndexes: ReadonlyMap<string, GroupedOfferingIndex>, migration?: MigrationAccounts): ProviderModelPreferences {
  if (!file) return { manualProviders: new Set(), accounts: new Map() };
  return decodeDocument(file, parsePreferenceFile(file), offeringIndexes, migration);
}

function decodeDocument(file: PreferenceFile, value: UnknownObject, offeringIndexes: ReadonlyMap<string, GroupedOfferingIndex>, migration?: MigrationAccounts): ProviderModelPreferences {
  const version = value.version;
  const legacyOff = version === 4 && value.autoEnableNewModels === false;
  const current = typeof migration !== "function" ? migration
    : version === 1 || legacyOff ? migration(version) : undefined;
  const accounts = new Map<string, AccountProviderModelPreference>();
  const manualProviders = new Set<string>();
  try {
    if (version === 1) {
      if (!current || !hasExactKeys(value, ["version", "providers"]) || !isObject(value.providers)) throw malformedPreferences(file);
      for (const [providerId, raw] of Object.entries(value.providers)) {
        requireProviderId(providerId);
        const delta = decodeDelta(raw, false);
        for (const account of current) {
          if (account.kind === "provider" || account.providerId !== providerId) continue;
          const key = accessProviderAccountKey(account);
          const preference = mutableAccount(account, convertDelta(delta, offeringIndexes.get(key)));
          if (!emptyPreference(preference)) accounts.set(key, preference);
        }
      }
      return { manualProviders, accounts };
    }
    // Remove versions 2 and 3 after 2027-09-19, and version 4 after 2027-12-13.
    if (version !== 2 && version !== 3 && version !== 4 && version !== 5) throw malformedPreferences(file);
    const keys = ["version", "accounts"];
    if (legacyOff) {
      if (!current) throw malformedPreferences(file);
      keys.push("autoEnableNewModels");
      for (const account of current) manualProviders.add(requireProviderId(account.providerId));
    }
    if (version === 5) {
      keys.push("manualProviders");
      if (!Array.isArray(value.manualProviders)) throw malformedPreferences(file);
      for (const id of value.manualProviders) {
        if (typeof id !== "string" || manualProviders.has(id)) throw malformedPreferences(file);
        manualProviders.add(requireProviderId(id));
      }
    }
    if (!hasExactKeys(value, keys) || !Array.isArray(value.accounts)) throw malformedPreferences(file);
    const seen = new Set<string>();
    for (const raw of value.accounts) {
      const allowed = version === 2 ? ["account", "enabled", "disabled"] : ["account", "enabled", "disabled", "preferFreeRoutes"];
      if (!isObject(raw) || !hasOnlyKeys(raw, allowed) || !isObject(raw.account) || (raw.preferFreeRoutes !== undefined && raw.preferFreeRoutes !== true)) throw malformedPreferences(file);
      const account = decodeAccount(raw.account);
      if (legacyOff) manualProviders.add(account.providerId);
      const key = accessProviderAccountKey(account);
      if (seen.has(key)) throw malformedPreferences(file);
      seen.add(key);
      const savedPreferFreeRoutes = raw.preferFreeRoutes === true;
      const { enabled, disabled, preferFreeRoutes } = decodeDelta(raw, true, offeringIndexes.get(key), savedPreferFreeRoutes);
      const preference = { account, enabled, disabled, preferFreeRoutes: savedPreferFreeRoutes || preferFreeRoutes };
      if (!emptyPreference(preference)) accounts.set(key, preference);
    }
    return { manualProviders, accounts };
  } catch {
    throw malformedPreferences(file);
  }
}

function decodeAccount(value: UnknownObject): AccessProviderAccountIdentity {
  if (value.kind === "singleton" && hasExactKeys(value, ["kind", "providerId"]) && typeof value.providerId === "string") return requireAccount({ kind: "singleton", providerId: value.providerId });
  if (value.kind === "subscription" && hasExactKeys(value, ["kind", "providerId", "instanceId"]) && typeof value.providerId === "string" && typeof value.instanceId === "string") return requireAccount({ kind: "subscription", providerId: value.providerId, instanceId: value.instanceId });
  throw new Error("invalid account identity");
}

type ConvertedDelta = ProviderModelDeltas & { readonly preferFreeRoutes: boolean };

function decodeDelta(value: unknown, allowAccount: boolean, offeringIndex?: GroupedOfferingIndex, allowEmpty = false): ConvertedDelta {
  if (!isObject(value) || !hasOnlyKeys(value, allowAccount ? ["account", "enabled", "disabled", "preferFreeRoutes"] : ["enabled", "disabled"])) throw new Error("invalid preference delta");
  const delta = { enabled: decodeIds(value.enabled), disabled: decodeIds(value.disabled) };
  for (const id of delta.enabled) if (delta.disabled.has(id)) throw new Error("conflicting model preference");
  if (delta.enabled.size === 0 && delta.disabled.size === 0 && !allowEmpty) throw new Error("empty preference delta");
  return convertDelta(delta, offeringIndex);
}

/** Converts saved choices to the models that own them. A saved choice under an offering's wire spelling converts to
 *  the model that owns that offering: earlier releases saved snapshot-dated wires, and releases before 2026-10-24
 *  saved each OpenCode Go wire, free wires such as beam-free included, as its own model. A free wire was always
 *  served free, so a free wire that is now a free route of a model with a paid wire keeps that meaning: enabling it
 *  enables the model and makes the account prefer free routes, and disabling it never disabled the paid route, so
 *  that choice is dropped. Both conversions share this code: remove it, snapshot-dated and free wires alike, after
 *  2027-01-24. */
function convertDelta(delta: ProviderModelDeltas, offeringIndex: GroupedOfferingIndex | undefined): ConvertedDelta {
  const choices = new Map<string, { readonly state: "enabled" | "disabled"; readonly canonical: boolean }>();
  let preferFreeRoutes = false;
  for (const [state, rawIds] of [["enabled", delta.enabled], ["disabled", delta.disabled]] as const) {
    for (const rawId of rawIds) {
      const offering = offeringIndex?.get(requireModelId(rawId));
      if (offering?.freeRoute === true) {
        if (state === "disabled") continue;
        preferFreeRoutes = true;
      }
      const modelId = offering?.modelId ?? rawId;
      const candidate = { state, canonical: rawId === modelId };
      const current = choices.get(modelId);
      if (!current || (candidate.canonical && !current.canonical) || (candidate.canonical === current.canonical && state === "disabled")) {
        choices.set(modelId, candidate);
      }
    }
  }
  const enabled = new Set([...choices].filter(([, choice]) => choice.state === "enabled").map(([modelId]) => modelId));
  const disabled = new Set([...choices].filter(([, choice]) => choice.state === "disabled").map(([modelId]) => modelId));
  return { enabled, disabled, preferFreeRoutes };
}

function decodeIds(value: unknown): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length === 0) throw new Error("invalid model preference list");
  const result = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("invalid model preference");
    requireModelId(item);
    if (result.has(item)) throw new Error("duplicate model preference");
    result.add(item);
  }
  return result;
}

function save(access: AuthProfileAccess, { manualProviders, accounts: preferences }: ProviderModelPreferences, previous?: PreferenceFile): void {
  const accounts = [...preferences.entries()].toSorted(([left], [right]) => left.localeCompare(right)).map(([, entry]) => ({
    account: entry.account,
    ...(entry.enabled.size === 0 ? {} : { enabled: [...entry.enabled].toSorted() }),
    ...(entry.disabled.size === 0 ? {} : { disabled: [...entry.disabled].toSorted() }),
    ...(entry.preferFreeRoutes ? { preferFreeRoutes: true as const } : {}),
  }));
  writePreferenceFile(access, manualProviders, accounts, previous);
}

function mutableAccount(account: AccessProviderAccountIdentity, delta?: ProviderModelDeltas | AccountProviderModelPreference): MutableAccountPreference {
  return {
    account,
    enabled: new Set(delta?.enabled),
    disabled: new Set(delta?.disabled),
    preferFreeRoutes: delta !== undefined && "preferFreeRoutes" in delta && delta.preferFreeRoutes,
  };
}
function emptyPreference(preference: AccountProviderModelPreference): boolean {
  return preference.enabled.size === 0 && preference.disabled.size === 0 && !preference.preferFreeRoutes;
}
function requireAccount(account: AccessProviderAccountIdentity): AccessProviderAccountIdentity {
  requireProviderId(account.providerId);
  if (account.kind === "subscription" && account.instanceId.length === 0) throw new Error("Subscription account instance id must not be empty");
  return account;
}
function requireProviderId(id: string): string {
  if (!PROVIDER_ID.test(id)) throw new Error(`Invalid provider id: ${JSON.stringify(id)}`);
  return id;
}
function requireModelId(id: string): string {
  const canonical = canonicalModelId(id);
  if (!MODEL_ID.test(canonical)) throw new Error(`Invalid model id: ${JSON.stringify(id)}`);
  return canonical;
}
interface UnknownObject { readonly [key: string]: unknown }
function isObject(value: unknown): value is UnknownObject { return typeof value === "object" && value !== null && !Array.isArray(value); }
function hasOnlyKeys(value: UnknownObject, allowed: readonly string[]): boolean { return Object.keys(value).every((key) => allowed.includes(key)); }
function hasExactKeys(value: UnknownObject, expected: readonly string[]): boolean { return Object.keys(value).length === expected.length && hasOnlyKeys(value, expected); }