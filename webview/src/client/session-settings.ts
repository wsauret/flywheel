import type { RuntimeConfigValues } from "../../../src/protocol/settings/runtime-config-protocol-types.js"
import type { ModuleId } from "../../../src/protocol/runtime/module-ids.js"
import { configProblemText, configStatusText } from "../../../src/protocol/settings/config-problem-copy.js"
import { currentOf, type Current, type Held } from "../../../src/protocol/runtime/reading.js"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { ModelSelectionSlot } from "../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { ModuleConfigBooleanControl, ModuleConfigNumberListControl, ModuleProtocolRow, RuntimeModulesView } from "../../../src/protocol/runtime/module-protocol-types.js"
import { capabilityPreset, settingsRevision, type CapabilityPresetReading } from "../../../src/protocol/client/capabilities.js"
import type { WriteSyntaxThemeId } from "../../../src/protocol/settings/write-syntax-theme.js"
import type { RuntimeRoleAssignmentEntry } from "../../../src/protocol/auth/role-protocol-types.js"
import type { RuntimeAuthProfileView } from "../../../src/protocol/auth/auth-status-protocol-types.js"

/** The modules a person can turn on or off here: installed, with a control. */
function switchableModules(view: Pick<RuntimeModulesView, "modules">): readonly ModuleProtocolRow[] {
  return view.modules.filter((module) => module.installed && module.setting !== undefined)
}

/** One effort stop the chat seat can be set to, as the panel's slider shows it. */
export interface PanelEffortOption {
  readonly effort: string | null
  readonly label: string
  readonly current: boolean
  readonly selectable: boolean
}

/** Everything the command panel's settings rows read, in one snapshot.
 *
 *  Effective and persisted are both carried because they answer different
 *  questions: the row shows what is in force, and a mutation must state what
 *  was stored, or a CLI override would make the toggle fight itself. */
/** One setting the runtime rejected or normalized, named so the row can say
 *  so, and what that means for the value in force. */
interface SettingProblem {
  readonly settingId: string
  readonly message: string
}

/** One provider-scoped numeric setting as the sheet edits it: the declaration
 *  the module made, and the value in force for the profile. */
export interface PanelProviderSetting {
  readonly providerId: string
  readonly key: string
  readonly label: string
  readonly description: string
  readonly min: number
  readonly max: number
  readonly off: number
  readonly value: number
}

/** A module row carries the value and target it showed, even during disposal. */
export type PanelModuleSetting =
  | (ModuleConfigBooleanControl & { readonly value: boolean })
  | (ModuleConfigNumberListControl & { readonly value: readonly number[] } & (
    | { readonly scope: "profile"; readonly profileId: string }
    | { readonly scope?: never }
  ))

/** The panel's settings rows that belong to the workspace, not to a session. */
export interface WorkspaceSettings {
  /** The `settingsRevision` of these settings. */
  readonly revision: string
  /** The runtime's capability view, as its last module patch or read published it. */
  readonly capabilities: RuntimeModulesView
  readonly moduleIds: readonly ModuleId[]
  readonly capabilitiesOn: number
  readonly capabilitiesTotal: number
  /** Which preset the module set matches, or custom when it matches neither. */
  readonly capabilityPreset: CapabilityPresetReading
  readonly workflowMode: "off" | "ask" | "on"
  readonly persistentProcesses: { readonly effective: boolean; readonly persisted: boolean; readonly forcedByCli: boolean }
  readonly compactionThreshold: number
  readonly autoDeleteSessionDays: number
  readonly monitorPrsUntil: RuntimeConfigValues["monitorPrsUntil"]
  readonly projectData: "project-folder" | "flywheel-folder"
  readonly idleCompaction: boolean
  readonly shellWriteGuard: boolean
  readonly webSearchProvider: "chatgpt" | "exa"
  readonly showThinking: boolean
  /** Whether the welcome card shows the backend's build. */
  readonly showBuild: boolean
  readonly writeSyntaxTheme: WriteSyntaxThemeId
  readonly theme?: string
  /** The ids of the project's chosen header readings, in order. */
  readonly header: readonly string[]
  /** How many whole tabs the terminal header always shows in the project. */
  readonly headerTabs: number
  /** The account's list of the built-in instruction sections that are off, as its file names them. */
  readonly disabledPromptSections: readonly string[]
  readonly compatibleRendering: "auto" | "on" | "off"
  readonly sessionListPreview: RuntimeConfigValues["sessionListPreview"]
  readonly sessionListSide: "right" | "left"
  readonly reduceMotion: boolean
  readonly fontTipDismissed: boolean
  readonly diffColors: "theme" | "standard"
  /** Shared module rows, plus profile rows once a profile is selected. */
  readonly moduleSettings: readonly PanelModuleSetting[]
  /** Settings the runtime could not accept as written, for the rows to annotate. */
  readonly problems: readonly SettingProblem[]
  /** The configuration file's state when it is not simply valid. */
  readonly configStatus?: string
  /** Configuration problems the runtime reported, the module error among
   *  them. They explain why a setting row may not be doing what
   *  it says, so the panel pins them above everything. */
  readonly configProblems: readonly string[]
}

