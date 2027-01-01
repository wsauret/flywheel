import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js";
import { mergeProviderOptions } from "../../../infra/providers/llm/access/provider-options.js";
import { canonicalCatalogModelId, canonicalModelId } from "../../../infra/providers/model-id.js";
import { customProviderById, customProviderDeclaring } from "../../../infra/providers/llm/custom-provider-registry.js";
import { declaredModelInfo } from "../../../infra/providers/llm/access/model-listing.js";
import { installedAccessProviderDefinitions } from "../../module-contract/module-composition.js";
import { getSharedModelsClient } from "./llm-clients.js";
import { AuthProfileDirectoryNotFoundError, openExistingAuthProfileDirectory, type AuthProfileAccess } from "../../../infra/providers/auth/store/auth-profile-store.js";
import { savedProviderModelIds } from "../../../infra/providers/auth/provider-models/provider-model-catalog-store.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../../../infra/providers/model-catalog-rows.js";
import { normalizeSelectableModelId } from "./model-compatibility.js";
import { Log } from "../../../infra/diagnostics/log.js";
import type { AdmittedFailoverPlan, AccessProviderDefinition, AccessProviderModelEligibility, AccessProviderSelection } from "../../../infra/providers/llm/access/access-provider.js";
import type { ProviderConnection } from "../../../infra/providers/auth/auth-context.js";
import type { ModelInfo } from "../../../infra/providers/llm/models/models.js";
import { EFFORT_VALUES } from "../../../infra/definitions/workflow/workflow-types.js";
import { clampReasoningEffort, effortOptionsForMetadata, newestLaterModelVersion, supportsAdaptiveEffort } from "../../../infra/providers/llm/models/model-compat.js";
import { parseBriefRoleId, briefPersonaRoleId } from "../../../protocol/auth/brief-role-id.js";
import { beginTierResolutionOperation, modelPriceTier, resolveModelForTierAcrossFamilies, type TierResolutionOptions } from "./model-tiers.js";
import { modelTierForReference } from "../../../protocol/auth/model-tier-reference.js";
import { ROLE_MODEL_DEFAULTS, reachableRoleModelDefaults, roleModelDefault } from "./role-model-defaults.js";
import { DEFAULT_ROLES, parentRoleId, TITLE_GENERATION_ROLE_ID, type RoleId, type ResolvedRole, type ResolvedRoles } from "../roles.js";
import type { FlywheelConfig } from "../schema/schema.js";
import { profileRoleSettings } from "../env.js";

const log = Log.create({ service: "role-resolution" });
type RoleConfig = Pick<FlywheelConfig, "profiles">;
type ProfileRoles = FlywheelConfig["profiles"][string]["roles"];

export interface RoleResolutionOptions extends TierResolutionOptions {
  readonly roleEnvironment?: Parameters<typeof profileRoleSettings>[1];
  readonly supportsAdaptive?: (model: string) => boolean;
}

/** The role whose configured setting `roleId` falls back to when the configuration has none for it: the family role
 *  of a persona role, the family seat of the same brief for a brief seat of a persona role, and the Workflow Agent
 *  for a brief's own seat. A brief seat resolves through the Workflow Agent, so a person's Workflow Agent setting wins
 *  over the seat's shipped default. A record seat holds a pair that a launch bound, which no other seat reaches. */
function fallbackRoleId(roleId: RoleId): RoleId | undefined {
  const selector = parseBriefRoleId(roleId);
  if (selector === undefined) return parentRoleId(roleId);
  if (selector.personaRole === undefined) return selector.definitionId === undefined ? "workflow-agent" : undefined;
  const parent = parentRoleId(selector.personaRole);
  return parent === undefined ? undefined : briefPersonaRoleId(selector.briefId, parent);
}

function configuredRole(
  configuredRoles: ProfileRoles,
  roleId: RoleId,
): ProfileRoles[string] | undefined {
  const parentId = fallbackRoleId(roleId);
  return configuredRoles[roleId]
    ?? (parentId ? configuredRoles[parentId] : undefined);
}

export type RoleSetting = { readonly model?: string; readonly effort?: string; readonly defaultEffort?: string; readonly speed?: ResolvedRole["speed"]; readonly provider_options?: ResolvedRole["providerOptions"]; readonly fixedModel?: boolean };

