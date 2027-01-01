import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { RuntimeAuthProfileWriteScope } from "../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import type { RuntimeConfigMutation, RuntimeConfigMutationResult } from "../../../src/protocol/settings/runtime-config-protocol-types.js"
import type { PanelModuleSetting, PanelProviderSetting, PanelSeat, SettingsTarget, PanelSettings } from "./session-settings.js"
import type { ModelSelectionSlot, RuntimeModelAssignmentScope, RuntimeSaveModelEffortResult } from "../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { WriteSyntaxThemeId } from "../../../src/protocol/settings/write-syntax-theme.js"
import type { UpdateAutoInstall } from "../../../src/protocol/runtime/update-protocol-types.js"
import type { BinaryModule } from "../../../src/protocol/runtime/module-protocol-types.js"
import { describeFailure } from "./format/failure-message.js"
import { RESET_POLICIES_PENDING, RESET_PROFILE_CHANGED, prepareSettingsReset } from "../../../src/protocol/settings/settings-reset.js"
import { stepWorkflowsMode, workflowModeUnavailableReason } from "../../../src/protocol/client/capabilities.js"
import { autoInstallCopy, persistentProcessesCopy } from "../../../src/protocol/client/runtime/copy/runtime-policy-copy.js"
import { PROJECT_DATA_COPY } from "../../../src/protocol/client/projects/project-data-copy.js"
import { changeHeaderChoice, type HeaderChange } from "../../../src/protocol/client/session/header/header-choice.js"
import { changePromptSections, type PromptSectionChange } from "../../../src/protocol/settings/prompt-sections.js"
import { actionKey } from "./action-key.js"

/** The settings the client changes in place, without a picker.
 *
 *  These are runtime settings, not client settings: they live in the project's
 *  Flywheel config and apply to every client that opens it, so every one of
 *  them is a runtime mutation and none of them touches host storage. A row that
 *  needs a list to choose from, such as the model or the capability set, is a
 *  host picker until the client carries its own. */

type WorkspaceConfigSetting = Extract<RuntimeConfigMutation, { readonly target?: { readonly kind: "workspace" } }>["setting"]

export type InlineSettingAction =
  | { readonly kind: "toggle-persistent-processes" }
  | { readonly kind: "toggle-auto-install" }
  | { readonly kind: "cycle-workflow-mode"; readonly direction: -1 | 1 }
  | { readonly kind: "cycle-web-search" }
  | { readonly kind: "set-profile"; readonly profileId: string; readonly scope: RuntimeAuthProfileWriteScope }
  | { readonly kind: "set-effort"; readonly effort: string }
  | { readonly kind: "set-fast"; readonly on: boolean }
  | { readonly kind: "set-compaction-threshold"; readonly tokens: number }
  | { readonly kind: "set-auto-delete-session-days"; readonly days: number }
  | { readonly kind: "set-monitor-prs-until"; readonly until: PanelSettings["monitorPrsUntil"] }
  | { readonly kind: "set-project-data"; readonly place: PanelSettings["projectData"] }
  | { readonly kind: "set-idle-compaction"; readonly on: boolean }
  | { readonly kind: "set-shell-write-guard"; readonly on: boolean }
  | { readonly kind: "set-show-thinking"; readonly on: boolean }
  | { readonly kind: "set-show-build"; readonly on: boolean }
  | { readonly kind: "set-write-syntax-theme"; readonly theme: WriteSyntaxThemeId }
  | { readonly kind: "set-compatible-rendering"; readonly mode: PanelSettings["compatibleRendering"] }
  | { readonly kind: "set-session-list-preview"; readonly count: PanelSettings["sessionListPreview"] }
  | { readonly kind: "set-session-list-side"; readonly side: PanelSettings["sessionListSide"] }
  | { readonly kind: "set-reduce-motion"; readonly on: boolean }
  | { readonly kind: "set-diff-colors"; readonly mode: "theme" | "standard" }
  | { readonly kind: "change-header"; readonly change: HeaderChange }
  | { readonly kind: "set-header-tabs"; readonly count: number }
  | { readonly kind: "change-prompt-sections"; readonly change: PromptSectionChange }
  | { readonly kind: "set-web-search"; readonly provider: "chatgpt" | "exa" }
  | { readonly kind: "set-provider-setting"; readonly profileId: string; readonly setting: PanelProviderSetting; readonly value: number }
  | { readonly kind: "set-module-number-list"; readonly setting: Extract<PanelModuleSetting, { readonly control: "config-number-list" }>; readonly value: readonly number[] }
  | { readonly kind: "set-module-setting"; readonly setting: Extract<PanelModuleSetting, { readonly control: "config-boolean" }>; readonly on: boolean }
  | { readonly kind: "set-git-ai-attribution"; readonly on: boolean }
  | { readonly kind: "set-allow-training-routes"; readonly on: boolean }
  /** Binds this project to the profile `profileId`, or removes its binding when undefined. */
  | { readonly kind: "set-project-profile"; readonly profileId: string | undefined }
  | { readonly kind: "set-workflow-mode"; readonly mode: "off" | "ask" | "on" }
  | { readonly kind: "set-module"; readonly moduleId: BinaryModule; readonly on: boolean }
  | { readonly kind: "reset-defaults"; readonly profileId: string }

