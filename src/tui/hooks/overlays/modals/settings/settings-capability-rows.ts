import { formatModuleNumberList, parseModuleNumberList } from "../../../../../protocol/client/modules/module-number-list.js"
import type { Accessor } from "solid-js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { BinaryModule, ModuleConfigBooleanSettingId, ModuleConfigSettingControl, ModuleProtocolRow, RuntimeModulesView, WorkflowsMode } from "../../../../../protocol/runtime/module-protocol-types.js"
import type { SettingsStore } from "../../../state/create-settings-store.js"
import { AUTH_PROFILE_PENDING } from "../profile/auth-profile-selection.js"
import { accountStateReading } from "../../../../../protocol/client/auth/auth-status-state.js"
import { CAPABILITY_PRESET_LABELS, capabilityPreset, moduleUnavailableReason, stepWorkflowsMode, workflowModeUnavailableReason, WORKFLOWS_MODE_LABELS } from "../../../../../protocol/client/capabilities.js"
import { settingCatalogRow } from "../../../../../protocol/settings/setting-catalog.js"
import { cycleRowActions, type SettingsEditResult, type SettingsRow } from "../../../../modals/settings/settings-modal-types.js"

type BooleanControl = ModuleConfigBooleanSettingId | Extract<ModuleConfigSettingControl, { readonly section: string; readonly control: "config-boolean" }>

type RuntimePolicyResult = { ok: true } | { ok: false; error: { message: string } }

/** What the module rows read and write: the runtime's published capability
 *  projection and its mutations, the auth view a provider row reads its
 *  status from, and the config store a module's boolean rows live in. */
export interface CapabilityRowDeps {
  readonly capabilities: {
    view: Accessor<RuntimeModulesView | undefined>
    setModule: (moduleId: BinaryModule, expected: boolean, enabled: boolean) => Promise<RuntimePolicyResult>
    setModules: (preset: "minimal" | "full", expected: { readonly moduleIds: readonly BinaryModule[]; readonly requireWorkflowConfirmation: boolean; readonly descriptorIdentity: string }) => Promise<RuntimePolicyResult>
    setWorkflowMode: (expected: WorkflowsMode, mode: WorkflowsMode) => Promise<RuntimePolicyResult>
  }
  /** The auth that the rows show. */
  readonly auth: Accessor<RuntimeAuthView | undefined>
  /** True while `auth` is the previous chat's, so the rows of a profile setting wait. */
  readonly authWaits: Accessor<boolean>
  readonly config: {
    numberList: SettingsStore["configNumberList"]
    updateNumberList: SettingsStore["updateConfigNumberList"]
    boolean: (setting: BooleanControl) => boolean | undefined
    updateBoolean: (setting: BooleanControl, value: boolean) => Promise<RuntimePolicyResult>
  }
  readonly save: (input: { save: () => Promise<RuntimePolicyResult>; label: string; success: string }) => Promise<void>
  readonly confirm: (label: string, message: string, actionLabel: string, onConfirm: () => void) => void
}

function configRow(module: ModuleProtocolRow, control: ModuleConfigSettingControl, deps: CapabilityRowDeps): SettingsRow {
  if (control.control === "config-number-list") {
    const profileId = control.scope === "profile" ? deps.auth()?.profile.id : undefined
    const current = deps.config.numberList(control, profileId)
    const textValue = () => current?.join(", ") ?? ""
    return {
      kind: "edit", id: `${module.id}:${control.section}:${control.key}`, label: control.label, description: control.description,
      value: () => formatModuleNumberList(current ?? [], control),
      ...(control.scope === "profile" ? { waiting: deps.authWaits } : {}),
      unavailableReason: () => control.scope === "profile" && profileId === undefined ? AUTH_PROFILE_PENDING : current === undefined ? "Configuration is still loading" : undefined,
      edit: {
        ...(profileId === undefined ? {} : { profileId }),
        hint: `Increasing whole numbers ${control.min} to ${control.max}, comma-separated. Empty is off.`,
        current: textValue,
        initialDraft: textValue,
        submit: (text) => {
          const values = parseModuleNumberList(text, control)
          if (values === undefined) return { ok: false, error: `Use increasing whole numbers from ${control.min} to ${control.max}.` }
          if (values.join(",") === current?.join(",")) return { ok: true }
          return deps.config.updateNumberList(control, values, profileId, current).then((result): SettingsEditResult => result.ok ? { ok: true } : { ok: false, error: result.error.message })
        },
      },
    }
  }
  const setting = "section" in control ? control : control.setting
  const id = "section" in control ? `${control.section}:${control.key}` : control.setting
  return {
    kind: "cycle", id: `${module.id}:${id}`, label: control.label, description: control.description,
    value: () => { const current = deps.config.boolean(setting); return current === undefined ? "" : current ? "On" : "Off" },
    valueTone: () => deps.config.boolean(setting) ? "primary" : "textMuted",
    unavailableReason: () => deps.config.boolean(setting) === undefined ? "Configuration is still loading" : undefined,
    // oxlint-disable-next-line solid/reactivity -- boundary: callback becomes a keyboard event handler.
    ...cycleRowActions(() => {
      const current = deps.config.boolean(setting)
      if (current === undefined) return
      void deps.save({ save: () => deps.config.updateBoolean(setting, !current), label: control.label, success: `${control.label} ${current ? "off" : "on"}` })
    }),
  }
}

