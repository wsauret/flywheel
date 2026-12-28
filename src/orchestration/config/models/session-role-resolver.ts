import { resolveCurrentRoles } from "./model-selection.js"
import { normalizeRoleAssignments, REMOVED_ROLE_IDS } from "../conversion/retired-config-names.js"
import { parentRoleId, type ResolvedRole, type ResolvedRoles, type RoleId } from "../roles.js"
import { parseBriefRoleId, briefPersonaRoleId, briefAtRoleId, briefRoleId } from "../../../protocol/auth/brief-role-id.js"
import type { FlywheelConfig } from "../schema/schema.js"
import { offeringTransportFamily, type ModelFamily } from "../../../infra/providers/llm/models/model-family.js"
import type { ModelInfo, ModelsClient } from "../../../infra/providers/llm/models/models.js"
import type { PickerModelEligibility } from "./provider-model-eligibility.js"
import type { ModelSpeed } from "../../../infra/providers/llm/models/model-speed.js"
import type { ProviderRequestOptions } from "../../../infra/providers/llm/access/provider-options.js"
import type { RoleAssignmentEntry, RoleAssignments, RoleAssignmentSnapshot, RoleSettingEntry, RoleSettings } from "../../session/metadata/schemas.js"
import { registeredRoleIds, resolveRoleFromModels, type RoleResolutionOptions, type RoleSetting } from "./role-resolution.js"
import { beginTierResolutionOperation } from "./model-tiers.js"
import type { ModelConfigDeps } from "./model-assignment-types.js"
import type { AgentPersonaRoles } from "./role-selection.js"

type MaterializeRoleSnapshotDeps = {
  readonly userDataRoot: string
  readonly availableModels: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined
  readonly modelInfos?: Pick<ReadonlyMap<string, ModelInfo>, "get" | "keys">
  readonly selectedModelRoutes?: ModelConfigDeps["selectedModelRoutes"]
  readonly modelsClient?: ModelsClient
  readonly personaRoleIds?: ReadonlySet<string>
} & (
  | { readonly config: Pick<FlywheelConfig, "profiles">; readonly activeProfileId?: string; readonly profileRoles?: never }
  | { readonly config?: never; readonly activeProfileId?: never; readonly profileRoles: FlywheelConfig["profiles"][string]["roles"] }
)

/** One seat's effective setting. `defaultEffort` is the effort of a
 *  workflow default that names no model; it stays in force when the model
 *  that serves the seat cannot take it as authored. */
type EffectiveRoleSetting = RoleSettingEntry & { readonly defaultEffort?: string }

/** The one ranking of a session's authored settings, which requests and the
 * model picker both read. An entry that states a speed alone changes only the
 * speed (refer to `layeredSetting`). For each agent record with a workflow
 * default (refer to `briefDefaultRoleId`), the narrowest setting that a person
 * saved for the agent or its workflow wins as a whole: its record, its persona
 * under its brief, its persona, its brief, then the Workflow Agent. A person's
 * setting that names only an effort keeps the default model, and its speed is
 * the person's, so an absent one is standard speed. Then the workflow's
 * default, whose unset fields follow the profile's persona or Workflow Agent
 * setting. `personas` names each record's persona roles, by record id. Profile
 * settings stay live. */
export function effectiveRoleAssignments(snapshot: RoleAssignmentSnapshot, profileRoles: RoleSettings = {}, personas?: AgentPersonaRoles) {
  const defaults = normalizeRoleAssignments(snapshot.defaults)
  const overrides = normalizeRoleAssignments(snapshot.overrides)
  const profile = Object.fromEntries(Object.entries(normalizeRoleAssignments(profileRoles)).filter(([id]) => parseBriefRoleId(id) === undefined))
  const settings: { [roleId: string]: EffectiveRoleSetting } = {}
  const ids = new Set([...Object.keys(profile), ...Object.keys(overrides)])
  for (const id of ids) {
    if (REMOVED_ROLE_IDS.has(id)) continue
    const seats = settingSeats(id, personas)
    settings[id] = layeredSetting([...heldSettings(seats, overrides), ...heldSettings(seats, profile)]) ?? {}
  }
  for (const [id, authored] of Object.entries(defaults)) {
    const selector = parseBriefRoleId(id)
    if (selector?.definitionId === undefined) continue
    const recordSeat = briefAtRoleId(selector.briefId, selector.definitionId)
    const personaRoles = personas?.get(selector.definitionId)?.roles ?? []
    const person = layeredSetting(heldSettings([recordSeat, ...personaRoles.map((role) => briefPersonaRoleId(selector.briefId, role)), ...personaRoles, briefRoleId(selector.briefId), "workflow-agent"], overrides))
    const { speed: defaultSpeed, ...workflowDefault } = { ...layeredSetting(heldSettings([...personaRoles, "workflow-agent"], profile)), ...authored }
    settings[recordSeat] = person?.model !== undefined ? person : {
      ...workflowDefault,
      ...(person ?? (defaultSpeed === undefined ? {} : { speed: defaultSpeed })),
      ...(person?.effort === undefined && selector.defaultFields === "effort" ? { defaultEffort: authored.effort } : {}),
    }
  }
  return settings
}