/** One setting a person can change, named as the settings sheet names its
 *  rows. A row reads its working state and its refusal by this id, never by
 *  a write it would make. The capability preset is a row too, although its
 *  write is not an inline setting change. */
export type SettingId =
  | "persistent" | "updates" | "workflow-mode" | "web-search" | "profile" | "effort" | "compaction" | "thinking"
  | "show-build" | "write-syntax-theme" | "diff-colors" | "git-attribution" | "training-routes" | "project-profile" | "reset" | "preset"
  | "idle-compaction" | "compatible-rendering" | "session-list-preview" | "session-list-side" | "reduce-motion"
  | "shell-write-guard"
  | "auto-delete-session-days" | "monitor-prs-until" | "project-data" | "header" | "header-tabs" | "prompt-sections"
  | `provider-setting:${string}:${string}` | `module-setting:${string}` | `module:${string}`

export function providerSettingId(setting: Pick<PanelProviderSetting, "providerId" | "key">): SettingId {
  return `provider-setting:${setting.providerId}:${setting.key}`
}

/** The configuration name the runtime reports problems under, independent of the active editor. */
export function moduleConfigId(setting: PanelModuleSetting): string {
  return "section" in setting ? `${setting.section}.${setting.key}` : setting.setting
}

export function moduleSettingId(setting: PanelModuleSetting): SettingId {
  const id = moduleConfigId(setting)
  return "profileId" in setting ? `module-setting:${id}:${setting.profileId}` : `module-setting:${id}`
}

/** The key every control of the setting `id` reads working under, and that
 *  every write to the setting runs in order under. */
export function settingRowKey(id: SettingId): string {
  return actionKey("setting", id)
}

/** The one setting a change writes. A cycle and a direct set of the same
 *  setting share it. */
export function settingTarget(action: InlineSettingAction): SettingId {
  switch (action.kind) {
    case "toggle-persistent-processes": return "persistent"
    case "toggle-auto-install": return "updates"
    case "cycle-workflow-mode":
    case "set-workflow-mode": return "workflow-mode"
    case "cycle-web-search":
    case "set-web-search": return "web-search"
    case "set-profile": return "profile"
    case "set-effort":
    case "set-fast": return "effort"
    case "set-compaction-threshold": return "compaction"
    case "set-auto-delete-session-days": return "auto-delete-session-days"
    case "set-monitor-prs-until": return "monitor-prs-until"
    case "set-project-data": return "project-data"
    case "set-idle-compaction": return "idle-compaction"
    case "set-shell-write-guard": return "shell-write-guard"
    case "set-show-thinking": return "thinking"
    case "set-show-build": return "show-build"
    case "set-write-syntax-theme": return "write-syntax-theme"
    case "set-compatible-rendering": return "compatible-rendering"
    case "set-session-list-preview": return "session-list-preview"
    case "set-session-list-side": return "session-list-side"
    case "set-reduce-motion": return "reduce-motion"
    case "set-diff-colors": return "diff-colors"
    case "change-header": return "header"
    case "set-header-tabs": return "header-tabs"
    case "change-prompt-sections": return "prompt-sections"
    case "set-provider-setting": return providerSettingId(action.setting)
    case "set-module-number-list":
    case "set-module-setting": return moduleSettingId(action.setting)
    case "set-git-ai-attribution": return "git-attribution"
    case "set-allow-training-routes": return "training-routes"
    case "set-project-profile": return "project-profile"
    case "set-module": return `module:${action.moduleId}`
    case "reset-defaults": return "reset"
  }
}

