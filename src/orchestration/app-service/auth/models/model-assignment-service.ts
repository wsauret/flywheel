import type { RoleAssignments, RoleAssignmentSnapshot } from "../../../session/metadata/schemas.js"
import { type FirstPartyModuleSnapshot, workflowRunReader, workflowRunWriter } from "../../../module-contract/module-catalog.js"
import { declaredAgentRecords } from "../../../../workflows/run/declared-agent-records.js"
import { agentPersonas, installedPersonaRole } from "../../../session/metadata/frontend-attempts.js"
import type { RuntimeModelRolesResult } from "../../../../protocol/auth/model-role-protocol-types.js"
import { modelRoleAdmission, publishedModelRoles } from "./model-role-projection.js"
import type { ModelPickerConfigDeps } from "../../../config/models/model-assignment-types.js"
import type { FlywheelConfig } from "../../../config/schema/schema.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { EffortSchema } from "../../../../infra/definitions/workflow/workflow-types.js"
import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { AsyncEventWriter, AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import {
  createModelAssignmentController,
  createSessionModelAssignmentController,
  loadGlobalDefaultRoles,
  type ModelAssignmentController,
  type RoleCaptureStore,
  type RunSettingsStore,
} from "../../../config/models/model-assignment-controller.js"
import { ensureDurableChatSession } from "../../supervisor/actor/session-chat-durability.js"
import type { DefinitionAvailabilityOwner } from "../../../config/policy/definition-availability.js"
import { isProfileModelRole } from "../../../../protocol/auth/brief-role-id.js"
import type { SessionManager } from "../../../session/manager.js"
import type { SessionStore } from "../../../session-store/types.js"
import { personaRoleIds } from "../../../../workflows/definitions/definition-registry.js"
import type { PersonaRegistryRevision } from "../../../../workflows/agents/registry.js"
import type { ConfigValidity } from "../../../config/writer.js"
import type {
  EffortOptionRow,
  ModelAssignmentRow,
  ModelOptionRow,
  ModelSelectionSlot,
  RuntimeEffortOptionsQuery,
  RuntimeGlobalDefaultRolesResult,
  RuntimeModelAssignmentsQuery,
  RuntimeModelAssignmentScope,
  RuntimeModelOptionsQuery,
  RuntimeResetModelAssignmentsMutation,
  RuntimeResetModelAssignmentsResult,
  RuntimeSaveModelEffortMutation,
  RuntimeSaveModelEffortResult,
} from "../../../../protocol/auth/model-assignment-protocol-types.js"
const SESSION_ALREADY_EXISTS = "Session already exists:"
const DEFAULTS_SCOPE = { kind: "defaults" } as const


export interface RuntimeModelAssignmentService {
  loadAssignments(query: RuntimeModelAssignmentsQuery): Promise<readonly ModelAssignmentRow[]>
  listModelOptions(query: RuntimeModelOptionsQuery): Promise<readonly ModelOptionRow[]>
  listEffortOptions(query: RuntimeEffortOptionsQuery): Promise<readonly EffortOptionRow[]>
  saveEffort(command: RuntimeSaveModelEffortMutation): Promise<RuntimeSaveModelEffortResult>
  /** Switches Fast for one seat of a session alone, and answers the new choice. */
  toggleSpeed(sessionId: string, slot: ModelSelectionSlot): Promise<"fast" | "standard">
  resetDefaults(command: RuntimeResetModelAssignmentsMutation): Promise<RuntimeResetModelAssignmentsResult>
  globalDefaultRoles(): Promise<RuntimeGlobalDefaultRolesResult>
  /** Every currently listed model role, with the metadata a client needs to
   *  present them. Published rather than importable: the registry sits behind
   *  imports that reach Bun. */
  modelRoles(): Promise<RuntimeModelRolesResult>
}

interface RuntimeModelAssignmentServiceDeps {
  readonly roleCaptureStore: RoleCaptureStore & Pick<SessionManager, "createChat" | "read" | "commitWorkflow">
  readonly sessionStore: Pick<SessionStore, "get">
  readonly projectRoot: string
  readonly stateDir: ProjectStateDir
  /** Supplies the admitted profile's immutable model catalogs and picker projection. */
  readonly configDepsForScope: (scope: RuntimeModelAssignmentScope) => ModelPickerConfigDeps & { readonly authProfileId: () => string }
  readonly moduleSelection: FirstPartyModuleSnapshot
  readonly eventStore: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  /** Published availability projection (ARCH-STRUCTURE-026, ARCH-STRUCTURE-044). The client sends the slots it
   *  renders; this service answers, saves, and resets only the ones that the current selection admits, so no
   *  roster copies a capability flag. */
  readonly availability: Pick<DefinitionAvailabilityOwner, "snapshot">
  /** Current immutable config snapshot owned by the runtime config owner. */
  readonly config: () => FlywheelConfig
  /** Publishes a completed defaults write before any dependent read. */
  readonly refreshConfig: () => Promise<FlywheelConfig>
  readonly materializeDefaults?: () => Promise<RoleAssignments>
  /** The admitted runtime checks the session owner against the current default before either write. */
  readonly admitCompoundWrite?: () => void

  readonly prepareModelEligibility?: () => Promise<void>
}

/** Only persona roles have a complete pruning authority. Workflow files can use any brief id.
 *  A user or project persona file that failed to load hides the role it declares, so its
 *  path makes the authority incomplete; the registry already warned about the file. */
function modelConfigValidity(
  revision: Pick<PersonaRegistryRevision, "personas" | "resolutions">,
): ConfigValidity {
  return {
    roleIds: personaRoleIds(revision.personas),
    unloadedPersonaFiles: revision.resolutions.flatMap((resolution) =>
      resolution.diagnostics.flatMap((diagnostic) => diagnostic.kind === "rejected" ? [diagnostic.source.path] : [])),
  }
}

export function createRuntimeModelAssignmentService(deps: RuntimeModelAssignmentServiceDeps): RuntimeModelAssignmentService {
  const prepareModelEligibility = () => deps.prepareModelEligibility?.() ?? Promise.resolve()
  const admission = () => modelRoleAdmission(deps.moduleSelection(), deps.availability.snapshot())
  const modelRoles = () => publishedModelRoles(admission())
  const configDeps = (scope: RuntimeModelAssignmentScope = DEFAULTS_SCOPE): ModelPickerConfigDeps & { readonly authProfileId: () => string } => {
    const revision = deps.availability.snapshot().definitionRevision
    return {
      ...deps.configDepsForScope(scope),
      config: deps.config(),
      configValidity: modelConfigValidity(revision.personaRevision),
    }
  }
  // The global defaults are a value of their inputs: the configured roles, the
  // persona roles of the definition revision, and the admitted profile's
  // enabled models and model metadata. Every auth publication, config write,
  // and skill reload refreshes the chat default through here with fresh
  // snapshot identities, so the inputs are compared by content: the
  // resolution runs once per change of an input.
  let heldDefaults: { readonly inputs: string; readonly roles: Promise<RoleAssignments> } | undefined
  const loadDefaults = (): Promise<RoleAssignments> => {
    if (deps.materializeDefaults) return deps.materializeDefaults()
    const scoped = configDeps()
    const inputs = defaultRoleInputs(scoped)
    if (heldDefaults?.inputs === inputs) return heldDefaults.roles
    const roles = loadGlobalDefaultRoles(scoped)
    const held = { inputs, roles }
    heldDefaults = held
    roles.catch(() => { if (heldDefaults === held) heldDefaults = undefined })
    return roles
  }
  const materializeDefaults = async () => {
    await prepareModelEligibility()
    return loadDefaults()
  }
  // The run policy and the persona roles that a workflow agent's record seats read.
  const runSeats = async (workflowId: string) => {
    const runs = workflowRunReader(deps.eventStore)
    const run = await runs.read(workflowId)
    return run && {
      inheritedRoles: run.roleAssignments,
      personas: agentPersonas(await runs.readDefinitionLineage(workflowId), installedPersonaRole(deps.availability.snapshot().definitionRevision.personas)),
    }
  }
  // A workflow scope addresses only the record seats that its run declares,
  // while the run can still start an agent: a run that is gone, deleted, or
  // completed has none (PI-INTERACTION-022).
  const workflowSeats = async (workflowId: string) => {
    const runs = workflowRunReader(deps.eventStore)
    const run = await runs.readOpen(workflowId)
    if (!run) throw new Error(`This workflow has ended or no longer exists: ${workflowId}`)
    const lineage = await runs.readDefinitionLineage(workflowId)
    return {
      roleIds: new Set(declaredAgentRecords(lineage, run.workflowDefinitionId).map(({ roleId }) => roleId)),
      personas: agentPersonas(lineage, installedPersonaRole(deps.availability.snapshot().definitionRevision.personas)),
    }
  }
  const controller = async (scope: RuntimeModelAssignmentsQuery["scope"], slots: readonly ModelSelectionSlot[] = []) => {
    if (scope.kind === "workflow") {
      const { roleIds, personas } = await workflowSeats(scope.workflowId)
      const unknown = slots.find((slot) => !roleIds.has(slot.roleId))
      if (unknown !== undefined) throw new Error(`This workflow declares no agent record with the seat ${unknown.roleId}`)
      await prepareModelEligibility()
      return createModelAssignmentController({
        scope: { kind: "workflow", workflowId: scope.workflowId, roleCaptureStore: runSettingsStore(deps.eventStore, deps.roleCaptureStore), personas },
        configDeps: configDeps(scope),
        afterGlobalConfigWrite: deps.refreshConfig,
      })
    }
    if (scope.kind === "session") return sessionController(scope)
    await prepareModelEligibility()
    return createModelAssignmentController({ scope, configDeps: configDeps(scope), afterGlobalConfigWrite: deps.refreshConfig })
  }
  const sessionController = async (scope: Extract<RuntimeModelAssignmentScope, { kind: "session" }>) => {
    await prepareModelEligibility()
    await ensureSessionScopeBacked(scope, deps)
    const manager: Pick<SessionManager, "read"> = deps.roleCaptureStore
    const session = await manager.read(scope.sessionId)
    const run = session?.kind === "workflow-agent" ? await runSeats(session.workflowMembership.workflowId) : null
    return createSessionModelAssignmentController({
      scope: run
        ? { kind: "workflow-agent", sessionId: scope.sessionId, roleCaptureStore: deps.roleCaptureStore, ...run }
        : { kind: "session", sessionId: scope.sessionId, roleCaptureStore: deps.roleCaptureStore },
      configDeps: configDeps(scope),
      afterGlobalConfigWrite: deps.refreshConfig,
    })
  }

  const compoundDefaults = () => {
    deps.admitCompoundWrite?.()
    return controller(DEFAULTS_SCOPE)
  }

  const assignable = (slots: readonly ModelSelectionSlot[]): readonly ModelSelectionSlot[] => {
    const { admits } = admission()
    return slots.filter((slot) => admits(slot.roleId))
  }
  // A request for the seat of an agent type that is off changes and lists nothing (PI-CAP-022).
  const refuseTurnedOff = (slot: ModelSelectionSlot): void => {
    const refusal = admission().typeRefusal(slot.roleId)
    if (refusal !== undefined) throw new Error(`The model of ${slot.roleId} cannot be listed or set: ${refusal}`)
  }

  return {
    async loadAssignments(query) {
      const slots = assignable(query.slots)
      return (await controller(query.scope, slots)).loadAssignments(slots)
    },
    async listModelOptions(query) {
      refuseTurnedOff(query.slot)
      return (await controller(query.scope, [query.slot])).listModelOptions(query.slot)
    },
    async listEffortOptions(query) {
      refuseTurnedOff(query.slot)
      return (await controller(query.scope, [query.slot])).listEffortOptions(query.slot, query.model)
    },
    async saveEffort(command) {
      const { slot, model, effort } = command
      refuseTurnedOff(slot)
      const save = seatSave(command)
      if (command.scope.kind === "defaults-and-session" && (await deps.roleCaptureStore.read(command.scope.sessionId))?.kind === "workflow-agent") {
        return save(await controller({ kind: "session", sessionId: command.scope.sessionId }))
      }
      if (command.scope.kind === "defaults-and-session" && isProfileModelRole(slot.roleId)) {
        return save(await controller({ kind: "session", sessionId: command.scope.sessionId }))
      }
      if (command.scope.kind !== "defaults-and-session") {
        return save(await controller(command.scope, [slot]))
      }
      const defaults = await save(await compoundDefaults())
      // Effort-inherit on a concrete model has no session-snapshot
      // representation, so the defaults write intentionally stands alone and
      // the open tab keeps its current assignment.
      if (model != null && effort == null) return defaults
      try {
        await save(await controller({ kind: "session", sessionId: command.scope.sessionId }))
        return { label: defaults.label, mirrored: true }
      } catch (err) {
        return { label: defaults.label, warning: `Default saved, but this tab was not updated: ${errorMessage(err)}`, mirrored: false }
      }
    },
    async toggleSpeed(sessionId, slot) {
      refuseTurnedOff(slot)
      return (await sessionController({ kind: "session", sessionId })).toggleSpeed(slot)
    },
    async resetDefaults(command) {
      // A reset changes only the roles that the settings offer: an off role keeps its saved value.
      const { admits } = admission()
      const slots = command.slots.filter((slot) => admits(slot.roleId))
      if (command.scope.kind === "defaults-and-session" && (await deps.roleCaptureStore.read(command.scope.sessionId))?.kind === "workflow-agent") {
        return { rows: await (await controller({ kind: "session", sessionId: command.scope.sessionId })).resetDefaults(slots, admits, command.expected) }
      }
      if (command.scope.kind !== "defaults-and-session") {
        return { rows: await (await controller(command.scope, slots)).resetDefaults(slots, admits, command.expected) }
      }
      const rows = await (await compoundDefaults()).resetDefaults(slots, admits, command.expected)
      try {
        await (await controller({ kind: "session", sessionId: command.scope.sessionId })).resetDefaults(slots, admits, command.expected)
        return { rows, mirrored: true }
      } catch (err) {
        return { rows, warning: `Defaults reset, but this tab was not updated: ${errorMessage(err)}`, mirrored: false }
      }
    },
    async modelRoles() {
      return { roles: modelRoles() }
    },
    async globalDefaultRoles() {
      return runtimeGlobalDefaultRoles(await materializeDefaults())
    },
  }
}

/** The one write that a save asks of each controller in its scope: a model with its effort, or the speed alone. */
function seatSave({ slot, model, effort, speed, expected }: RuntimeSaveModelEffortMutation): (seats: ModelAssignmentController) => Promise<RuntimeSaveModelEffortResult> {
  if (model !== undefined) return (seats) => seats.saveEffort(slot, model, effort, expected, speed)
  if (speed === undefined || effort !== undefined) throw new Error("A model save names a model with its effort, a speed, or both.")
  return (seats) => seats.saveSpeed(slot, speed, expected)
}

async function ensureSessionScopeBacked(
  scope: RuntimeModelAssignmentsQuery["scope"],
  deps: RuntimeModelAssignmentServiceDeps,
): Promise<void> {
  if (scope.kind !== "session" || await deps.roleCaptureStore.read(scope.sessionId)) return

  const entry = deps.sessionStore.get(scope.sessionId)
  if (entry?.kind !== "chat") return

  try {
    await ensureDurableChatSession({
      sessionId: scope.sessionId,
      projectRoot: deps.projectRoot,
      stateDir: deps.stateDir,
      manager: deps.roleCaptureStore,
      eventStore: deps.eventStore,
      projectionReader: deps.eventStore,
      eventWriter: deps.eventWriter,
    }, entry.conversationId)
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith(SESSION_ALREADY_EXISTS)) throw err
    await ensureDurableChatSession({
      sessionId: scope.sessionId,
      projectRoot: deps.projectRoot,
      stateDir: deps.stateDir,
      manager: deps.roleCaptureStore,
      eventStore: deps.eventStore,
      projectionReader: deps.eventStore,
      eventWriter: deps.eventWriter,
    }, entry.conversationId)
  }
}

