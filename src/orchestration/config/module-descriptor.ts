import { effectiveModuleIds, installedModules, moduleIdForSettingControl, selectionPolicyError, type ModuleId } from "../module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../module-contract/module-composition.js";
import type { WorkflowsMode } from "../../protocol/runtime/module-protocol-types.js";

import { canonicalModuleIds, DEFAULT_MODULE_IDS, isDefaultOffModule, MODULE_IDS } from "../../protocol/runtime/module-ids.js";
import type { ConfigReadResult } from "./config-file.js";

interface ParsedHarnessConfig extends UnknownRecord {
  readonly disabled_modules?: unknown;
  readonly enabled_modules?: unknown;
  readonly require_workflow_confirmation?: unknown;
}

interface UnknownRecord {
  readonly [key: string]: unknown;
}

/** One complete decoding of the module decisions stated by one config read. */
export interface ModuleState {
  readonly capabilities: readonly ModuleId[];
  readonly moduleIds: readonly ModuleId[];
  readonly requireWorkflowConfirmation: boolean;
  readonly workflowsMode: WorkflowsMode;
  readonly error?: string;
  /** Closed semantic identity used for compare-and-swap. It contains no authored config values. */
  readonly identity: string;
}

/** Decode the complete module descriptor without retaining source text or authored invalid values. */
export function decodeModuleState(text: string): ModuleState {
  const parsed = parseModuleDocument(text);
  if (parsed === "unparseable") return invalidDescriptor({ parseError: sourceIdentity(text) }, true, "flywheel.toml cannot be parsed");
  if (parsed === "not-a-table") return invalidDescriptor({}, true, "flywheel.toml must contain a TOML table");
  return decodeModuleSelection(parsed);
}

/** The module decisions one read of the file states, or `undefined` when the
 *  read states none: the file is refused, unreadable, or not a TOML table.
 *  That is a fault of the whole document, which the runtime config status
 *  reports, so the selection in force stays as it is. */
export function observeModuleState(read: ConfigReadResult): ModuleState | undefined {
  if (read.kind === "failure") return undefined;
  const parsed = parseModuleDocument(read.kind === "text" ? read.text : "");
  return typeof parsed === "string" ? undefined : decodeModuleSelection(parsed);
}

/** What a file that states no module decision selects: default modules only. */
export function defaultModuleState(): ModuleState {
  return decodeModuleSelection({});
}

function parseModuleDocument(text: string): ParsedHarnessConfig | "unparseable" | "not-a-table" {
  try {
    const value: unknown = text.length === 0 ? {} : Bun.TOML.parse(text);
    return isRecord(value) ? value : "not-a-table";
  } catch {
    return "unparseable";
  }
}

/** Decode module-selection semantics from a parsed config without changing it.
 * Invalid input carries its error and the default selection; live owners retain
 * their last valid selection instead. */
export function decodeModuleSelection(parsed: ParsedHarnessConfig): ModuleState {
  // A workflow starts without a question unless the person turns confirmation on.
  const requireWorkflowConfirmation = parsed.require_workflow_confirmation === true;
  const identityInput = {
    disabledModules: parsed.disabled_modules,
    enabledModules: parsed.enabled_modules,
    requireWorkflowConfirmation,
  };
  // The key the person wrote, so an error names what they can find in the file.
  const statedField = Object.hasOwn(parsed, "disabled_modules") ? "disabled_modules" : "enabled_modules";
  const normalized = moduleSelectionFromConfig(parsed);
  if (!normalized.ok) return invalidDescriptor(identityInput, requireWorkflowConfirmation, selectionError(statedField, normalized.error));
  const conflict = selectionPolicyError(normalized.moduleIds, { requireWorkflowConfirmation });
  if (conflict) return invalidDescriptor(identityInput, requireWorkflowConfirmation, selectionError(statedField, conflict));
  const effective = effectiveModuleIds(normalized.moduleIds);
  const capabilities = MODULE_IDS.filter((capability) => effective.includes(capability));
  return moduleDescriptor(capabilities, normalized.moduleIds, requireWorkflowConfirmation);
}

export function moduleDescriptor(
  capabilities: readonly ModuleId[],
  moduleIds: readonly ModuleId[],
  requireWorkflowConfirmation: boolean,
  error?: string,
  identity?: string,
): ModuleState {
  const canonical = canonicalModuleIds(capabilities);
  return Object.freeze({
    capabilities: Object.freeze([...canonical]),
    moduleIds: Object.freeze([...moduleIds]),
    requireWorkflowConfirmation,
    workflowsMode: workflowsModeOf(canonical, requireWorkflowConfirmation),
    ...(error === undefined ? {} : { error }),
    identity: identity ?? `valid:${moduleIds.join("+")}|${requireWorkflowConfirmation ? "confirm" : "auto"}`,
  });
}