export interface SettingKeys { readonly row: string; readonly write: string }

/** The keys a setting change runs under in the actions layer.
 *
 *  `row` names the setting. Every control for the setting reads its working
 *  state there, and every write to the setting runs in order under it, so a
 *  write never states an expected value that an earlier write is still
 *  changing. `write` adds the value a direct set writes: the same value
 *  joins the running write, and another value runs after it, so the latest
 *  choice lands last. A toggle or a cycle has no value of its own, so a
 *  repeat joins it. Pass the displayed settings, and the seat for its
 *  own changes, for controls whose target comes from the current panel. */
export function settingKeys(action: InlineSettingAction, settings?: PanelSettings, seat?: PanelSeat): SettingKeys {
  const target = settingTarget(action)
  const row = settingRowKey(target)
  const value = settingValue(action)
  switch (action.kind) {
    case "set-profile":
      return { row, write: actionKey("setting", target, action.scope.kind, action.scope.kind === "defaults" ? undefined : action.scope.sessionId, action.profileId) }
    case "set-provider-setting":
    case "reset-defaults":
      return { row, write: actionKey("setting", target, action.profileId, value) }
    case "set-git-ai-attribution":
    case "set-allow-training-routes":
      return { row, write: actionKey("setting", target, settings?.profileId, value) }
    // Each write of a seat states its whole entry, so these share the queue of the model sheets' saves. An effort
    // belongs to the model it was offered for; Fast applies to whichever model the seat holds when its write runs.
    case "set-effort":
      return { row: actionKey("model-seat", seat?.seatSlot.roleId), write: actionKey("setting", target, seat?.seatSessionId, settings?.profileId, seat?.seatSlot.roleId, seat?.seatModel, value) }
    case "set-fast":
      return { row: actionKey("model-seat", seat?.seatSlot.roleId), write: actionKey("setting", target, seat?.seatSessionId, settings?.profileId, seat?.seatSlot.roleId, value) }
    default:
      return { row, write: value === undefined ? row : actionKey("setting", target, value) }
  }
}

/** The value a direct set writes, or undefined for a change that is relative
 *  to the current value. */
function settingValue(action: InlineSettingAction): string | undefined {
  switch (action.kind) {
    case "toggle-persistent-processes":
    case "toggle-auto-install":
    case "cycle-workflow-mode":
    case "cycle-web-search":
    case "set-profile":
    case "reset-defaults": return undefined
    case "set-effort": return action.effort
    case "set-fast": return `fast:${action.on}`
    case "set-compaction-threshold": return String(action.tokens)
    case "set-auto-delete-session-days": return String(action.days)
    case "set-monitor-prs-until": return action.until
    case "set-project-data": return action.place
    case "set-idle-compaction":
    case "set-shell-write-guard":
    case "set-show-thinking":
    case "set-show-build":
    case "set-reduce-motion":
    case "set-module-setting":
    case "set-module":
    case "set-git-ai-attribution":
    case "set-allow-training-routes": return String(action.on)
    case "set-project-profile": return action.profileId ?? ""
    case "set-write-syntax-theme": return action.theme
    case "set-session-list-side": return action.side
    case "set-compatible-rendering":
    case "set-diff-colors": return action.mode
    case "change-header":
    case "change-prompt-sections": return JSON.stringify(action.change)
    case "set-session-list-preview":
    case "set-header-tabs": return String(action.count)
    case "set-web-search": return action.provider
    case "set-provider-setting": return String(action.value)
    case "set-module-number-list": return action.value.join(",")
    case "set-workflow-mode": return action.mode
  }
}