export type CapturedRoleSelection =
  | { readonly kind: "selected"; readonly role: ResolvedRole; readonly plan: AdmittedFailoverPlan }
  /** The role's saved model, which no admitted account or enabled provider serves now: its agent waits for it. When
   *  no catalog lists the model (`listed` false), the id is a configuration error that no wait can clear.
   *  `reconnect` names the providers that refused their credential and can serve the model. A refusal also ends the
   *  saved listing of its account, so for a model that no catalog lists it names every such provider. */
  | { readonly kind: "unserved"; readonly role: ResolvedRole; readonly listed: boolean; readonly reconnect: readonly string[] }
  | { readonly kind: "no-selection" }
  | { readonly kind: "access-pending" };

interface RoleAccessCapture {
  readonly selection: AccessProviderSelection;
  readonly connection: ProviderConnection;
  readonly eligibility?: AccessProviderModelEligibility;
  readonly allowTrainingRoutes: boolean;
}

/** Resolves authored settings using only this capture's exact-account plans.
 * Pending discovery remains distinct from a ready profile with no reachable model. */
export function resolveCapturedRole(
  roleId: RoleId,
  setting: RoleSetting,
  capture: RoleAccessCapture,
  userDataRoot: string,
): Promise<CapturedRoleSelection> {
  return captureRoleCatalog(capture, userDataRoot).resolve(roleId, setting);
}

/** Builds exact-account plans once for all role previews from one immutable capture. */
export function captureRoleResolver(
  capture: RoleAccessCapture,
  userDataRoot: string,
): (roleId: RoleId, setting: RoleSetting) => Promise<CapturedRoleSelection> {
  return captureRoleCatalog(capture, userDataRoot).resolve;
}

/** Shares the admitted model inventory with read-only catalog inspection.
 * The resolver and inventory come from the same immutable eligibility capture. */
interface CapturedRoleCatalog {
  readonly plans: ReadonlyMap<string, AdmittedFailoverPlan>;
  readonly resolve: (roleId: RoleId, setting: RoleSetting) => Promise<CapturedRoleSelection>;
}

/** The catalogs already built, by the capture's selection, connection, and eligibility objects, then by the
 *  training-route permission and the data root. Every object level is weak: a long-lived connection meets a new
 *  eligibility object on each publication, and the catalogs of an earlier eligibility go with it. */
const capturedCatalogs = new WeakMap<AccessProviderSelection, WeakMap<ProviderConnection, WeakMap<AccessProviderModelEligibility, Map<string, CapturedRoleCatalog>>>>();

/** The role catalog of one capture. A capture's selection, connection, and eligibility are immutable, so every
 *  resolve of one capture, such as a request's session roles and its serving role, shares one catalog and plans each
 *  eligible model once. A new capture is a new object and builds a new catalog. A capture with no eligibility plans no
 *  model, so its catalog is not held. */
export function captureRoleCatalog(
  capture: RoleAccessCapture,
  userDataRoot: string,
): CapturedRoleCatalog {
  if (!capture.eligibility) return buildRoleCatalog(capture, userDataRoot);
  let byConnection = capturedCatalogs.get(capture.selection);
  if (!byConnection) {
    byConnection = new WeakMap();
    capturedCatalogs.set(capture.selection, byConnection);
  }
  let byEligibility = byConnection.get(capture.connection);
  if (!byEligibility) {
    byEligibility = new WeakMap();
    byConnection.set(capture.connection, byEligibility);
  }
  let catalogs = byEligibility.get(capture.eligibility);
  if (!catalogs) {
    catalogs = new Map();
    byEligibility.set(capture.eligibility, catalogs);
  }
  const key = `${capture.allowTrainingRoutes}\u0000${userDataRoot}`;
  const held = catalogs.get(key);
  if (held) return held;
  const catalog = buildRoleCatalog(capture, userDataRoot);
  catalogs.set(key, catalog);
  return catalog;
}

