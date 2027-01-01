import type { PR_WATCH_DEFAULTS, SESSION_LIST_PREVIEWS } from "./setting-catalog.js"
import type { Effort } from "../../infra/definitions/workflow/workflow-types.js"
import type { RuntimePosition } from "../runtime/runtime-ui-protocol-types.js"
import type { WriteSyntaxThemeId } from "./write-syntax-theme.js"

interface RuntimeConfigDictionary<Value> { readonly [key: string]: Value }
interface RuntimeConfigProfile {
  readonly gitAiAttribution: boolean
  readonly allowTrainingRoutes: boolean
  readonly roles: RuntimeConfigDictionary<RuntimeConfigRole>
  /** Provider-scoped numeric settings, keyed by provider then by the setting
   *  key each provider module declares. Every declared key is present: the
   *  runtime fills the declared default where the profile authored none. */
  readonly providers: RuntimeConfigDictionary<RuntimeConfigDictionary<number>>
  /** Unset profile keys use the module control's declared default. */
  readonly moduleSections?: RuntimeConfigDictionary<RuntimeConfigDictionary<readonly number[]>>
}
type RuntimeConfigRole = {
  readonly model?: string
  readonly effort?: Effort
}

export interface RuntimeConfigValues {
  readonly theme?: string
  readonly moduleSelection: readonly string[]
  /** The ids of the sections of the built-in instructions that the person turned off (PI-CAP-036), as the file states
   *  them. `promptSectionsOff` gives the sections that are off, and `changePromptSections` the list after an edit,
   *  which keeps an id that this build does not know. */
  readonly disabledPromptSections: readonly string[]
  readonly allowPersistentProcesses: boolean
  /** Whether a writing agent's shell refuses recognized writes outside the project (PI-AGENT-068). */
  readonly shellWriteGuard: boolean
  readonly foregroundBashHoldSeconds: number
  readonly showThinking: boolean
  readonly idleCompaction: boolean
  readonly writeSyntaxTheme: WriteSyntaxThemeId
  readonly requireWorkflowConfirmation: boolean
  readonly diffColors: "theme" | "standard"
  readonly compatibleRendering: "auto" | "on" | "off"
  readonly sessionListPreview: typeof SESSION_LIST_PREVIEWS[number]
  readonly sessionListSide: "right" | "left"
  readonly reduceMotion: boolean
  readonly webSearchProvider: "chatgpt" | "exa"
  readonly fontTipDismissed: boolean
  readonly tabsHintDismissed: boolean
  readonly acknowledgedReleaseVersion?: string
  readonly proactiveCompactionThreshold: number
  /** Whether cards in the attached project show their build. Each project
   *  setting is resolved for the attached project only; the runtime never
   *  sends other projects' settings (ARCH-RUNTIME-086). */
  readonly showBuild: boolean
  /** Days after which the attached project's unused chats are deleted; 0 is off (PI-INTERACTION-065). */
  readonly autoDeleteSessionDays: number
  readonly monitorPrsUntil: (typeof PR_WATCH_DEFAULTS)[number]
  /** Where the data of new projects goes (PI-INTERACTION-260): the person's choice, or without one the place that holds
   *  for the account. A mutation can state this value as expected also while no one chose. */
  readonly projectData: "project-folder" | "flywheel-folder"
  /** Only declared account keys from UI-safe module sections. */
  readonly moduleSections: RuntimeConfigDictionary<RuntimeConfigDictionary<boolean | readonly number[]>>
  readonly autoInstall: boolean
  /** The ids of the attached project's chosen header readings, in order. An id that no reading
   *  has stays in the list, so a write keeps it (PI-INTERACTION-232). */
  readonly header: readonly string[]
  /** How many whole tabs the terminal header always shows in the attached project (PI-INTERACTION-235). */
  readonly headerTabs: number
  /** Whether the terminal and the browser page the desktop when a session asks the person a question. */
  readonly notificationsDesktop: boolean
  readonly profiles: RuntimeConfigDictionary<RuntimeConfigProfile>
  readonly keybindings: RuntimeConfigDictionary<string>
  readonly budget: { readonly max_invocations: number; readonly max_tokens: number; readonly max_wall_clock_minutes: number }
  readonly workflow: { readonly max_attempts: number }
}