/** What a setting change came to, in words a person can read. A setting that
 *  appears to have been set and was not is worse than one that failed, so a
 *  refusal is always reported. */
export type SettingOutcome =
  | { readonly kind: "applied"; readonly warning?: string }
  | { readonly kind: "notice"; readonly severity: "info" | "warning"; readonly message: string }

/** Whether a compaction threshold is one the runtime accepts: off, or a whole
 *  number of tokens large enough to be worth a checkpoint and reset. */
export function validCompactionThreshold(tokens: number): boolean {
  return Number.isSafeInteger(tokens) && (tokens === 0 || tokens >= 50_000)
}

/** A blank field is not a request to turn the setting off. */
export function parseSettingNumber(text: string): number {
  const digits = text.replaceAll(",", "").trim()
  return /^\d+$/.test(digits) ? Number(digits) : Number.NaN
}

/** A provider setting as typed: a whole number inside the declared bounds,
 *  or the declared off value. */
export function parseProviderSetting(text: string, setting: PanelProviderSetting): { readonly value: number } | { readonly problem: string } {
  const value = parseSettingNumber(text)
  if (!Number.isSafeInteger(value) || value < setting.min || value > setting.max) return { problem: `A whole number from ${setting.min.toLocaleString()} to ${setting.max.toLocaleString()}, or ${setting.off} to turn it off.` }
  return { value }
}

/** The workspace switch each direct set writes. */
const WORKSPACE_SWITCHES = { "set-idle-compaction": "idleCompaction", "set-shell-write-guard": "shellWriteGuard", "set-show-thinking": "showThinking", "set-show-build": "showBuild", "set-reduce-motion": "reduceMotion" } as const
/** The switch of the active profile each direct set writes. */
const PROFILE_SWITCHES = { "set-git-ai-attribution": "gitAiAttribution", "set-allow-training-routes": "allowTrainingRoutes" } as const

async function resetDefaults(connection: RuntimeConnection, profileId: string, current: PanelSettings, autoInstall: UpdateAutoInstall | undefined): Promise<SettingOutcome> {
  if (current.profileId !== profileId) return { kind: "notice", severity: "warning", message: RESET_PROFILE_CHANGED }
  const applyPolicies = prepareSettingsReset(current.capabilities, autoInstall)
  if (!applyPolicies) return { kind: "notice", severity: "warning", message: RESET_POLICIES_PENDING }
  const config = await connection.dispatch({ type: "config.reset", profileId })
  const outcome = settingOutcome(config)
  if (config.kind !== "committed" && config.kind !== "committed-with-durability-warning" && config.kind !== "committed-with-degraded-application") return outcome
  const failure = await applyPolicies({
    setModules: (preset, expected) => connection.dispatch({ type: "settings.set_modules", preset, expected }),
    setPersistentProcesses: (expected, enabled) => connection.dispatch({ type: "settings.set_persistent_processes", expected, enabled }),
    setUpdateAutoInstall: (expected, value) => connection.dispatch({ type: "settings.set_update_auto_install", expected, value }),
    describeFailure,
  })
  if (!failure) return outcome
  return { kind: "notice", severity: "warning", message: outcome.kind === "notice" ? `${failure} ${outcome.message}` : failure }
}

/** Applies one change to its target, which only answers of the shown chat can make, so no write starts from a value
 *  that stands in for them. `autoInstall` is the live update view's policy, read beside the settings
 *  snapshot because it changes on its own patch stream, not on config reads. */