/** A workflow agent's settings: its run's, under its own session's. */
export function withInheritedRoles(inherited: RoleAssignmentSnapshot, own: RoleAssignmentSnapshot): RoleAssignmentSnapshot {
  const layered = Object.entries(own.overrides).map(([id, entry]) => [id, layeredSetting([entry, ...heldSettings([id], inherited.overrides)]) ?? entry])
  return { defaults: { ...inherited.defaults, ...own.defaults }, overrides: { ...inherited.overrides, ...Object.fromEntries(layered) } }
}

export function applicableSetting<Setting>(roleId: string, settings: { readonly [roleId: string]: Setting }): Setting | undefined {
  return heldSettings(settingSeats(roleId), settings)[0]
}

/** The seats whose settings `roleId` reads, nearest first. The record seat of an agent that runs as a persona reads
 *  that persona's seats, which serve the agent while its record holds nothing (refer to `activeServingSeat`). */
function settingSeats(roleId: string, personas?: AgentPersonaRoles): readonly string[] {
  const selector = parseBriefRoleId(roleId)
  const role = selector?.personaRole ?? roleId
  const parent = parentRoleId(role)
  if (selector?.personaRole) return [roleId, ...(parent ? [briefPersonaRoleId(selector.briefId, parent)] : []), role, ...(parent ? [parent] : [])]
  if (!selector) return [roleId, ...(parent ? [parent] : [])]
  const personaRoles = selector.definitionId === undefined ? [] : personas?.get(selector.definitionId)?.roles ?? []
  return personaRoles.length > 0
    ? [roleId, ...personaRoles.map((persona) => briefPersonaRoleId(selector.briefId, persona)), ...personaRoles]
    : [roleId, briefRoleId(selector.briefId), "workflow-agent"]
}

/** The entries that `settings` holds for `roleIds`, in their order. */
function heldSettings<Setting>(roleIds: readonly string[], settings: { readonly [roleId: string]: Setting }): readonly Setting[] {
  return roleIds.map((id) => settings[id]).filter((setting) => setting !== undefined)
}

/** What a seat reads of its entries, nearest first. The nearest entry wins as a whole, except that one with no model,
 *  effort, or provider options is a choice of the speed alone: the rest comes from the next entry that states any of
 *  them, so a switch of Fast never fixes a model (PI-MODEL-106). An empty entry chooses standard speed. */
function layeredSetting(entries: readonly RoleSettingEntry[]): RoleSettingEntry | undefined {
  const [nearest] = entries
  if (nearest === undefined) return undefined
  const { speed: _replaced, ...selection } = entries.find((entry) => entry.model !== undefined || entry.effort !== undefined || entry.providerOptions !== undefined) ?? {}
  return { ...selection, ...(nearest.speed === undefined ? {} : { speed: nearest.speed }) }
}

/** Builds authored role policy, leaving absent fields to inherit from the profile. */
export function roleAssignmentEntryFromSelection(
  input: { model: string; effort?: string; speed?: ModelSpeed; providerOptions?: ProviderRequestOptions },
): RoleAssignmentEntry
export function roleAssignmentEntryFromSelection(input: RoleSettingEntry): RoleSettingEntry
export function roleAssignmentEntryFromSelection(input: RoleSettingEntry): RoleSettingEntry {
  return {
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.speed !== undefined ? { speed: input.speed } : {}),
    ...(input.providerOptions !== undefined ? { providerOptions: input.providerOptions } : {}),
  }
}

/** Groups one eligibility decision's effective model IDs for role previews. */
export function enabledModelsFromEligibility(entries: Iterable<readonly [string, PickerModelEligibility]>): ReadonlyMap<ModelFamily, ReadonlySet<string>> {
  const available = new Map<ModelFamily, Set<string>>()
  for (const [modelId, eligibility] of entries) {
    if (eligibility.transport === undefined) continue
    const family = offeringTransportFamily(eligibility.transport)
    const models = available.get(family) ?? new Set<string>()
    models.add(modelId)
    available.set(family, models)
  }
  return available
}