interface ProfileSettings extends Pick<WorkspaceSettings, "moduleSettings"> {
  readonly profileId: string
  readonly profile: { readonly displayName: string; readonly count: number }
  readonly providerSettings: readonly PanelProviderSetting[]
  readonly gitAiAttribution: boolean
  readonly allowTrainingRoutes: boolean
}

/** The seat in use, which belongs to one session, or to the defaults with no
 *  session open. A page keeps the seat of every session it keeps resident, so
 *  a return names the seat without a read. */
export interface PanelSeat {
  /** The seat the panel's model rows read and write: the running agent's while
   *  an agent of a workflow runs, otherwise the chat's. */
  readonly seatSlot: ModelSelectionSlot
  /** The seat's current model, absent while no provider serves one. */
  readonly seatModel?: string
  /** The seat's current effort, beside its model. Absent for a model that takes none. */
  readonly seatEffort?: string
  /** The speed the seat asks for, which stays while its model does not offer Fast. Absent is standard speed. */
  readonly seatSpeed?: RuntimeRoleAssignmentEntry["speed"]
  /** The seat runs fast now, as the runtime derives it. */
  readonly seatRunsFast?: true
  /** The session the seat was read for. Present means the inline rows steer
   *  this session's own override; absent means they edit the defaults. */
  readonly seatSessionId?: string
}

/** What the settings rows show: the workspace's settings with those of the shown chat's profile. */
export type PanelSettings = WorkspaceSettings & ProfileSettings

/** What a settings write states and targets: the settings in force, and the seat of the session that the panel steers.
 *  Each is undefined until it is known for that session, also while the last chat's stands in. */
export interface SettingsTarget {
  readonly settings: Current<PanelSettings> | undefined
  readonly seat: Current<PanelSeat> | undefined
}

/** The target of a settings write now. */
export function settingsTargetOf({ panelSettings, seat }: { readonly panelSettings: Held<PanelSettings>; readonly seat: Held<PanelSeat> }): SettingsTarget {
  return { settings: currentOf(panelSettings), seat: currentOf(seat) }
}

/** The seat that `entry` serves, scoped to `sessionId` when there is one: the panel's inline rows steer this
 *  conversation, and only the Models browser edits the defaults every new session inherits. */
export function panelSeat(sessionId: string | undefined, slot: ModelSelectionSlot, entry: RuntimeRoleAssignmentEntry | undefined): PanelSeat {
  return {
    seatSlot: slot, ...(sessionId === undefined ? {} : { seatSessionId: sessionId }),
    ...(entry === undefined ? {} : {
      seatModel: entry.model, ...(entry.effort === undefined ? {} : { seatEffort: entry.effort }),
      ...(entry.speed === undefined ? {} : { seatSpeed: entry.speed }),
      ...(entry.runsFast === undefined ? {} : { seatRunsFast: entry.runsFast }),
    }),
  }
}

const scopeOf = (sessionId: string | undefined) => sessionId === undefined ? { kind: "defaults" } as const : { kind: "session", sessionId } as const

/** What serves `slot`, or undefined when no provider is connected yet. */
export async function readServingEntry(connection: Pick<RuntimeConnection, "query">, sessionId: string | undefined, slot: ModelSelectionSlot): Promise<RuntimeRoleAssignmentEntry | undefined> {
  return (await connection.query({ type: "modelAssignments", scope: scopeOf(sessionId), slots: [slot] }))[0]
}

/** The effort stops that `model` offers in the seat. Empty when the model has no effort choice. */
export async function readEffortStops(connection: Pick<RuntimeConnection, "query">, sessionId: string | undefined, slot: ModelSelectionSlot, model: string): Promise<readonly PanelEffortOption[]> {
  const efforts = await connection.query({ type: "effortOptions", scope: scopeOf(sessionId), slot, model })
  return efforts.map((entry) => ({ effort: entry.effort, label: entry.label, current: entry.current === true, selectable: entry.selectable }))
}