export async function applyInlineSetting(connection: RuntimeConnection, action: InlineSettingAction, { settings, seat }: SettingsTarget, autoInstall: UpdateAutoInstall | undefined): Promise<SettingOutcome> {
  if (action.kind === "set-profile" || action.kind === "set-project-profile") {
    const result = action.kind === "set-profile"
      ? await connection.dispatch({ type: "auth.profile.select", scope: action.scope, id: action.profileId })
      : await connection.dispatch(action.profileId === undefined
        ? { type: "auth.profile.unbind_current_project", scope: { kind: "defaults" } }
        : { type: "auth.profile.bind_current_project", scope: { kind: "defaults" }, id: action.profileId })
    if ("ok" in result && !result.ok) return { kind: "notice", severity: "warning", message: result.error }
    const warning = "warning" in result ? result.warning : undefined
    return warning === undefined ? { kind: "applied" } : { kind: "applied", warning }
  }
  if (action.kind === "set-provider-setting") {
    // Disposal can commit a draft while the next profile is still loading.
    const id = providerSettingId(action.setting)
    const inForce = settings?.value.profileId === action.profileId ? settings.value.providerSettings.find((candidate) => providerSettingId(candidate) === id) : undefined
    const value = (inForce ?? action.setting).value
    if (action.value === value) return { kind: "applied" }
    return writeProfileSetting(connection, action.profileId, { id: "provider", providerId: action.setting.providerId, key: action.setting.key, expected: { kind: "value", value }, desired: action.value })
  }
  if (action.kind === "set-module-number-list" && action.setting.scope === "profile") {
    const setting = action.setting
    return writeProfileSetting(connection, setting.profileId, { id: "module", section: setting.section, key: setting.key, expected: { kind: "value", value: setting.value }, desired: action.value })
  }
  if (settings === undefined) return { kind: "notice", severity: "warning", message: "Flywheel did not change that setting: it has not read the settings yet. Try again in a moment." }
  const current = settings.value
  switch (action.kind) {
    case "toggle-persistent-processes": {
      // The switch writes the stored setting also while the command line
      // forces the policy on: the stored setting is what the next run reads.
      const state = current.persistentProcesses
      const enabled = !state.persisted
      const result = await connection.dispatch({ type: "settings.set_persistent_processes", expected: state.persisted, enabled })
      const copy = persistentProcessesCopy(state)
      return policyOutcome(result, copy.override === undefined ? undefined : copy.saved)
    }
    case "toggle-auto-install":
      return toggleAutoInstall(connection, autoInstall)
    case "set-module-setting": {
      const setting = moduleSettingInForce(current, action.setting)
      if (action.on === setting.value) return { kind: "applied" }
      if ("section" in setting) return writeSetting(connection, { id: "module", section: setting.section, key: setting.key, expected: { kind: "value", value: setting.value }, desired: action.on })
      return writeSetting(connection, { id: setting.setting, expected: { kind: "value", value: setting.value }, desired: action.on })
    }
    case "cycle-workflow-mode":
    case "set-workflow-mode": {
      const reason = workflowModeUnavailableReason(current.capabilities)
      if (reason !== undefined) return { kind: "notice", severity: "warning", message: reason }
      const mode = action.kind === "cycle-workflow-mode" ? stepWorkflowsMode(current.workflowMode, action.direction) : action.mode
      if (mode === current.workflowMode) return { kind: "applied" }
      return capabilityOutcome(await connection.dispatch({ type: "settings.set_workflow_mode", expected: current.workflowMode, mode }))
    }
    case "set-module": {
      const enabled = current.capabilities.moduleIds.includes(action.moduleId)
      if (action.on === enabled) return { kind: "applied" }
      return capabilityOutcome(await connection.dispatch({ type: "settings.set_module", moduleId: action.moduleId, expected: enabled, enabled: action.on }))
    }
    case "cycle-web-search":
      return writeSetting(connection, {
        id: "webSearchProvider",
        expected: { kind: "value", value: current.webSearchProvider },
        desired: current.webSearchProvider === "chatgpt" ? "exa" : "chatgpt",
      })
    case "set-web-search":
      if (action.provider === current.webSearchProvider) return { kind: "applied" }
      return writeSetting(connection, { id: "webSearchProvider", expected: { kind: "value", value: current.webSearchProvider }, desired: action.provider })
    case "set-idle-compaction":
    case "set-shell-write-guard":
    case "set-show-thinking":
    case "set-show-build":
    case "set-reduce-motion": {
      const id = WORKSPACE_SWITCHES[action.kind]
      if (action.on === current[id]) return { kind: "applied" }
      return writeSetting(connection, { id, expected: { kind: "value", value: current[id] }, desired: action.on })
    }
    case "set-write-syntax-theme":
      return writeChange(connection, { id: "writeSyntaxTheme", expected: { kind: "value", value: current.writeSyntaxTheme }, desired: action.theme })
    case "set-compatible-rendering":
      return writeChange(connection, { id: "compatibleRendering", expected: { kind: "value", value: current.compatibleRendering }, desired: action.mode })
    case "set-session-list-preview":
      return writeChange(connection, { id: "sessionListPreview", expected: { kind: "value", value: current.sessionListPreview }, desired: action.count })
    case "set-session-list-side":
      return writeChange(connection, { id: "sessionListSide", expected: { kind: "value", value: current.sessionListSide }, desired: action.side })
    case "set-diff-colors":
      return writeChange(connection, { id: "diffColors", expected: { kind: "value", value: current.diffColors }, desired: action.mode })
    case "change-header":
    case "set-header-tabs":
      return writeHeader(connection, current, action)
    case "change-prompt-sections":
      return writePromptSections(connection, current.disabledPromptSections, action.change)
    case "set-module-number-list": {
      const setting = moduleSettingInForce(current, action.setting)
      return writeSetting(connection, { id: "module", section: setting.section, key: setting.key, expected: { kind: "value", value: [...setting.value] }, desired: [...action.value] })
    }
    case "set-git-ai-attribution":
    case "set-allow-training-routes": {
      const id = PROFILE_SWITCHES[action.kind]
      if (action.on === current[id]) return { kind: "applied" }
      return writeProfileSetting(connection, current.profileId, { id, expected: { kind: "value", value: current[id] }, desired: action.on })
    }
    case "reset-defaults": {
      return resetDefaults(connection, action.profileId, current, autoInstall)
    }
    case "set-auto-delete-session-days":
      return writeProjectSetting(connection, { id: "autoDeleteSessionDays", expected: { kind: "value", value: current.autoDeleteSessionDays }, desired: action.days })
    case "set-monitor-prs-until":
      return writeProjectSetting(connection, { id: "monitorPrsUntil", expected: { kind: "value", value: current.monitorPrsUntil }, desired: action.until })
    case "set-project-data":
      return writeProjectData(connection, current.projectData, action.place)
    case "set-compaction-threshold":
      if (action.tokens === current.compactionThreshold) return { kind: "applied" }
      return writeSetting(connection, {
        id: "proactiveCompactionThreshold",
        expected: { kind: "value", value: current.compactionThreshold },
        desired: action.tokens,
      })
    case "set-effort":
    case "set-fast":
      return saveSeat(connection, seat, action)
  }
}

