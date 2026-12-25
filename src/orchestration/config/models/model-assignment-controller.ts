import { resolveAuthContext } from "../../../infra/providers/auth/auth-context.js";
import { installedCredentialProviderIds } from "../../module-contract/module-composition.js";
import { credentialSlotClassifier } from "../../module-contract/module-catalog.js";
import { effortOptionsForMetadata } from "../../../infra/providers/llm/models/model-compat.js";
import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js";
import { resolveEnabledProviderModelCatalog } from "./model-assignment-providers.js";
import type {
  EffortOptionRow,
  ModelAssignmentExpected,
  ModelAssignmentPatch,
  ModelAssignmentRow,
  ModelOptionRow,
  ModelSelectionSlot,
  RuntimeSaveModelEffortMutation,
} from "../../../protocol/auth/model-assignment-protocol-types.js";
import type { ModelConfigDeps, ModelPickerConfigDeps } from "./model-assignment-types.js";
import type { FlywheelConfig } from "../schema/schema.js";
import {
  authoredSlotSetting,
  coerceEffort,
  inheritsAssignment,
  listEffortOptionsForSlot,
  listModelAssignments,
  listModelOptionsForSlot,
  resetRoleAssignmentsToDetectedDefaults,
  normalizeAssignmentPatch,
  resolveModelAssignment,
} from "./model-assignments.js";
import { saveModelAssignment } from "./model-selection.js";
import { knownModelInfo } from "./role-resolution.js";
import { roleSlot, slotLabel, type AgentPersonaRoles } from "./role-selection.js";
import type { RoleSettingEntry as RoleAssignmentEntry, RoleSettings, RoleAssignments, RoleAssignmentSnapshot } from "../../session/metadata/schemas.js";
import { ensureSessionRoleSnapshot, captureRoleAssignments, withInheritedRoles } from "./session-role-resolver.js";
import { briefRoleId, isProfileModelRole, parseBriefRoleId } from "../../../protocol/auth/brief-role-id.js";
import { Schema } from "effect";

/** Persistent brief seats are retained for compatibility, not editable defaults. */
class PerBriefDefaultsRetiredError extends Schema.TaggedError<PerBriefDefaultsRetiredError>()(
  "PerBriefDefaultsRetiredError",
  { message: Schema.String },
) {}

/** The store travels inside the session variant so a session-scoped
 *  controller cannot be constructed without it. */
type AssignmentScope = { kind: "defaults" } | {
  kind: "session"; sessionId: string; roleCaptureStore: RoleCaptureStore;
} | {
  kind: "workflow-agent"; sessionId: string; roleCaptureStore: RoleCaptureStore;
  inheritedRoles: RoleAssignmentSnapshot;
  /** The persona roles of each agent record of the run, which its record seats read. */
  personas: AgentPersonaRoles;
} | {
  /** A workflow run's own settings: `roleCaptureStore` reads and writes the
   *  run's role assignments under the workflow id. */
  kind: "workflow"; workflowId: string; roleCaptureStore: RunSettingsStore;
  personas: AgentPersonaRoles;
};

export interface RoleCaptureStore {
  read(id: string): Promise<{ readonly kind?: string; roleAssignments?: RoleAssignmentSnapshot } | null>;
  updateRoleAssignment(id: string, roleId: string, assignment: RoleAssignmentEntry): Promise<boolean>;
  removeRoleAssignment(id: string, roleId: string): Promise<boolean>;
  replaceRoleSnapshot(id: string, roles: RoleSettings, overrides?: RoleSettings): Promise<boolean>;
  captureRolesIfAbsent(id: string, roles: RoleSettings): Promise<boolean>;
}

/** The role store of a workflow run's settings, which also clears several
 *  of the person's choices in one edit. */
export interface RunSettingsStore extends RoleCaptureStore {
  /** Removes the run's overrides of `roleIds` in one edit; false when the
   *  run held none of them. */
  removeRoleAssignments(id: string, roleIds: readonly string[]): Promise<boolean>;
}

export interface ModelAssignmentControllerDeps {
  /** Account and config injection every assignment read and write derives
   *  its paths from. */
  configDeps: ModelPickerConfigDeps & { readonly authProfileId: () => string };
  scope?: AssignmentScope;
  afterGlobalConfigWrite?: () => Promise<FlywheelConfig>;
}