function invalidDescriptor(value: unknown, requireWorkflowConfirmation: boolean, error: string): ModuleState {
  return moduleDescriptor(DEFAULT_MODULE_IDS, DEFAULT_MODULE_IDS, requireWorkflowConfirmation, error, `invalid:${new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex")}`);
}

function sourceIdentity(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** What is wrong with the stated selection. It names only the problem: what
 *  stays in force meanwhile depends on what came before, which only the live
 *  owner knows. */
function selectionError(field: string, error: string): string {
  const unknown = /^Unknown disabled_modules id\(s\): (.*)$/u.exec(error);
  if (unknown?.[1] !== undefined) {
    const ids = unknown[1].split(", ");
    return `flywheel.toml disabled_modules contains unknown ${ids.length === 1 ? "id" : "ids"} ${ids.map((id) => `"${id}"`).join(", ")}`;
  }
  return `flywheel.toml ${field} is invalid: ${error.replace(/\.$/u, "")}`;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MODULE_ID_SET: ReadonlySet<string> = new Set(MODULE_IDS)

export function workflowsModeOf(selected: readonly ModuleId[], confirmationRequired: boolean): WorkflowsMode {
  if (!selected.includes(moduleIdForSettingControl("workflow-mode"))) return "off"
  return confirmationRequired ? "ask" : "on"
}


export type ModuleSelection =
  | { readonly ok: true; readonly moduleIds: readonly ModuleId[] }
  | { readonly ok: false; readonly error: string }

/** Decodes an external module selection against the wire vocabulary. */
export function normalizeModuleSelection(value: unknown): ModuleSelection {
  if (value === undefined) return selectedCapabilityModules(MODULE_IDS)
  if (!Array.isArray(value)) return { ok: false, error: 'Invalid config value "modules": expected an array of registered module ids' }
  if (!value.every((member) => typeof member === "string")) return { ok: false, error: 'Invalid config value "modules": every member must be a registered module id' }
  const selected = new Set<string>(value)
  const unknown = [...selected].filter((id) => !MODULE_ID_SET.has(id)).sort()
  if (unknown.length > 0) return { ok: false, error: `Unknown module id(s): ${unknown.join(", ")}` }
  return selectedCapabilityModules(MODULE_IDS.filter((id) => selected.has(id)))
}

/** The persisted opt-out list: the default-on modules that the person turned off. A default-off module that it names
 *  is off either way, which a selection written before that module was off by default states; the next selection write
 *  leaves it out. */
function persistedDisabledModules(value: unknown): ModuleSelection {
  if (value === undefined) return { ok: true, moduleIds: [] }
  if (!Array.isArray(value)) return { ok: false, error: 'Invalid config value "disabled_modules": expected an array of registered module ids' }
  if (!value.every((member) => typeof member === "string")) return { ok: false, error: 'Invalid config value "disabled_modules": every member must be a registered module id' }
  const members = new Set<string>(value)
  const unknown = [...members].filter((id) => !MODULE_ID_SET.has(id)).sort()
  if (unknown.length > 0) return { ok: false, error: `Unknown disabled_modules id(s): ${unknown.join(", ")}` }
  return { ok: true, moduleIds: MODULE_IDS.filter((id) => members.has(id)) }
}

/** The persisted opt-in list: the default-off modules that the person turned on. */
function persistedEnabledModules(value: unknown): ModuleSelection {
  if (value === undefined) return { ok: true, moduleIds: [] }
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && isDefaultOffModule(id))) {
    return { ok: false, error: `Invalid config value "enabled_modules": it names only modules that are off by default (${MODULE_IDS.filter(isDefaultOffModule).join(", ")})` }
  }
  return { ok: true, moduleIds: MODULE_IDS.filter((id) => value.includes(id)) }
}

/** Decodes one parsed config's module selection. Every reader and writer reads the selection through it. */
export function moduleSelectionFromConfig(parsed: { readonly disabled_modules?: unknown; readonly enabled_modules?: unknown }): ModuleSelection {
  const disabled = persistedDisabledModules(parsed.disabled_modules)
  if (!disabled.ok) return disabled
  const enabled = persistedEnabledModules(parsed.enabled_modules)
  if (!enabled.ok) return enabled
  return selectedCapabilityModules(MODULE_IDS.filter((id) => isDefaultOffModule(id) ? enabled.moduleIds.includes(id) : !disabled.moduleIds.includes(id)))
}

function selectedCapabilityModules(moduleIds: readonly ModuleId[]): ModuleSelection {
  try {
    const selected = new Set(moduleIds)
    composeFirstPartyModules(installedModules(), MODULE_IDS.filter((id) => !selected.has(id)))
    return { ok: true, moduleIds: Object.freeze([...moduleIds]) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
