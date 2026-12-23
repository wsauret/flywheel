import { removeSemanticSubtree, upsertSemanticAssignment } from "../config-assignment.js";
import { moduleIdForSettingControl, selectionPolicyError, type ModuleId } from "../../module-contract/module-catalog.js";
import { moduleSelectionFromConfig, normalizeModuleSelection, workflowsModeOf, decodeModuleState } from "../module-descriptor.js";
import type { WorkflowsMode } from "../../../protocol/runtime/module-protocol-types.js";
import { ConfigStaleWriteError, ConfigWriteError, patchRootField, updateConfigTextAwaited, type ConfigWriteResult, type UpdateModelSelectionOptions } from "../writer.js";

import { MODULE_IDS, MODULE_PRESETS, persistedDisabledModuleIds, persistedEnabledModuleIds } from "../../../protocol/runtime/module-ids.js";
type UnknownObject = { [K in string]: unknown };

/** Add or remove one catalog module without restating the rest of the selection.
 *
 * The stated selection is re-read inside the ownership window, so concurrent
 * member changes cannot lose each other. Invalid bytes are refused unchanged;
 * only an explicit complete Full or Minimal replacement can repair them.
 * Refusal leaves the file unchanged and returns a failed ConfigWriteResult. */
export async function updateModuleMember(moduleId: ModuleId, expected: boolean, enabled: boolean, options: UpdateModelSelectionOptions): Promise<ConfigWriteResult> {
  return await updateConfigTextAwaited((source) => {
    const members = new Set(statedModuleSelection(source));
    if (members.has(moduleId) !== expected) throw new ConfigStaleWriteError();
    // A module that depends on this one stays selected and is off until
    // this one is on again (ARCH-STRUCTURE-025).
    if (enabled) members.add(moduleId);
    else members.delete(moduleId);
    assertExecutableWorkflowSelection(members, workflowConfirmationRequired(source));
    return patchModuleSelection(source, refusedOrCanonicalModules(members));
  }, options);
}

/** The Workflows control and its durable confirmation preference, changed as one
 *  commit (PI-CAP-019, PI-CAP-001). OFF removes the capability and leaves the recorded
 *  confirmation preference untouched, so returning to ASK or ON restores what
 *  the user chose. */
export async function updateWorkflowsMode(expected: WorkflowsMode, mode: WorkflowsMode, options: UpdateModelSelectionOptions): Promise<ConfigWriteResult> {
  return await updateConfigTextAwaited((source) => {
    const members = new Set(statedModuleSelection(source));
    if (workflowsModeOf([...members], workflowConfirmationRequired(source)) !== expected) throw new ConfigStaleWriteError();
    const moduleId = moduleIdForSettingControl("workflow-mode");
    if (mode === "off") {
      members.delete(moduleId);
      return patchModuleSelection(source, refusedOrCanonicalModules(members));
    }
    members.add(moduleId);
    if (mode === "ask") assertExecutableWorkflowSelection(members, true);
    const selection = refusedOrCanonicalModules(members);
    return setRootValue(patchModuleSelection(source, selection), "require_workflow_confirmation", String(mode === "ask"));
  }, options);
}

/** Reads the persisted module selection. Invalid external state is never repaired by a settings mutation. */
function statedModuleSelection(source: string): readonly ModuleId[] {
  const normalized = moduleSelectionFromConfig(parseConfigTable(source));
  if (!normalized.ok) throw new ConfigWriteError(normalized.error);
  return normalized.moduleIds;
}

/** Write the two lists of changes from the defaults (ARCH-STRUCTURE-024). A list with no member is removed, so a
 *  default selection states nothing. The keys are edited by their TOML path, so a quoted key or a table header with a
 *  comment cannot misplace or duplicate them. */