function buildRoleCatalog(
  capture: RoleAccessCapture,
  userDataRoot: string,
): CapturedRoleCatalog {
  const plans = new Map<string, AdmittedFailoverPlan>();
  const available = new Map<ModelFamily, Set<string>>();
  const modelInfos = new Map<string, ModelInfo>();
  // The models that a subscription offers on its included quota, which the tier fallback prefers inside each tier.
  const includedModels = new Set<string>();
  for (const model of capture.eligibility?.modelIds ?? []) {
    const plan = capture.selection.plan(model, capture.connection, capture.eligibility, capture.allowTrainingRoutes);
    if (plan.kind !== "admitted") continue;
    plans.set(plan.model, plan);
    const models = available.get(plan.family) ?? new Set<string>();
    models.add(plan.model);
    available.set(plan.family, models);
    const metadata = plan.candidateAttributions[0]?.resolvedModelMetadata;
    if (metadata) modelInfos.set(plan.model, metadata);
    if (plan.candidateAttributions.some(({ candidate }) => candidate.spendMode === "included")) includedModels.add(plan.model);
  }
  const options = beginTierResolutionOperation({
    userDataRoot, modelInfos, includedModels,
    supportsAdaptive(model: string) {
      const selected = plans.get(model)?.candidateAttributions[0];
      return selected !== undefined && supportsAdaptiveEffort(selected.candidate.providerId, selected.wireModelId);
    },
  });
  const unserved = (role: ResolvedRole, model: string): CapturedRoleSelection => {
    const listed = catalogListsModel(model, capture, userDataRoot);
    const reconnect = [...capture.eligibility?.refusedProviders ?? []]
      .filter((providerId) => !listed || providerListsModel(providerId, model, userDataRoot))
      .map((providerId) => capture.selection.displayName(providerId));
    return { kind: "unserved", role, listed, reconnect };
  };
  const resolve = async (roleId: RoleId, setting: RoleSetting): Promise<CapturedRoleSelection> => {
    if (!hasModels(available)) {
      const saved = savedPreference(roleId, setting, new Set());
      if (!setting.fixedModel && capture.eligibility?.accessPending(capture.allowTrainingRoutes)) return { kind: "access-pending" };
      return saved === undefined ? { kind: "no-selection" } : unserved(finalizedRole(roleId, setting, saved, options), saved.model);
    }
    const preference = await rolePreference(roleId, setting, available, options);
    const role = finalizedRole(roleId, setting, preference, options);
    const plan = plans.get(preference.model);
    return plan === undefined ? unserved(role, preference.model) : { kind: "selected", role, plan };
  };
  return { plans, resolve };
}

/** Whether any catalog Flywheel reads lists `model`: the capture's account catalogs, a custom provider's declared
 *  models, the models.dev rows of an installed provider, also of a module that is off, in the current or the
 *  bundled document, or the saved listing of any account of the profile, also of one that is signed out or whose
 *  token expired. Only the path of a model that no account serves reads it. */
function catalogListsModel(model: string, capture: RoleAccessCapture, userDataRoot: string): boolean {
  const normalized = normalizeSelectableModelId(model);
  if (capture.eligibility?.modelIds.has(normalized) || customProviderDeclaring(normalized) !== undefined) return true;
  return modelsDevModels(installedAccessProviderDefinitions(), userDataRoot).has(normalized)
    || savedListingsName(normalized, capture.connection.authDir);
}

/** Whether the provider's config entry or its models.dev rows list `model`. The models of an entry that declares them
 *  are the whole lineup of its provider. The lineup of any other entry is its endpoint's own listing, which a refused
 *  key ends, so an entry without models.dev rows can serve every model. */
function providerListsModel(providerId: string, model: string, userDataRoot: string): boolean {
  const normalized = normalizeSelectableModelId(model);
  const entry = customProviderById(providerId);
  if (entry?.modelIds !== undefined) return customProviderDeclaring(normalized)?.id === providerId;
  const documented = modelsDevModels(installedAccessProviderDefinitions().filter(({ id }) => id === providerId), userDataRoot);
  return documented.has(normalized) || (entry !== undefined && documented.size === 0);
}

/** The models that the models.dev rows of `providers` list, in the current or the bundled document. */
function modelsDevModels(providers: readonly AccessProviderDefinition[], userDataRoot: string): ReadonlySet<string> {
  const client = getSharedModelsClient(userDataRoot);
  return new Set(providers.flatMap(({ catalogId, dynamicCatalog }) => {
    const namespaces = catalogId === undefined ? dynamicCatalog?.modelsDevCatalogIds ?? [] : [catalogId];
    return (["current", "bundled"] as const).flatMap((document) => client.getProviderCatalog(namespaces, Number.MAX_SAFE_INTEGER - 1, document)
      .map((row) => (dynamicCatalog?.canonicalizeWireId?.(row.wireModelId) ?? row.canonical ?? canonicalCatalogModelId(row.wireModelId)).modelId));
  }));
}