interface SaveEffortResult {
  label: string;
}

type SpeedChoice = NonNullable<RuntimeSaveModelEffortMutation["speed"]>;

const speedField = (speed: SpeedChoice | undefined) => speed === "fast" ? { speed } : {};

export interface ModelAssignmentController {
  loadAssignments(slots: readonly ModelSelectionSlot[]): Promise<readonly ModelAssignmentRow[]>;
  listModelOptions(slot: ModelSelectionSlot): Promise<readonly ModelOptionRow[]>;
  listEffortOptions(slot: ModelSelectionSlot, model: string | null): Promise<readonly EffortOptionRow[]>;
  /** A save that writes the profile config refuses an `expected` entry that the file no longer holds. An absent
   *  `speed` keeps the seat's speed (PI-MODEL-106), and a seat that returns to what it inherits keeps none. */
  saveEffort(slot: ModelSelectionSlot, model: string | null, effort: ModelAssignmentPatch["effort"], expected: ModelAssignmentExpected, speed?: SpeedChoice): Promise<SaveEffortResult>;
  /** Saves the seat's speed alone. The seat keeps the model and effort that were authored for it, so a seat that nobody
   *  set one for keeps following what it inherits. A write of the profile config refuses a stale `expected` entry. */
  saveSpeed(slot: ModelSelectionSlot, speed: SpeedChoice, expected: ModelAssignmentExpected): Promise<SaveEffortResult>;
  /** Resets roles to their detected defaults and answers for `slots`. A reset of the profile config clears only the
   *  roles of `slots` that `resets` names, and refuses it when one of them no longer holds its `expected` entry (a
   *  role that `expected` does not name is expected to hold none). A reset of a session snapshot clears every role
   *  that `resets` names and compares nothing. A role that `resets` does not name keeps its saved value. */
  resetDefaults(slots: readonly ModelSelectionSlot[], resets: (roleId: string) => boolean, expected: { readonly [roleId: string]: ModelAssignmentExpected }): Promise<readonly ModelAssignmentRow[]>;
}

/** A controller of one session's own seats, which can also switch a seat's speed. */
export interface SessionModelAssignmentController extends ModelAssignmentController {
  /** Turns Fast on for the seat, or off when it is on, as `saveSpeed` does, and answers the new choice. */
  toggleSpeed(slot: ModelSelectionSlot): Promise<SpeedChoice>;
}

export function createModelAssignmentController(
  deps: ModelAssignmentControllerDeps,
): ModelAssignmentController {
  const scope = deps.scope ?? { kind: "defaults" };
  if (scope.kind === "defaults") return createDefaultsController(deps);
  if (scope.kind === "workflow") return createWorkflowRunController(scope, deps);
  return createSessionModelAssignmentController({ ...deps, scope });
}

export function createSessionModelAssignmentController(deps: ModelAssignmentControllerDeps & { readonly scope: Extract<AssignmentScope, { kind: "session" | "workflow-agent" }> }): SessionModelAssignmentController {
  const { scope } = deps;
  return createSessionController(scope.sessionId, scope.roleCaptureStore, deps, scope.kind === "workflow-agent" ? scope : undefined);
}

export function loadGlobalDefaultRoles(configDeps: ModelConfigDeps): Promise<RoleAssignments> {
  return materializeDefaultRoleSnapshot(configDeps);
}