async function toggleAutoInstall(connection: RuntimeConnection, state: UpdateAutoInstall | undefined): Promise<SettingOutcome> {
  if (state === undefined) return { kind: "notice", severity: "warning", message: "The update policy has not been read yet; try again in a moment." }
  // The toggle writes `persisted`; `effective` is what the runtime derives
  // from it, and writing back the derived value would fight the override.
  const enabled = !state.persisted
  const result = await connection.dispatch({ type: "settings.set_update_auto_install", expected: state.persisted, value: enabled })
  const copy = autoInstallCopy(state)
  return policyOutcome(result, copy.override === undefined ? undefined : copy.saved)
}

/** Chooses the place of project data, and says what follows for the projects. */
async function writeProjectData(connection: RuntimeConnection, value: PanelSettings["projectData"], place: PanelSettings["projectData"]): Promise<SettingOutcome> {
  if (place === value) return { kind: "applied" }
  const outcome = await writeSetting(connection, { id: "projectData", expected: { kind: "value", value }, desired: place })
  return outcome.kind === "applied" ? { kind: "notice", severity: "info", message: PROJECT_DATA_COPY.chosen[place] } : outcome
}

/** Writes one edit of the project's header against the readings and tabs in force. */
async function writeHeader(connection: RuntimeConnection, { header, headerTabs }: PanelSettings, action: Extract<InlineSettingAction, { readonly kind: "change-header" | "set-header-tabs" }>): Promise<SettingOutcome> {
  if (action.kind === "set-header-tabs") {
    if (action.count === headerTabs) return { kind: "applied" }
    return writeProjectSetting(connection, { id: "headerTabs", expected: { kind: "value", value: headerTabs }, desired: action.count })
  }
  const desired = changeHeaderChoice(header, action.change)
  if (desired === header) return { kind: "applied" }
  return writeProjectSetting(connection, { id: "header", expected: { kind: "value", value: header }, desired })
}