/** Computes a transient preview. Callers must not persist this resolved map as session policy. */
export async function captureRoleAssignments(deps: MaterializeRoleSnapshotDeps): Promise<RoleAssignments> {
  const roles = deps.config !== undefined
    ? await resolveCurrentRoles({ ...deps, additionalRoleIds: deps.personaRoleIds, authProfileId: deps.activeProfileId === undefined ? undefined : () => deps.activeProfileId ?? "" })
    : await resolveCurrentRoles({ ...deps, additionalRoleIds: deps.personaRoleIds })
  return Object.fromEntries([...roles].map(([roleId, role]) => [roleId, roleAssignmentEntryFromSelection(role)]))
}

/** Installs empty authored settings once, without catalog reads or generated defaults. */
export async function ensureSessionRoleSnapshot(deps: {
  manager: {
    read(id: string): Promise<{ roleAssignments?: RoleAssignmentSnapshot } | null>
    captureRolesIfAbsent(id: string, roles: RoleSettings): Promise<boolean>
  }
  sessionId: string
}): Promise<RoleSettings> {
  const session = await deps.manager.read(deps.sessionId)
  if (!session) throw new Error(`Session not found: ${deps.sessionId}`)
  if (session.roleAssignments) return effectiveRoleAssignments(session.roleAssignments)
  await deps.manager.captureRolesIfAbsent(deps.sessionId, {})
  const current = await deps.manager.read(deps.sessionId)
  if (!current) throw new Error(`Session not found: ${deps.sessionId}`)
  return effectiveRoleAssignments(current.roleAssignments ?? { defaults: {}, overrides: {} })
}

/** Previews the same authored policy as requests, using the picker's admitted catalog.
 * Only `requestedRoleIds` resolve. A request resolves a brief seat only when a
 * setting names it, so a preview never generates one either: an unset seat
 * falls through to the next seat that its agent reads. */
export function previewSessionRoles(snapshot: RoleAssignmentSnapshot, profileRoles: FlywheelConfig["profiles"][string]["roles"], available: ReadonlyMap<ModelFamily, ReadonlySet<string>>, options: RoleResolutionOptions, requestedRoleIds: Iterable<string>, personas?: AgentPersonaRoles): Promise<ResolvedRoles> {
  const operation = beginTierResolutionOperation(options)
  const requested = new Set(requestedRoleIds)
  const generated = [...requested].filter((roleId) => parseBriefRoleId(roleId) === undefined)
  return resolveSessionSettings(snapshot, profileRoles, (roleId, setting) => resolveRoleFromModels(roleId, setting, available, operation), generated, requested, undefined, personas)
}

export async function resolveSessionSettings(snapshot: RoleAssignmentSnapshot, profileRoles: FlywheelConfig["profiles"][string]["roles"], resolve: (roleId: string, setting: RoleSetting) => Promise<ResolvedRole | undefined>, additionalRoleIds: Iterable<string>, onlyRoleIds?: ReadonlySet<string>, inherited?: RoleAssignmentSnapshot, personas?: AgentPersonaRoles): Promise<ResolvedRoles> {
  const profile = Object.fromEntries(Object.entries(profileRoles).filter(([id]) => parseBriefRoleId(id) === undefined).map(([id, role]) => [id, {
    model: role.model, effort: role.effort, speed: role.speed, providerOptions: role.provider_options,
  }]))
  const settings = effectiveRoleAssignments(inherited ? withInheritedRoles(inherited, snapshot) : snapshot, profile, personas)
  const ids = new Set([...registeredRoleIds(additionalRoleIds), ...Object.keys(settings)])
  const roles = new Map<RoleId, ResolvedRole>()
  for (const roleId of ids) {
    if (onlyRoleIds && !onlyRoleIds.has(roleId)) continue
    const setting: EffectiveRoleSetting = applicableSetting(roleId, settings) ?? applicableSetting(roleId, profile) ?? {}
    // A record's agents run as its persona, so its coded preferences are the persona's.
    const selector = parseBriefRoleId(roleId)
    const codedRole = selector?.personaRole ?? (selector?.definitionId === undefined ? undefined : personas?.get(selector.definitionId)?.roles[0]) ?? roleId
    const role = await resolve(codedRole, { model: setting.model, effort: setting.effort, defaultEffort: setting.defaultEffort, speed: setting.speed, provider_options: setting.providerOptions })
    if (role) roles.set(roleId, {
      ...role,
      roleId,
      setting,
      ...(applicableSetting(roleId, snapshot.overrides) ? { settingScope: "session" as const } : applicableSetting(roleId, profile) ? { settingScope: "profile" as const } : {}),
    })
  }
  return roles
}