/** Whether a saved account listing of the profile at `profileDirectory` names `model`. A live listing can name a model
 *  that models.dev does not, and its account can sign out while a role keeps the model (PI-MODEL-039). */
function savedListingsName(model: string, profileDirectory: string): boolean {
  let access: AuthProfileAccess;
  try {
    access = openExistingAuthProfileDirectory(profileDirectory);
  } catch (error) {
    if (error instanceof AuthProfileDirectoryNotFoundError) return false;
    throw error;
  }
  try {
    return savedProviderModelIds(access, DEFAULT_DYNAMIC_CATALOG_LIMITS).has(model);
  } finally {
    access.close();
  }
}

interface RolePreference {
  readonly model: string;
  readonly effort: string;
}

function hasModels(available: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined): available is ReadonlyMap<ModelFamily, ReadonlySet<string>> {
  return available !== undefined && [...available.values()].some((models) => models.size > 0);
}

/** A saved model follows its family only at selection, not when admitting an already fixed model (PI-MODEL-087). */
function savedPreference(roleId: RoleId, configured: RoleSetting, available: ReadonlySet<string>): RolePreference | undefined {
  const model = configured.model ? canonicalModelId(configured.model) : undefined;
  if (model === undefined || modelTierForReference(model) !== undefined) return undefined;
  const selected = configured.fixedModel || available.has(model) ? model : newestLaterModelVersion(model, available);
  // Only session titles fall back instead of waiting for the saved model (PI-MODEL-019, PI-MODEL-087).
  if (selected === undefined && roleId === TITLE_GENERATION_ROLE_ID) return undefined;
  const { preferences } = roleModelDefault(roleId);
  return { model: selected ?? model, effort: configured.effort ?? preferences.find((preference) => preference.model === model)?.effort ?? preferences[0].effort };
}

/** The role's selection in PI-MODEL-016 order: the saved tier or the saved model (`savedPreference`), then the first
 *  reachable coded preference in the role's order, then the role's tier fallback: its benchmark fallback, else the
 *  price tier of its first coded preference at that preference's effort. */
async function rolePreference(
  roleId: RoleId,
  configured: RoleSetting,
  available: ReadonlyMap<ModelFamily, ReadonlySet<string>>,
  options: TierResolutionOptions,
): Promise<RolePreference> {
  const { preferences, fallback } = roleModelDefault(roleId);
  const [first] = preferences;
  const savedTier = modelTierForReference(configured.model ? canonicalModelId(configured.model) : undefined);
  if (savedTier) return { model: (await resolveModelForTierAcrossFamilies(savedTier, available, options)).model, effort: configured.effort ?? first.effort };
  const saved = savedPreference(roleId, configured, new Set([...available.values()].flatMap((models) => [...models].map(canonicalModelId))));
  if (saved !== undefined) return saved;
  const coded = reachableRoleModelDefaults(preferences, available)[0];
  if (coded !== undefined) return { model: coded.model, effort: coded.effort };
  const { tier, effort } = fallback ?? { tier: modelPriceTier(first.model, first.family, options), effort: first.effort };
  return { model: (await resolveModelForTierAcrossFamilies(tier, available, options)).model, effort };
}

/** The resolved role of `selected`: a workflow's default effort wins, an authored effort applies when no model is saved, and the
 *  effort maps to the nearest one the model supports. The role of a model that takes no effort states none. */
function finalizedRole(roleId: RoleId, configured: RoleSetting, selected: RolePreference, options: RoleResolutionOptions): ResolvedRole {
  const requestedEffort = configured.defaultEffort ?? (configured.model === undefined ? configured.effort ?? selected.effort : selected.effort);
  const canonicalEffort = EFFORT_VALUES.find((effort) => effort === requestedEffort);
  const info = knownModelInfo(selected.model, options) ?? null;
  const effort = effortOptionsForMetadata(info).length === 0 ? undefined : canonicalEffort === undefined ? requestedEffort : clampReasoningEffort(
    canonicalEffort, info, ["low", "medium", "high"],
    canonicalEffort === "adaptive" && options.supportsAdaptive?.(selected.model) === true,
  );
  const providerOptions = mergeProviderOptions(configured.provider_options);
  return { roleId, model: selected.model, ...(effort === undefined ? {} : { effort }), ...(configured.speed === undefined ? {} : { speed: configured.speed }), ...(providerOptions ? { providerOptions } : {}) };
}