/** Writes one edit of the built-in instructions against the list in force. */
async function writePromptSections(connection: RuntimeConnection, value: readonly string[], change: PromptSectionChange): Promise<SettingOutcome> {
  const desired = changePromptSections(value, change)
  if (desired === value) return { kind: "applied" }
  return writeSetting(connection, { id: "disabledPromptSections", expected: { kind: "value", value }, desired })
}

interface SeatTarget {
  readonly scope: RuntimeModelAssignmentScope
  readonly slot: ModelSelectionSlot
}

/** Saves one inline change of `seat`, which is the session's that it was
 *  read for: the inline rows steer this conversation, not
 *  the defaults every new session inherits. */
async function saveSeat(connection: RuntimeConnection, seat: SettingsTarget["seat"], action: Extract<InlineSettingAction, { readonly kind: "set-effort" | "set-fast" }>): Promise<SettingOutcome> {
  if (seat === undefined) return { kind: "notice", severity: "warning", message: "The model has not been read yet; try again in a moment." }
  const { seatSlot: slot, seatSessionId: sessionId, seatModel } = seat.value
  const scope: RuntimeModelAssignmentScope = sessionId === undefined ? { kind: "defaults" } : { kind: "session", sessionId }
  const result = action.kind === "set-effort"
    ? await saveSeatEffort(connection, { scope, slot }, seatModel, action.effort)
    : await saveSeatSpeed(connection, { scope, slot }, action.on ? "fast" : "standard")
  if (typeof result === "string") return { kind: "notice", severity: "warning", message: result }
  return result.warning === undefined ? { kind: "applied" } : { kind: "notice", severity: "warning", message: result.warning }
}

/** Saves the effort stop that the inline slider names for the model of the
 *  snapshot's seat, or answers why it cannot. */
async function saveSeatEffort(connection: RuntimeConnection, { scope, slot }: SeatTarget, model: string | undefined, effort: string): Promise<RuntimeSaveModelEffortResult | string> {
  const unavailable = "That effort is no longer available. Check the selected model and choose again."
  if (model === undefined) return unavailable
  // Re-read rather than trusting the snapshot: the row names a stop by its
  // string form, and the typed effort value the mutation wants comes from
  // the runtime's own current list. The seat's profile entry is read with
  // it, so the save expects the entry in force when it runs.
  const [efforts, assignments] = await Promise.all([
    connection.query({ type: "effortOptions", scope, slot, model }),
    connection.query({ type: "modelAssignments", scope, slots: [slot] }),
  ])
  const picked = efforts.find((entry) => entry.selectable && String(entry.effort) === effort)
  if (!picked) return unavailable
  const expected = assignments[0]?.configured ?? { kind: "absent" } as const
  return connection.dispatch({ type: "model.save_effort", scope, slot, model, effort: picked.effort, expected })
}

/** Saves the speed of the snapshot's seat alone, so a seat that follows a tier
 *  or a default still does, or answers why it cannot. */
async function saveSeatSpeed(connection: RuntimeConnection, { scope, slot }: SeatTarget, speed: "fast" | "standard"): Promise<RuntimeSaveModelEffortResult | string> {
  const [seat] = await connection.query({ type: "modelAssignments", scope, slots: [slot] })
  if (seat === undefined) return "Fast did not change: no model serves this session or agent now."
  return connection.dispatch({ type: "model.save_effort", scope, slot, speed, expected: seat.configured })
}