function patchModuleSelection(source: string, selection: readonly ModuleId[]): string {
  let patched = source;
  for (const [field, members] of [["disabled_modules", persistedDisabledModuleIds(selection)], ["enabled_modules", persistedEnabledModuleIds(selection)]] as const) {
    patched = members.length === 0 ? removeSemanticSubtree(patched, [field]) : setRootValue(patched, field, `[${members.map((id) => JSON.stringify(id)).join(", ")}]`);
  }
  return patched;
}

/** `literal` is a TOML value; module ids and Booleans need no escaping. */
function setRootValue(source: string, field: string, literal: string): string {
  return upsertSemanticAssignment(source, [field], literal);
}

function refusedOrCanonicalModules(members: Iterable<ModuleId>): readonly ModuleId[] {
  const selected = new Set(members);
  const normalized = normalizeModuleSelection(MODULE_IDS.filter((id) => selected.has(id)));
  if (!normalized.ok) throw new ConfigWriteError(normalized.error);
  return normalized.moduleIds;
}

function parseConfigTable(source: string): UnknownObject {
  const parsed: unknown = source.length === 0 ? {} : Bun.TOML.parse(source);
  if (!isRecord(parsed)) throw new ConfigWriteError("flywheel.toml must contain a TOML table");
  return parsed;
}

/** Replace the complete optional-capability selection (PI-CAP-005). Ids are written
 *  in canonical order, so selecting the same set twice leaves the file
 *  byte-identical, and an invalid dependency is refused before the file is
 *  touched. */
export async function updateCapabilityModules(
  capabilities: readonly ModuleId[],
  options: UpdateModelSelectionOptions,
): Promise<ConfigWriteResult> {
  const selected = new Set(MODULE_IDS);
  for (const capability of MODULE_IDS) {
    if (!capabilities.includes(capability)) selected.delete(capability);
  }
  const selection = refusedOrCanonicalModules(selected);
  return await updateConfigTextAwaited((source) => {
    // Invalid bytes are refused unchanged, as by a member write.
    statedModuleSelection(source);
    assertExecutableWorkflowSelection(selection, workflowConfirmationRequired(source));
    return patchModuleSelection(source, selection);
  }, options);
}


function assertExecutableWorkflowSelection(moduleIds: Iterable<ModuleId>, requireWorkflowConfirmation: boolean): void {
  const conflict = selectionPolicyError([...moduleIds], { requireWorkflowConfirmation });
  if (conflict) throw new ConfigWriteError(conflict);
}

function workflowConfirmationRequired(source: string): boolean {
  const parsed = parseConfigTable(source);
  return parsed.require_workflow_confirmation === true;
}

export async function updatePersistentProcessPermission(expected: boolean, enabled: boolean, options: UpdateModelSelectionOptions): Promise<ConfigWriteResult> {
  return await updateConfigTextAwaited((source) => {
    const parsed = parseConfigTable(source);
    const current = parsed.allow_persistent_processes === true;
    if (current !== expected) throw new ConfigStaleWriteError();
    return patchRootField(source, "allow_persistent_processes", enabled);
  }, options);
}

/** Apply a named preset as one complete catalog replacement. Full selects every
 * default-on module, leaves each default-off module off (PI-CAP-002), and sets
 * Workflows to On, with no launch confirmation. Minimal selects no
 * module. Invalid current bytes are repairable only through this explicit,
 * complete replacement. */
export async function applyModulePreset(
  preset: keyof typeof MODULE_PRESETS,
  expected: { readonly descriptorIdentity: string },
  options: UpdateModelSelectionOptions,
): Promise<ConfigWriteResult> {
  return await updateConfigTextAwaited((source) => {
    const current = decodeModuleState(source);
    if (current.identity !== expected.descriptorIdentity) throw new ConfigStaleWriteError();
    const selection = MODULE_PRESETS[preset].moduleIds;
    const patched = patchModuleSelection(source, selection);
    return MODULE_PRESETS[preset].workflowsMode === "on" ? setRootValue(patched, "require_workflow_confirmation", "false") : patched;
  }, options);
}

function isRecord(value: unknown): value is UnknownObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