/** What is known of `model`: the listing of the accounts that offer it, else what a config entry that lists it states,
 *  such as before the person stores the entry's key. */
export function knownModelInfo(model: string, { modelInfos, userDataRoot }: Pick<TierResolutionOptions, "modelInfos" | "userDataRoot">): ModelInfo | undefined {
  const listed = modelInfos?.get(model);
  if (listed !== undefined) return listed;
  const entry = customProviderDeclaring(model);
  const definition = entry === undefined ? undefined : installedAccessProviderDefinitions().find(({ id }) => id === entry.id);
  return entry === undefined || definition === undefined ? undefined : declaredModelInfo(model, entry, definition, getSharedModelsClient(userDataRoot));
}

/** Resolves one authored setting against admitted models; returns undefined for empty availability. */
export async function resolveRoleFromModels(
  roleId: RoleId,
  configured: RoleSetting,
  available: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined,
  options: RoleResolutionOptions,
): Promise<ResolvedRole | undefined> {
  if (!hasModels(available)) return undefined;
  return finalizedRole(roleId, configured, await rolePreference(roleId, configured, available, options), options);
}

/** Resolves the selected profile's role settings against the supplied model catalog.
 * When onlyRoleIds is supplied, unrelated roles do not request model metadata. */
export function resolveRoles(
  config: RoleConfig,
  availableModels: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined,
  options: RoleResolutionOptions,
  activeProfileId?: string,
  additionalRoleIds: Iterable<RoleId> = [],
  onlyRoleIds?: ReadonlySet<RoleId>,
): Promise<ResolvedRoles> {
  return resolveRolesForProfile(profileRoleSettings(activeProfileId === undefined ? undefined : config.profiles[activeProfileId]?.roles, options.roleEnvironment), availableModels, options, additionalRoleIds, onlyRoleIds);
}

/** Every role the registries declare: the role metadata, the roles with a
 *  shipped model default, and the caller's additional roles (persona and
 *  brief roles). Role resolution resolves these and any role
 *  the configuration names. */
export function registeredRoleIds(additionalRoleIds: Iterable<RoleId> = []): ReadonlySet<RoleId> {
  return new Set<RoleId>([
    ...Object.keys(DEFAULT_ROLES),
    ...Object.keys(ROLE_MODEL_DEFAULTS),
    ...additionalRoleIds,
  ]);
}

/** Resolves roles from one request's selected profile settings.
 * onlyRoleIds limits resolution without adding roles absent from the configuration and registry. */
export async function resolveRolesForProfile(
  configuredRolesRaw: ProfileRoles,
  availableModels: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined,
  options: RoleResolutionOptions,
  additionalRoleIds: Iterable<RoleId> = [],
  onlyRoleIds?: ReadonlySet<RoleId>,
): Promise<ResolvedRoles> {
  const operationOptions = beginTierResolutionOperation(options);
  // `FLYWHEEL_ROLES` can name a brief seat, which only a session sets.
  const configuredRoles = Object.fromEntries(Object.entries(configuredRolesRaw).filter(([id]) => parseBriefRoleId(id) === undefined));
  const roleIds = new Set<RoleId>([
    ...registeredRoleIds(additionalRoleIds),
    ...Object.keys(configuredRoles),
  ]);
  const roles = new Map<RoleId, ResolvedRole>();
  for (const roleId of roleIds) {
    if (onlyRoleIds !== undefined && !onlyRoleIds.has(roleId)) continue;
    const configured = configuredRole(configuredRoles, roleId) ?? {};
    const role = await resolveRoleFromModels(roleId, configured, availableModels, operationOptions);
    if (role) roles.set(roleId, role);
  }
  log.debug("roles resolved", Object.fromEntries([...roles].map(([id, role]) => [id, role.effort === undefined ? role.model : `${role.model}/${role.effort}`])));
  return roles;
}
