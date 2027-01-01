import type { ModuleProtocolRow, ModulePreset, RuntimeModulesView, WorkflowsMode } from "../runtime/module-protocol-types.js"
import { MODULE_PRESETS } from "../runtime/module-ids.js"
import type { RuntimeConfigView } from "../settings/runtime-config-protocol-types.js"

/** How every client reads and names the runtime's capability view, so the
 *  terminal and the web client show one vocabulary for one selection. */

/** Which preset the selection matches. Custom is a reading, never a choice:
 *  the runtime stores no preset name, only the selection a preset wrote. */
export type CapabilityPresetReading = ModulePreset | "custom"

/** Whether the selection leaves no model provider on. Web backends cannot serve a model. */
export function everyProviderOff(view: Pick<RuntimeModulesView, "modules">): boolean {
  return !view.modules.some((module) => module.effective && module.setting?.providerKind === "model")
}

export const CAPABILITY_PRESET_LABELS = { minimal: "Minimal", full: "Full", custom: "Custom" } as const satisfies { readonly [Reading in CapabilityPresetReading]: string }

/** What the Capabilities entry changes. The module selection lives in the
 *  account's one config file, so a change applies to every
 *  project, and the entry says so wherever a client offers it. */
export const CAPABILITIES_DETAIL = "Which tool modules Flywheel can use, in every project"

/** Which preset wrote the selection, read from the same `MODULE_PRESETS` that
 *  the runtime writes: Minimal is no modules at all, and Full is each installed
 *  module of the Full preset on, every other module off, Workflows On, and no
 *  module error. */
export function capabilityPreset(view: Pick<RuntimeModulesView, "moduleIds" | "error" | "workflowsMode" | "modules">): CapabilityPresetReading {
  if (view.moduleIds.length === 0) return "minimal"
  const full = MODULE_PRESETS.full
  const fullModules: ReadonlySet<string> = new Set(full.moduleIds)
  if (view.error === undefined && view.workflowsMode === full.workflowsMode && view.modules.every((module) => !module.installed || module.effective === fullModules.has(module.id))) return "full"
  return "custom"
}

/** The Workflows modes in the order every client lists and steps them. */
export const WORKFLOWS_MODES: readonly WorkflowsMode[] = ["on", "ask", "off"]

export const WORKFLOWS_MODE_LABELS = { off: "Off", ask: "Ask first", on: "On" } as const satisfies { readonly [Mode in WorkflowsMode]: string }

/** The mode one step from `mode` in `WORKFLOWS_MODES`, wrapping at either end. */
export function stepWorkflowsMode(mode: WorkflowsMode, direction: -1 | 1): WorkflowsMode {
  const count = WORKFLOWS_MODES.length
  return WORKFLOWS_MODES[((WORKFLOWS_MODES.indexOf(mode) + direction) % count + count) % count] ?? "off"
}

/** The workflow choice uses the installed control's dependencies, not its current on/off state. */
export function workflowModeUnavailableReason(view: RuntimeModulesView): string | undefined {
  const module = view.modules.find(row => row.setting?.control === "workflow-mode")
  return view.error ?? (module ? moduleUnavailableReason(view, module) : "Workflow mode is unavailable in this build.")
}

/** Why `module` cannot be turned on now, or undefined when it can. A
 *  selection-wide error is not a reason of one module: a client shows it once
 *  for the whole view. */
export function moduleUnavailableReason(view: Pick<RuntimeModulesView, "moduleIds" | "modules">, module: ModuleProtocolRow): string | undefined {
  if (!module.installed) return "Unavailable in this build"
  const missing = module.dependencies.filter((dependency) => !view.moduleIds.includes(dependency))
  if (missing.length > 0) {
    const labels = missing.map((dependency) => view.modules.find((candidate) => candidate.id === dependency)?.setting?.label ?? dependency)
    return `Enable ${labels.join(", ")} first`
  }
  return module.dependencyError
}

/** Changes when the configuration or the enabled modules change. The model roles that the settings offer and the
 *  models saved for them depend on both, so an open list of them reads again on a new revision. The two views arrive
 *  separately, and the runtime can publish the configuration before the modules that it turns on or off. */
export function settingsRevision(config: Pick<RuntimeConfigView, "revision"> | undefined, modules: Pick<RuntimeModulesView, "descriptorIdentity"> | undefined): string {
  return `${config?.revision}/${modules?.descriptorIdentity}`
}