/** Build the controls for one publication. The catalog determines which controls to show and where. */
export function capabilityRows(deps: CapabilityRowDeps) {
  const view = deps.capabilities.view()
  if (!view) return undefined
  // The runtime keeps the last valid selection in force, so a row shows
  // its value even while the stated selection is invalid. Only a complete
  // replacement, such as a preset, repairs that selection, so the member
  // toggles stay locked until then.
  const lockedReason = (module: ModuleProtocolRow) => (): string | undefined => view.error ?? moduleUnavailableReason(view, module)
  const workflowRow = settingCatalogRow("workflow-mode")
  const workflowMode: SettingsRow = {
    kind: "cycle", id: workflowRow.id, label: workflowRow.label, description: workflowRow.description,
    value: () => WORKFLOWS_MODE_LABELS[view.workflowsMode],
    valueTone: () => view.workflowsMode === "off" ? "textMuted" : "primary",
    lockedReason: () => workflowModeUnavailableReason(view),
    // oxlint-disable-next-line solid/reactivity -- boundary: callback becomes a keyboard event handler.
    ...cycleRowActions((direction) => {
      const next = stepWorkflowsMode(view.workflowsMode, direction)
      void deps.save({ save: () => deps.capabilities.setWorkflowMode(view.workflowsMode, next), label: workflowRow.label, success: `${workflowRow.label} set to ${WORKFLOWS_MODE_LABELS[next]}` })
    }),
  }
  const switchRow = (module: ModuleProtocolRow): readonly SettingsRow[] => {
    const setting = module.setting
    if (setting?.control !== "binary") return []
    const on = view.moduleIds.includes(module.id)
    const { providerId } = setting
    return [{
      kind: "cycle", id: module.id, label: setting.label, description: setting.description,
      value: () => on ? "On" : "Off",
      valueTone: () => on ? "primary" : "textMuted",
      ...(on && providerId !== undefined ? {
        account: () => accountStateReading(deps.auth(), providerId),
      } : {}),
      lockedReason: lockedReason(module),
      // oxlint-disable-next-line solid/reactivity -- boundary: callback becomes a keyboard event handler.
      ...cycleRowActions(() => {
        const enabled = !on
        const save = () => {
          void deps.save({
            save: () => deps.capabilities.setModule(module.id, on, enabled),
            label: setting.label,
            success: `${setting.label} ${enabled ? "on" : "off"}`,
          })
        }
        // A module that declares a turn-on warning turns on only after the person confirms it; off asks nothing.
        if (enabled && setting.turnOnWarning !== undefined) deps.confirm(setting.label, setting.turnOnWarning, "Turn on", save)
        else save()
      }),
    }]
  }
  const presetRow = settingCatalogRow("capability-preset")
  const preset: SettingsRow = {
    kind: "single-select", id: presetRow.id, label: presetRow.label,
    description: presetRow.description,
    value: () => CAPABILITY_PRESET_LABELS[capabilityPreset(view)],
    filterable: false,
    options: () => [
      { kind: "choice", id: "full", label: CAPABILITY_PRESET_LABELS.full },
      { kind: "choice", id: "minimal", label: CAPABILITY_PRESET_LABELS.minimal },
    ],
    currentId: () => {
      const current = capabilityPreset(view)
      return current === "custom" ? undefined : current
    },
    onSelect: (next) => {
      if (next !== "full" && next !== "minimal") return
      const expected = { moduleIds: view.moduleIds, requireWorkflowConfirmation: view.requireWorkflowConfirmation, descriptorIdentity: view.descriptorIdentity }
      const save = () => { void deps.save({ save: () => deps.capabilities.setModules(next, expected), label: presetRow.label, success: `Capabilities set to ${CAPABILITY_PRESET_LABELS[next]}` }) }
      if (next === "minimal" && expected.moduleIds.length > 0) {
        deps.confirm("Minimal preset", "Disable all modules, including all model providers? Stored credentials are kept.", "Disable all modules", save)
      } else save()
    },
  }
  return { preset, workflowMode, switchRow, configRow: (module: ModuleProtocolRow, control: ModuleConfigSettingControl) => configRow(module, control, deps) }
}