export type RuntimeConfigStatusView =
  | { readonly kind: "valid" }
  | { readonly kind: "missing"; readonly message: "The configuration file is missing. Default values are active." }
  | { readonly kind: "malformed"; readonly fallback: "defaults"; readonly message: "The configuration is malformed. Default values are active." }
  | { readonly kind: "malformed"; readonly fallback: "last-valid"; readonly message: "The configuration is malformed. The last valid values remain active." }
  /** The project's own settings file has the fault, and every account setting is in force. A fault of the account's file is stated first. */
  | { readonly kind: "malformed"; readonly fallback: "defaults"; readonly message: "This project's settings.toml, in its folder under ~/.flywheel/projects, is malformed. The project's settings have their default values." }
  | { readonly kind: "malformed"; readonly fallback: "last-valid"; readonly message: "This project's settings.toml, in its folder under ~/.flywheel/projects, is malformed. The project's last valid settings remain active." }
  | { readonly kind: "disposed"; readonly message: "The configuration owner is disposed." }

interface RuntimeConfigWarning {
  readonly code: "config-normalized"
  readonly message: "Some configuration values were ignored or normalized."
}

type RuntimeConfigSettingId =
  | "theme" | "header" | "moduleSelection" | "disabledPromptSections" | "allowPersistentProcesses" | "shellWriteGuard" | "foregroundBashHoldSeconds"
  | "showThinking" | "idleCompaction" | "writeSyntaxTheme" | "requireWorkflowConfirmation" | "diffColors" | "compatibleRendering" | "sessionListPreview" | "sessionListSide" | "reduceMotion"
  | "webSearchProvider" | "fontTipDismissed" | "tabsHintDismissed" | "acknowledgedReleaseVersion"
  | "proactiveCompactionThreshold" | "gitAiAttribution" | "allowTrainingRoutes"
  | "autoInstall" | "notificationsDesktop" | "showBuild" | "autoDeleteSessionDays" | "monitorPrsUntil" | "projectData"

export type RuntimeConfigDiagnostic = {
  readonly kind: "setting"
  readonly settingId: RuntimeConfigSettingId
  readonly reason: "invalid-value" | "normalized-value" | "unknown-entry"
}

export interface RuntimeConfigView {
  readonly revision: number
  readonly values: RuntimeConfigValues
  readonly status: RuntimeConfigStatusView
  readonly warnings: readonly RuntimeConfigWarning[]
  readonly diagnostics: readonly RuntimeConfigDiagnostic[]
}

export interface RuntimeConfigSnapshotResult {
  readonly snapshotPosition: RuntimePosition
  readonly config: RuntimeConfigView
}

export type RuntimeConfigPatchPayload = { readonly kind: "config.changed"; readonly config: RuntimeConfigView }

/** The value a config mutation expects to find at its key: `absent` when the
 *  file states no value there. A write whose expectation no longer matches the
 *  file is refused as stale and publishes nothing (ARCH-RUNTIME-060). */
export type RuntimeConfigExpected<T> = { readonly kind: "absent" } | { readonly kind: "value"; readonly value: T }

type RuntimeConfigSettingMutation<Id extends string, Value> = {
  readonly id: Id
  readonly expected: RuntimeConfigExpected<Value>
  readonly desired: Value
}

type RuntimeConfigModuleSetting = RuntimeConfigSettingMutation<"module", boolean | readonly number[]> & { readonly section: string; readonly key: string }