/** The module setting as `current` holds it, so a write states the value in
 *  force when it runs, not the one its row showed at the tap. A setting that
 *  `current` no longer lists keeps the row's value, and the runtime refuses
 *  the write if that value is stale. */
function moduleSettingInForce<S extends PanelModuleSetting>(current: PanelSettings, setting: S): S {
  const id = moduleSettingId(setting)
  return current.moduleSettings.find((candidate): candidate is S => candidate.control === setting.control && moduleSettingId(candidate) === id) ?? setting
}

type DispatchResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

/** A capability write's result. The runtime states a refusal, such as a
 *  dependency that must be turned off first, in its own words. */
function capabilityOutcome(result: DispatchResult): SettingOutcome {
  return result.ok ? { kind: "applied" } : { kind: "notice", severity: "warning", message: `Flywheel did not change that capability: ${result.error}` }
}

/** A runtime policy write's result. `saved` says what a write changed while
 *  an override holds the policy for this run, because the switch alone cannot
 *  show that the change waits for the next run. */
function policyOutcome(result: DispatchResult, saved: string | undefined): SettingOutcome {
  if (!result.ok) return { kind: "notice", severity: "warning", message: `Flywheel did not change that setting: ${result.error}` }
  return saved === undefined ? { kind: "applied" } : { kind: "notice", severity: "info", message: saved }
}

/** One config write, with what the client believed still true.
 *
 *  The runtime refuses a write whose `expected` no longer matches, which is what
 *  stops a second client, or a hand edit of the file, being silently
 *  overwritten by a menu somebody opened a minute ago. */
async function writeSetting(connection: RuntimeConnection, setting: WorkspaceConfigSetting): Promise<SettingOutcome> {
  return settingOutcome(await connection.dispatch({ type: "config.mutate", setting }))
}

/** Writes a setting that takes one of several values, unless it has that value already. */
async function writeChange(connection: RuntimeConnection, setting: Extract<WorkspaceConfigSetting, { readonly id: "writeSyntaxTheme" | "compatibleRendering" | "sessionListPreview" | "sessionListSide" | "diffColors" }>): Promise<SettingOutcome> {
  if (setting.expected.kind === "value" && setting.expected.value === setting.desired) return { kind: "applied" }
  return writeSetting(connection, setting)
}

type ProfileConfigSetting = Extract<RuntimeConfigMutation, { readonly target: { readonly kind: "profile" } }>["setting"]
type ProjectConfigSetting = Extract<RuntimeConfigMutation, { readonly target: { readonly kind: "project" } }>["setting"]

async function writeProjectSetting(connection: RuntimeConnection, setting: ProjectConfigSetting): Promise<SettingOutcome> {
  if (setting.expected.kind === "value" && setting.expected.value === setting.desired) return { kind: "applied" }
  return settingOutcome(await connection.dispatch({ type: "config.mutate", target: { kind: "project" }, setting }))
}

async function writeProfileSetting(connection: RuntimeConnection, profileId: string, setting: ProfileConfigSetting): Promise<SettingOutcome> {
  return settingOutcome(await connection.dispatch({ type: "config.mutate", target: { kind: "profile", profileId }, setting }))
}

function settingOutcome(result: RuntimeConfigMutationResult): SettingOutcome {
  switch (result.kind) {
    case "committed":
      return { kind: "applied" }
    case "committed-with-durability-warning":
      return { kind: "notice", severity: "info", message: result.warning }
    case "write-outcome-unknown":
      return { kind: "notice", severity: "warning", message: result.message }
    case "committed-with-degraded-application":
      // The file changed and something in the runtime did not follow. A
      // setting that reads as set while behaving as unset is the worst of the
      // outcomes here, so it is the loudest.
      return { kind: "notice", severity: "warning", message: `Flywheel saved the change but could not apply it everywhere. Restart Flywheel to apply it.${result.durabilityWarning === undefined ? "" : ` ${result.durabilityWarning}`}` }
    default:
      return { kind: "notice", severity: "warning", message: `The setting did not change. ${result.message}` }
  }
}