function createDefaultsController(deps: ModelAssignmentControllerDeps): ModelAssignmentController {
  const { configDeps } = deps;

  // The defaults hold no run, so the record seat of an agent is its brief
  // seat.
  const seatOf = (slot: ModelSelectionSlot) => {
    const selector = parseBriefRoleId(slot.roleId);
    return selector?.definitionId === undefined ? slot : roleSlot(briefRoleId(selector.briefId));
  };

  async function loadAssignments(slots: readonly ModelSelectionSlot[]): Promise<readonly ModelAssignmentRow[]> {
    const rows = await listModelAssignments({ ...configDeps, slots: slots.map(seatOf) });
    return rows.map((row, index) => ({ ...row, slot: slots[index] ?? row.slot }));
  }

  const refuseBriefDefault = (slot: ModelSelectionSlot): void => {
    if (slot.roleId.startsWith("brief.")) {
      throw new PerBriefDefaultsRetiredError({
        message: "Per-brief defaults are retired. Set the Workflow Agent default, or set this agent's model in its workflow session.",
      });
    }
  };

  return {
    loadAssignments,
    async listModelOptions(slot) {
      return (await listModelOptionsForSlot(seatOf(slot), configDeps)).map((row) => ({ ...row, slot }));
    },
    async listEffortOptions(slot, model) {
      return (await listEffortOptionsForSlot(seatOf(slot), model, configDeps)).map((row) => ({ ...row, slot }));
    },
    async saveEffort(slot, model, effort, expected, speed) {
      refuseBriefDefault(slot);
      return writeProfileRole(slot, profilePatch(slot, model, effort, speed, expected, configDeps), expected, deps);
    },
    async saveSpeed(slot, speed, expected) {
      refuseBriefDefault(slot);
      return writeProfileRole(slot, speedPatch(speed), expected, deps);
    },
    async resetDefaults(slots, resets, expected) {
      await resetRoleAssignmentsToDetectedDefaults(configDeps, slots.filter((slot) => resets(slot.roleId)), expected);
      const config = await deps.afterGlobalConfigWrite?.() ?? configDeps.config;
      return listModelAssignments({ ...configDeps, config, slots });
    },
  };
}

/** Writes one role of the profile config and publishes the change. */
async function writeProfileRole(slot: ModelSelectionSlot, patch: ModelAssignmentPatch, expected: ModelAssignmentExpected, { configDeps, afterGlobalConfigWrite }: ModelAssignmentControllerDeps): Promise<SaveEffortResult> {
  await saveModelAssignment(slot, patch, expected, configDeps);
  await afterGlobalConfigWrite?.();
  return { label: slotLabel(slot) };
}

const speedPatch = (speed: SpeedChoice): ModelAssignmentPatch => ({ speed: speed === "fast" ? speed : null });

/** One save of the profile config as the fields it changes. An entry that exists keeps its speed untouched. A new entry
 *  masks what the seat inherited, so it takes that speed with it. */
function profilePatch(slot: ModelSelectionSlot, model: string | null, effort: ModelAssignmentPatch["effort"], speed: SpeedChoice | undefined, expected: ModelAssignmentExpected, configDeps: ModelConfigDeps): ModelAssignmentPatch {
  const patch = normalizeAssignmentPatch({ model, effort });
  if (model === null && effort == null && inheritsAssignment(slot)) return { ...patch, speed: null };
  if (speed !== undefined) return { ...patch, ...speedPatch(speed) };
  return expected.kind === "absent" ? { ...patch, ...speedField(authoredSlotSetting(slot, configDeps).speed) } : patch;
}