/** Apply the held auth profile to this configuration without reading again on a tab change. */
export interface WorkspaceReading extends WorkspaceSettings {
  forProfile(profile: RuntimeAuthProfileView): ProfileSettings
}

export async function readWorkspaceSettings(connection: Pick<RuntimeConnection, "query">): Promise<WorkspaceReading> {
  const [modules, config] = await Promise.all([
    connection.query({ type: "moduleSnapshot" }),
    connection.query({ type: "configSnapshot" }),
  ])
  const view = modules.capabilities
  const switchable = switchableModules(view)
  const values = config.config.values
  const providers = view.modules.flatMap((module) => module.effective ? module.providerSettings ?? [] : [])
  const moduleSettings: PanelModuleSetting[] = []
  const profileLists: ModuleConfigNumberListControl[] = []
  for (const module of view.modules) {
    if (!module.effective) continue
    for (const control of module.configSettings ?? []) {
      if (control.control === "config-number-list") {
        const { scope, ...list } = control
        if (scope === "profile") profileLists.push(control)
        else {
          const value = values.moduleSections[list.section]?.[list.key]
          moduleSettings.push({ ...list, value: value === undefined || typeof value === "boolean" ? list.defaultValue : value })
        }
      } else if ("section" in control) {
        const value = values.moduleSections[control.section]?.[control.key]
        moduleSettings.push({ ...control, value: typeof value === "boolean" ? value : control.defaultValue })
      } else moduleSettings.push({ ...control, value: values[control.setting] })
    }
  }
  return {
    revision: settingsRevision(config.config, view),
    capabilities: view,
    moduleIds: view.modules.filter((module) => module.effective).map((module) => module.id),
    capabilitiesOn: switchable.filter((module) => module.effective).length,
    capabilitiesTotal: switchable.length,
    capabilityPreset: capabilityPreset(view),
    workflowMode: view.workflowsMode,
    persistentProcesses: view.persistentProcesses,
    compactionThreshold: values.proactiveCompactionThreshold,
    autoDeleteSessionDays: values.autoDeleteSessionDays,
    monitorPrsUntil: values.monitorPrsUntil,
    projectData: values.projectData,
    idleCompaction: values.idleCompaction,
    shellWriteGuard: values.shellWriteGuard,
    webSearchProvider: values.webSearchProvider,
    showThinking: values.showThinking,
    showBuild: values.showBuild,
    writeSyntaxTheme: values.writeSyntaxTheme,
    ...(values.theme === undefined ? {} : { theme: values.theme }),
    header: values.header,
    headerTabs: values.headerTabs,
    disabledPromptSections: values.disabledPromptSections,
    compatibleRendering: values.compatibleRendering,
    sessionListPreview: values.sessionListPreview,
    sessionListSide: values.sessionListSide,
    reduceMotion: values.reduceMotion,
    fontTipDismissed: values.fontTipDismissed,
    diffColors: values.diffColors,
    moduleSettings,
    forProfile({ id, displayName, availableProfiles }) {
      const profile = values.profiles[id]
      return {
        profileId: id,
        profile: { displayName, count: availableProfiles.length },
        moduleSettings: moduleSettings.concat(profileLists.map((list): PanelModuleSetting => ({
          ...list, scope: "profile", profileId: id,
          value: profile?.moduleSections?.[list.section]?.[list.key] ?? list.defaultValue,
        }))),
        providerSettings: providers.map((setting) => ({
          providerId: setting.providerId, key: setting.key, label: setting.label, description: setting.description, min: setting.min, max: setting.max, off: setting.off,
          value: profile?.providers[setting.providerId]?.[setting.key] ?? setting.defaultValue,
        })),
        gitAiAttribution: profile?.gitAiAttribution ?? false,
        allowTrainingRoutes: profile?.allowTrainingRoutes ?? false,
      }
    },
    problems: config.config.diagnostics.map((diagnostic) => ({ settingId: diagnostic.settingId, message: configProblemText(diagnostic.reason, config.config.status) })),
    ...(config.config.status.kind === "valid" ? {} : { configStatus: configStatusText(config.config.status) }),
    configProblems: view.warnings,
  }
}

/** True while the desktop notifications setting is on and its module is in
 *  force. The terminal and the page read this one setting. */
export function desktopNotificationsOn(settings: WorkspaceSettings | undefined): boolean {
  return settings?.moduleSettings.some((setting) => setting.control === "config-boolean" && !("section" in setting) && setting.setting === "notificationsDesktop" && setting.value) ?? false
}