/** The role store of one workflow run's settings, keyed by workflow id: a
 *  write publishes the run's `roleAssignments` through the run writer, which
 *  commits it only on the settings it read, so a write that a concurrent
 *  commit overtook reads the run again and retries. */
function runSettingsStore(reader: AsyncEventStateReadSurface, manager: Pick<SessionManager, "commitWorkflow">): RunSettingsStore {
  const runs = workflowRunReader(reader)
  const writer = workflowRunWriter(reader, (input) => manager.commitWorkflow(input))
  const edit = async (workflowId: string, change: (roles: RoleAssignmentSnapshot) => RoleAssignmentSnapshot | null): Promise<boolean> => {
    for (;;) {
      let unchanged = false
      const stored = await writer.update(workflowId, (current) => {
        const roleAssignments = change(current.roleAssignments)
        if (roleAssignments === null) unchanged = true
        return roleAssignments && { ...current, roleAssignments }
      })
      if (stored) return true
      if (unchanged) return false
      if (!await runs.read(workflowId)) throw new Error(`Workflow not found: ${workflowId}`)
    }
  }
  const removeRoleAssignments = (workflowId: string, roleIds: readonly string[]) => edit(workflowId, (roles) => {
    if (!roleIds.some((roleId) => roles.overrides[roleId] !== undefined)) return null
    return { ...roles, overrides: Object.fromEntries(Object.entries(roles.overrides).filter(([roleId]) => !roleIds.includes(roleId))) }
  })
  return {
    read: async (workflowId) => {
      const run = await runs.read(workflowId)
      return run && { roleAssignments: run.roleAssignments }
    },
    updateRoleAssignment: (workflowId, roleId, assignment) =>
      edit(workflowId, (roles) => ({ ...roles, overrides: { ...roles.overrides, [roleId]: assignment } })),
    removeRoleAssignment: (workflowId, roleId) => removeRoleAssignments(workflowId, [roleId]),
    removeRoleAssignments,
    replaceRoleSnapshot: (workflowId, defaults, overrides = {}) => edit(workflowId, () => ({ defaults, overrides })),
    // Registration writes a run's role assignments, so there is never one to capture.
    captureRolesIfAbsent: async () => false,
  }
}

/** Everything a defaults resolution reads, as content: the configured roles
 *  and the profile's overlay, the persona roles, the enabled models by family,
 *  and the models with route metadata. */
function defaultRoleInputs(scoped: ModelPickerConfigDeps): string {
  const profileId = scoped.authProfileId?.()
  return JSON.stringify([
    profileId ?? null,
    profileId === undefined ? null : scoped.config.profiles[profileId]?.roles ?? null,
    [...scoped.configValidity?.roleIds ?? []].sort(),
    [...scoped.availableModels ?? []].map(([family, models]) => [family, [...models].sort()]).sort(),
    scoped.eligibilityRevision ?? null,
    [...scoped.modelInfos?.keys() ?? []].sort(),
  ])
}

function runtimeGlobalDefaultRoles(roles: RoleAssignments): RuntimeGlobalDefaultRolesResult {
  if (!roles.chat) return {}
  const { model, effort, speed } = roles.chat
  return { chat: { model, ...(effort === undefined ? {} : { effort: Schema.decodeUnknownSync(EffortSchema)(effort) }), ...(speed === undefined ? {} : { speed }) } }
}