function createSessionController(
  sessionId: string,
  roleCaptureStore: RoleCaptureStore,
  deps: ModelAssignmentControllerDeps,
  run?: { readonly inheritedRoles?: RoleAssignmentSnapshot; readonly personas: AgentPersonaRoles },
): SessionModelAssignmentController {
  const { configDeps } = deps;
  const inheritedRoles = run?.inheritedRoles;
  // One auth snapshot for this controller's life, resolved on first use: every
  // list and save below answers from the same credentials, and a credential
  // helper runs at most once for them.
  const authDirectory = configDeps.authDirectory();
  const auth = configDeps.auth
    ? Promise.resolve(configDeps.auth)
    : resolveAuthContext({ authDir: authDirectory, resolveKey: configDeps.resolveKey, credentialProviderIds: installedCredentialProviderIds(), credentialSlotClassifier: credentialSlotClassifier(configDeps.moduleSelection()) });
  const readOwn = async (): Promise<RoleAssignmentSnapshot> => {
    const transient = await ensureSessionRoleSnapshot({
      manager: roleCaptureStore,
      sessionId,
    });
    return (await roleCaptureStore.read(sessionId))?.roleAssignments ?? { defaults: {}, overrides: transient };
  };
  /** The session's settings over those of its run. */
  const overRun = (own: RoleAssignmentSnapshot): RoleAssignmentSnapshot => inheritedRoles ? withInheritedRoles(inheritedRoles, own) : own;
  const readSnapshot = async (): Promise<RoleAssignmentSnapshot> => overRun(await readOwn());
  /** A session holds no entry of its own for a profile model role, so its saves write the profile config. */
  const savesToProfile = (slot: ModelSelectionSlot): boolean => isProfileModelRole(slot.roleId) && !inheritedRoles;

  async function snapshotConfigDeps(
    roleAssignments: RoleAssignmentSnapshot,
    slots?: readonly ModelSelectionSlot[],
  ): Promise<ModelPickerConfigDeps> {
    return {
      ...configDeps,
      ...(slots ? { slots } : {}),
      auth: await auth,
      sessionRoleAssignments: roleAssignments,
      ...(run === undefined ? {} : { agentPersonas: run.personas }),
      persistConfig: false,
    };
  }

  async function loadAssignments(slots: readonly ModelSelectionSlot[]): Promise<readonly ModelAssignmentRow[]> {
    const snapshot = await readSnapshot();
    return listModelAssignments(await snapshotConfigDeps(snapshot, slots));
  }

  const authoredSpeed = async (slot: ModelSelectionSlot, own: RoleAssignmentSnapshot) => authoredSlotSetting(slot, await snapshotConfigDeps(overRun(own))).speed;

  /** Sets the speed in the session's own entry of the seat, and copies nothing that the seat inherits into it. */
  async function setSpeed(slot: ModelSelectionSlot, speed: SpeedChoice): Promise<void> {
    const own = await readOwn();
    const { [slot.roleId]: entry, ...others } = own.overrides;
    const { speed: _replaced, ...kept } = entry ?? {};
    // An entry that held Fast alone goes, unless an empty one must hide an inherited Fast.
    if (speed === "standard" && Object.keys(kept).length === 0 && await authoredSpeed(slot, { ...own, overrides: others }) === undefined) {
      await roleCaptureStore.removeRoleAssignment(sessionId, slot.roleId);
    } else await roleCaptureStore.updateRoleAssignment(sessionId, slot.roleId, { ...kept, ...speedField(speed) });
  }

  return {
    loadAssignments,
    async toggleSpeed(slot) {
      const speed = await authoredSpeed(slot, await readOwn()) === undefined ? "fast" : "standard";
      await setSpeed(slot, speed);
      return speed;
    },
    async saveSpeed(slot, speed, expected) {
      if (savesToProfile(slot)) return writeProfileRole(slot, speedPatch(speed), expected, deps);
      await setSpeed(slot, speed);
      return { label: slotLabel(slot) };
    },
    async listModelOptions(slot) {
      return listModelOptionsForSlot(slot, await snapshotConfigDeps(await readSnapshot()));
    },
    async listEffortOptions(slot, model) {
      return listEffortOptionsForSlot(slot, model, await snapshotConfigDeps(await readSnapshot()));
    },
    async saveEffort(slot, model, effort, expected, speed) {
      const snapshot = await readSnapshot();
      if (savesToProfile(slot)) return writeProfileRole(slot, profilePatch(slot, model, effort, speed, expected, configDeps), expected, deps);
      if (model === null) {
        if (inheritedRoles || inheritsAssignment(slot)) {
          await roleCaptureStore.removeRoleAssignment(sessionId, slot.roleId);
          return { label: slotLabel(slot) };
        }
        throw new Error("This role cannot inherit a model assignment");
      }
      if (effort == null) throw new Error("Effort is required for session role assignment");
      // Effort-only change (same model): keep the existing provider request
      // options; the user configured them for this model, and an effort edit
      // is not a request to drop them. A model change starts clean.
      const scoped = await snapshotConfigDeps(snapshot);
      const saved = snapshot.overrides[slot.roleId] ?? snapshot.defaults[slot.roleId];
      const existing = saved?.model === model ? saved : await resolveModelAssignment(slot, scoped);
      const carried = existing?.model === model && existing.providerOptions
        ? { providerOptions: existing.providerOptions }
        : {};
      await roleCaptureStore.updateRoleAssignment(
        sessionId,
        slot.roleId,
        { model, effort, ...speedField(speed ?? authoredSlotSetting(slot, scoped).speed), ...carried },
      );
      return { label: slotLabel(slot) };
    },
    async resetDefaults(slots, resets) {
      const snapshot = (await roleCaptureStore.read(sessionId))?.roleAssignments;
      const kept = (roles: RoleSettings = {}): RoleSettings => Object.fromEntries(Object.entries(roles).filter(([roleId]) => !resets(roleId)));
      await roleCaptureStore.replaceRoleSnapshot(sessionId, kept(snapshot?.defaults), kept(snapshot?.overrides));
      return loadAssignments(slots);
    },
  };
}