type RuntimeConfigWorkspaceSetting =
  | RuntimeConfigSettingMutation<"theme", string>
  | RuntimeConfigSettingMutation<"moduleSelection", readonly string[]>
  | RuntimeConfigSettingMutation<"disabledPromptSections", readonly string[]>
  | RuntimeConfigSettingMutation<"allowPersistentProcesses", boolean>
  | RuntimeConfigSettingMutation<"shellWriteGuard", boolean>
  | RuntimeConfigSettingMutation<"foregroundBashHoldSeconds", number>
  | RuntimeConfigSettingMutation<"showThinking", boolean>
  | RuntimeConfigSettingMutation<"showBuild", boolean>
  | RuntimeConfigSettingMutation<"idleCompaction", boolean>
  | RuntimeConfigSettingMutation<"writeSyntaxTheme", WriteSyntaxThemeId>
  | RuntimeConfigSettingMutation<"requireWorkflowConfirmation", boolean>
  | RuntimeConfigSettingMutation<"diffColors", "theme" | "standard">
  | RuntimeConfigSettingMutation<"compatibleRendering", "auto" | "on" | "off">
  | RuntimeConfigSettingMutation<"sessionListPreview", RuntimeConfigValues["sessionListPreview"]>
  | RuntimeConfigSettingMutation<"sessionListSide", "right" | "left">
  | RuntimeConfigSettingMutation<"reduceMotion", boolean>
  | RuntimeConfigSettingMutation<"webSearchProvider", "chatgpt" | "exa">
  | RuntimeConfigSettingMutation<"fontTipDismissed", boolean>
  | RuntimeConfigSettingMutation<"tabsHintDismissed", boolean>
  | RuntimeConfigSettingMutation<"acknowledgedReleaseVersion", string>
  | RuntimeConfigSettingMutation<"proactiveCompactionThreshold", number>
  | RuntimeConfigSettingMutation<"projectData", RuntimeConfigValues["projectData"]>
  | RuntimeConfigModuleSetting
  | RuntimeConfigSettingMutation<"autoInstall", boolean>
  | RuntimeConfigSettingMutation<"notificationsDesktop", boolean>

/** One provider-scoped numeric setting. The runtime accepts only a key a
 *  provider module declares, within its declared bounds. */
type RuntimeConfigProviderSetting = RuntimeConfigSettingMutation<"provider", number> & { readonly providerId: string; readonly key: string }

type RuntimeConfigProfileSetting =
  | RuntimeConfigModuleSetting
  | RuntimeConfigSettingMutation<"gitAiAttribution", boolean>
  | RuntimeConfigSettingMutation<"allowTrainingRoutes", boolean>
  | RuntimeConfigProviderSetting

type RuntimeConfigProjectSetting =
  | RuntimeConfigSettingMutation<"autoDeleteSessionDays", number>
  | RuntimeConfigSettingMutation<"monitorPrsUntil", RuntimeConfigValues["monitorPrsUntil"]>
  | RuntimeConfigSettingMutation<"header", readonly string[]>
  | RuntimeConfigSettingMutation<"headerTabs", number>

export type RuntimeConfigMutation =
  | { readonly type: "config.mutate"; readonly target?: { readonly kind: "workspace" }; readonly setting: RuntimeConfigWorkspaceSetting }
  | { readonly type: "config.mutate"; readonly target: { readonly kind: "profile"; readonly profileId: string }; readonly setting: RuntimeConfigProfileSetting }
  /** The runtime derives the project from the connection's project, so a client never names one. */
  | { readonly type: "config.mutate"; readonly target: { readonly kind: "project" }; readonly setting: RuntimeConfigProjectSetting }
  /** Puts every user-facing setting back to its default, including the named
   *  profile's provider and module settings. The runtime owns the defaults, so a
   *  client never restates them. */
  | { readonly type: "config.reset"; readonly profileId: string }

export type RuntimeConfigMutationResult =
  | { readonly kind: "stale"; readonly message: "The configuration changed before this update. Try again." }
  | { readonly kind: "lock-failed"; readonly message: "The configuration is busy. Try again." }
  | { readonly kind: "parse-or-decode-failed"; readonly message: "The configuration is invalid and was not changed." }
  | { readonly kind: "write-not-applied"; readonly message: "The configuration could not be saved." }
  | { readonly kind: "write-outcome-unknown"; readonly message: "Saving the configuration could not be verified. Refresh before trying again." }
  | { readonly kind: "disposed"; readonly message: "Configuration updates are unavailable." }
  | { readonly kind: "committed"; readonly revision: number }
  | { readonly kind: "committed-with-durability-warning"; readonly revision: number; readonly warning: "The configuration was saved, but publication verification or durability could not be confirmed." }
  | { readonly kind: "committed-with-degraded-application"; readonly revision: number; readonly errors: readonly ["A runtime component could not apply the configuration change."]; readonly durabilityWarning?: "The configuration was saved, but publication verification or durability could not be confirmed." }

export function runtimeConfigCursor() {
  return { scope: "workspace", domain: "config" } as const
}