/** The record seats of a workflow run read and write the run's settings as a
 *  session controller reads and writes a session's, with no run beneath
 *  them. Each row names its agent record, and its `modelSource` says whether
 *  the person chose the seat's pair for the run (`explicit`) or the workflow
 *  and the profile set it (`default`). While no model can serve the run's
 *  profile, a record that the person chose a pair for still shows that
 *  pair, which its agents start with once a model can serve. A reset clears
 *  only the person's choices of `slots`; the workflow's own defaults stay. */
function createWorkflowRunController(
  scope: Extract<AssignmentScope, { kind: "workflow" }>,
  deps: ModelAssignmentControllerDeps,
): ModelAssignmentController {
  const { workflowId, roleCaptureStore: store } = scope;
  const seats = createSessionController(workflowId, store, deps, { personas: scope.personas });
  const recordLabel = (slot: ModelSelectionSlot) => parseBriefRoleId(slot.roleId)?.definitionId ?? slotLabel(slot);
  async function loadAssignments(slots: readonly ModelSelectionSlot[]): Promise<readonly ModelAssignmentRow[]> {
    // The rows and their sources read one snapshot of the run's settings.
    const run = await store.read(workflowId);
    const overrides = run?.roleAssignments?.overrides ?? {};
    const resolved = await createSessionController(workflowId, { ...store, read: async () => run }, deps, { personas: scope.personas }).loadAssignments(slots);
    const rows = new Map(resolved.map((row) => [row.slot.roleId, row]));
    return slots.flatMap((slot): ModelAssignmentRow[] => {
      const row = rows.get(slot.roleId);
      const chosen = overrides[slot.roleId];
      if (row !== undefined) return [{ ...row, label: recordLabel(slot), modelSource: chosen === undefined ? "default" : "explicit" }];
      return chosen?.model === undefined ? [] : [{
        slot, label: recordLabel(slot), model: chosen.model, ...speedField(chosen.speed),
        ...(effortOptionsForMetadata(knownModelInfo(chosen.model, deps.configDeps)).length === 0 ? {} : { effort: coerceEffort(chosen.effort) }),
        modelSource: "explicit", matchesInheritedPair: false, configured: { kind: "absent" },
      }];
    });
  }
  return {
    ...seats,
    loadAssignments,
    async saveEffort(slot, model, effort, expected, speed) {
      await seats.saveEffort(slot, model, effort, expected, speed);
      return { label: recordLabel(slot) };
    },
    async saveSpeed(slot, speed, expected) {
      await seats.saveSpeed(slot, speed, expected);
      return { label: recordLabel(slot) };
    },
    async resetDefaults(slots, resets) {
      await store.removeRoleAssignments(workflowId, slots.flatMap(({ roleId }) => resets(roleId) ? [roleId] : []));
      return loadAssignments(slots);
    },
  };
}

/** A boundary with no published eligibility projection (a one-shot run) lists
 *  the enabled catalog itself, which reads the profile's credentials; the
 *  runtime supplies `availableModels` from the eligibility it already holds. */
async function listEnabledModels(configDeps: ModelConfigDeps): Promise<ReadonlyMap<ModelFamily, ReadonlySet<string>>> {
  const auth = configDeps.auth ?? await resolveAuthContext({ authDir: configDeps.authDirectory(), resolveKey: configDeps.resolveKey, credentialProviderIds: installedCredentialProviderIds(), credentialSlotClassifier: credentialSlotClassifier(configDeps.moduleSelection()) });
  return (await resolveEnabledProviderModelCatalog({ ...configDeps, auth })).enabledModels;
}

async function materializeDefaultRoleSnapshot(configDeps: ModelConfigDeps): Promise<RoleAssignments> {
  return captureRoleAssignments({
    userDataRoot: configDeps.userDataRoot,
    config: configDeps.config,
    availableModels: configDeps.availableModels ?? await listEnabledModels(configDeps),
    modelInfos: configDeps.modelInfos,
    selectedModelRoutes: configDeps.selectedModelRoutes,
    activeProfileId: configDeps.authProfileId?.(),
    personaRoleIds: configDeps.configValidity?.roleIds,
  });
}
