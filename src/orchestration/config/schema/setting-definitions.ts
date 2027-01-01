import { Effect, Schema } from "effect";
import { PROJECT_DATA_KEY, PROJECT_DATA_PLACES } from "../../../infra/projects/project-place.js";
import { parseReleaseVersion } from "../../../infra/update/version-order.js";
import { isAuthProfileName } from "../../../infra/platform/files/paths.js";
import { TierConfigSchema } from "../../../infra/definitions/workflow/workflow-types.js";
import { CacheRetentionPolicySchema } from "../../../infra/providers/llm/access/provider-options.js";
import { CONFIG_PROVIDER_APIS } from "../../../infra/providers/llm/custom-provider-registry.js";
import { FIXED_EFFORTS } from "../../../infra/providers/llm/models/reasoning-effort.js";
import { DEFAULT_BUDGET } from "../../../workflows/run/budget.js";
import { DEFAULT_MODULE_IDS } from "../../../protocol/runtime/module-ids.js";
import { DEFAULT_HEADER, DEFAULT_HEADER_TABS } from "../../../protocol/client/session/header/header-choice.js";
import { type FirstPartyModule, installedModules } from "../../module-contract/module-catalog.js";
import { installedConfigSections } from "./config-section.js";
import { COMPATIBLE_RENDERING_MODES, PR_WATCH_DEFAULTS, SESSION_LIST_PREVIEWS, SESSION_LIST_SIDES, settingCatalogRowFor, type SettingCatalogRow } from "../../../protocol/settings/setting-catalog.js";
import { changePromptSections } from "../../../protocol/settings/prompt-sections.js";
import { DEFAULT_WRITE_SYNTAX_THEME_ID, WRITE_SYNTAX_THEME_IDS, WRITE_SYNTAX_THEME_OPTIONS, WriteSyntaxThemeIdSchema } from "../../../protocol/settings/write-syntax-theme.js";

const DEFAULT_PROACTIVE_COMPACTION_THRESHOLD = 500_000;
export const MIN_PROACTIVE_COMPACTION_THRESHOLD = 50_000;
const DEFAULT_THEME_SELECTION = "flywheel";
const DEFAULT_FOREGROUND_BASH_HOLD_SECONDS = 240;
const MAX_FOREGROUND_BASH_HOLD_SECONDS = 2_147_483;

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const AuthProfileNameSchema = Schema.String.check(Schema.makeFilter((name) => isAuthProfileName(name) || "invalid auth profile name"));
const described = <S extends Schema.Top>(schema: S, description: string) => schema.pipe(Schema.annotate({ description }));
const BudgetConfigSchema = Schema.Struct({
  max_invocations: described(NonNegativeInt.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_BUDGET.max_invocations))), "Maximum attempts that a workflow can start. Flywheel checks it before each attempt; a running agent always finishes."),
  max_tokens: described(NonNegativeInt.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_BUDGET.max_tokens))), "Maximum tokens that a workflow can use. Flywheel checks it before each attempt; a running agent always finishes."),
  max_wall_clock_minutes: described(NonNegativeInt.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_BUDGET.max_wall_clock_minutes))), "Maximum workflow wall-clock minutes, counted from the workflow launch. Flywheel checks it before each attempt; a running agent always finishes."),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_BUDGET)));

export type ApplicationMode = "live" | "next-request" | "replace-resource" | "use-time-revalidate" | "next-use";
export interface SettingApplication {
  readonly mode: ApplicationMode;
  readonly path: readonly string[];
}
export type ProtocolExposure = "ui-safe" | "secret";

/** One identity per setting (ARCH-NAMING-009): the definition id keys the store and the
 *  factory table, and this kebab rendering is the settings row's surface id. */
export function settingRowId(definition: { readonly id: string }): string {
  return definition.id.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

interface SettingValueLabels {
  readonly [value: string]: string;
}

/** How a settings row edits the setting. Its name, description, and place
 *  come from the setting catalog (ARCH-PROTOCOL-066), keyed by setting id. */
type SettingPresentation =
  | { readonly kind: "none" }
  | { readonly kind: "simple-boolean"; readonly valueFormat: "yes-no" }
  | {
      readonly kind: "simple-enum";
      readonly values: readonly string[];
      readonly valueLabels?: SettingValueLabels;
      readonly valueFormat: "yes-no" | "title-case";
    }
  | { readonly kind: "validated-edit" }
  | { readonly kind: "custom-row" };

type SettingValue = string | number | boolean | readonly number[] | readonly string[];
type SettingSchema = Schema.Top;

type PersistedSettingBase = {
  readonly id: string;
  readonly schema: SettingSchema;
  readonly presentation: SettingPresentation;
  readonly applications: readonly [SettingApplication, ...SettingApplication[]];
  readonly protocolExposure: ProtocolExposure;
  readonly seed?: true;
  /** The setting describes the computer that holds the file, so setup of another machine never sends it. */
  readonly machineOnly?: true;
  /** What a settings reset writes: a value, or a rule that reads the configuration before the reset. */
  readonly reset?: SettingValue | ((config: { readonly disabled_prompt_sections: readonly string[] }) => SettingValue);
};

export type PersistedSettingDefinition =
  | (PersistedSettingBase & { readonly kind: "root-scalar"; readonly ownership: "generated-writer"; readonly path: readonly [string] })
  | (PersistedSettingBase & { readonly kind: "nested-scalar"; readonly ownership: "generated-writer"; readonly path: readonly [string, ...string[]] })
  | (PersistedSettingBase & { readonly kind: "custom-writer"; readonly ownership: "custom-writer"; readonly path: readonly [string, ...string[]] })
  | (PersistedSettingBase & { readonly kind: "runtime-owned"; readonly ownership: "runtime-owned"; readonly path: readonly [string] });


const theme = { kind: "root-scalar", ownership: "generated-writer", id: "theme", path: ["theme"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.optionalKey(Schema.String), presentation: { kind: "custom-row" }, reset: DEFAULT_THEME_SELECTION } as const satisfies PersistedSettingDefinition;
// The ids are open strings, so a section that a newer Flywheel names stays in the file.
const disabledPromptSections = { kind: "root-scalar", ownership: "generated-writer", id: "disabledPromptSections", path: ["disabled_prompt_sections"], applications: [{ mode: "next-request", path: [] }], protocolExposure: "ui-safe", schema: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))), presentation: { kind: "custom-row" }, reset: (config) => changePromptSections(config.disabled_prompt_sections, { kind: "all-on" }) } as const satisfies PersistedSettingDefinition;
const moduleSelection = { kind: "custom-writer", ownership: "custom-writer", id: "moduleSelection", path: ["disabled_modules"], applications: [{ mode: "next-request", path: [] }, { mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_MODULE_IDS)), Schema.annotate({ description: "Turn off Flywheel modules that are on by default, by canonical module id. Every such module is on unless this list names it." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const enabledModuleSelection = { kind: "custom-writer", ownership: "custom-writer", id: "enabledModuleSelection", path: ["enabled_modules"], applications: moduleSelection.applications, protocolExposure: "ui-safe", schema: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_MODULE_IDS)), Schema.annotate({ description: "Turn on Flywheel modules that are off by default, by canonical module id. Every such module, such as provider-google-antigravity, is off unless this list names it." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const allowPersistentProcesses = { kind: "root-scalar", ownership: "generated-writer", id: "allowPersistentProcesses", path: ["allow_persistent_processes"], applications: [{ mode: "next-request", path: [] }, { mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))), presentation: { kind: "custom-row" } } as const satisfies PersistedSettingDefinition;
const shellWriteGuard = { kind: "root-scalar", ownership: "generated-writer", id: "shellWriteGuard", path: ["shell_write_guard"], applications: [{ mode: "next-request", path: [] }, { mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(true))), presentation: { kind: "simple-boolean", valueFormat: "yes-no" }, reset: true } as const satisfies PersistedSettingDefinition;
const foregroundBashHoldSeconds = { kind: "root-scalar", ownership: "generated-writer", id: "foregroundBashHoldSeconds", path: ["foreground_bash_hold_seconds"], applications: [{ mode: "next-request", path: [] }], protocolExposure: "ui-safe", schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_FOREGROUND_BASH_HOLD_SECONDS })).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_FOREGROUND_BASH_HOLD_SECONDS)), Schema.annotate({ description: "Maximum seconds a foreground Bash command or script can hold the tool call before it continues in the background." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const showThinking = { kind: "root-scalar", ownership: "generated-writer", id: "showThinking", path: ["show_thinking"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))), presentation: { kind: "simple-boolean", valueFormat: "yes-no" }, reset: false } as const satisfies PersistedSettingDefinition;
const showBuild = { kind: "root-scalar", ownership: "generated-writer", id: "showBuild", path: ["show_build"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))), presentation: { kind: "simple-boolean", valueFormat: "yes-no" }, reset: false } as const satisfies PersistedSettingDefinition;
const idleCompaction = { kind: "root-scalar", ownership: "generated-writer", id: "idleCompaction", path: ["idle_compaction"], applications: [{ mode: "live", path: [] }, { mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(true))), presentation: { kind: "simple-boolean", valueFormat: "yes-no" }, reset: true } as const satisfies PersistedSettingDefinition;
const writeSyntaxTheme = { kind: "root-scalar", ownership: "generated-writer", id: "writeSyntaxTheme", path: ["write_syntax_theme"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: WriteSyntaxThemeIdSchema.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_WRITE_SYNTAX_THEME_ID))), presentation: { kind: "simple-enum", values: WRITE_SYNTAX_THEME_IDS, valueLabels: Object.fromEntries(WRITE_SYNTAX_THEME_OPTIONS.map(({ value, label }) => [value, label])), valueFormat: "title-case" }, reset: DEFAULT_WRITE_SYNTAX_THEME_ID } as const satisfies PersistedSettingDefinition;
const requireWorkflowConfirmation = { kind: "custom-writer", ownership: "custom-writer", id: "requireWorkflowConfirmation", path: ["require_workflow_confirmation"], applications: [{ mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false)), Schema.annotate({ description: "Require confirmation before a workflow starts." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const diffColors = { kind: "root-scalar", ownership: "generated-writer", id: "diffColors", path: ["diff_colors"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Union([Schema.Literal("theme"), Schema.Literal("standard")]).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed("theme" as const))), presentation: { kind: "simple-enum", values: ["theme", "standard"], valueFormat: "title-case" }, reset: "theme" } as const satisfies PersistedSettingDefinition;
const compatibleRendering = { kind: "root-scalar", ownership: "generated-writer", id: "compatibleRendering", path: ["compatible_rendering"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Union([Schema.Literal("auto"), Schema.Literal("on"), Schema.Literal("off")]).pipe(Schema.withDecodingDefaultType(Effect.succeed("auto" as const))), presentation: { kind: "simple-enum", values: COMPATIBLE_RENDERING_MODES, valueFormat: "title-case" }, reset: "auto" } as const satisfies PersistedSettingDefinition;
const sessionListPreview = { kind: "root-scalar", ownership: "generated-writer", id: "sessionListPreview", path: ["session_list_preview"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Literals(SESSION_LIST_PREVIEWS).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(SESSION_LIST_PREVIEWS[0]))), presentation: { kind: "simple-enum", values: SESSION_LIST_PREVIEWS.map(String), valueFormat: "title-case" }, reset: SESSION_LIST_PREVIEWS[0] } as const satisfies PersistedSettingDefinition;
const sessionListSide = { kind: "root-scalar", ownership: "generated-writer", id: "sessionListSide", path: ["session_list_side"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Union([Schema.Literal("right"), Schema.Literal("left")]).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed("right" as const))), presentation: { kind: "simple-enum", values: SESSION_LIST_SIDES, valueFormat: "title-case" }, reset: "right" } as const satisfies PersistedSettingDefinition;
const reduceMotion = { kind: "root-scalar", ownership: "generated-writer", id: "reduceMotion", path: ["reduce_motion"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))), presentation: { kind: "simple-boolean", valueFormat: "yes-no" }, reset: false } as const satisfies PersistedSettingDefinition;
const webSearchProvider = { kind: "nested-scalar", ownership: "generated-writer", id: "webSearchProvider", path: ["web_search", "provider"], applications: [{ mode: "next-request", path: [] }], protocolExposure: "ui-safe", schema: Schema.Union([Schema.Literal("chatgpt"), Schema.Literal("exa")]).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed("chatgpt" as const))), presentation: { kind: "simple-enum", values: ["chatgpt", "exa"], valueLabels: { chatgpt: "ChatGPT", exa: "Exa" }, valueFormat: "title-case" }, reset: "chatgpt" } as const satisfies PersistedSettingDefinition;
const fontTipDismissed = { kind: "runtime-owned", ownership: "runtime-owned", id: "fontTipDismissed", path: ["font_tip_dismissed"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false)), Schema.annotate({ description: "Flywheel writes whether the font tip was dismissed. Users must not set this key." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const tabsHintDismissed = { kind: "runtime-owned", ownership: "runtime-owned", id: "tabsHintDismissed", path: ["tabs_hint_dismissed"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false)), Schema.annotate({ description: "Flywheel writes whether the tabs hint was dismissed. Users must not set this key." })), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const acknowledgedReleaseVersion = { kind: "runtime-owned", ownership: "runtime-owned", id: "acknowledgedReleaseVersion", path: ["acknowledged_release_version"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.optionalKey(described(Schema.String.check(Schema.makeFilter((value) => parseReleaseVersion(value)?.precedence !== undefined || "expected a release version")), "Flywheel writes the release last dismissed in the welcome notice. Users must not set this key.")), presentation: { kind: "none" } } as const satisfies PersistedSettingDefinition;
const proactiveCompactionThreshold = { kind: "root-scalar", ownership: "generated-writer", id: "proactiveCompactionThreshold", path: ["proactive_compaction_threshold"], applications: [{ mode: "next-request", path: [] }], protocolExposure: "ui-safe", schema: Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_PROACTIVE_COMPACTION_THRESHOLD))]).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(DEFAULT_PROACTIVE_COMPACTION_THRESHOLD))), presentation: { kind: "validated-edit" }, reset: DEFAULT_PROACTIVE_COMPACTION_THRESHOLD } as const satisfies PersistedSettingDefinition;
const notificationsDesktop = { kind: "nested-scalar", ownership: "generated-writer", id: "notificationsDesktop", path: ["notifications", "desktop"], applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(true)), Schema.annotate({ description: "Notify on the desktop when a session asks a question or stops." })), presentation: { kind: "none" }, reset: true } as const satisfies PersistedSettingDefinition;
const autoInstall = { kind: "nested-scalar", ownership: "generated-writer", id: "autoInstall", path: ["updates", "auto_install"], applications: [{ mode: "live", path: [] }, { mode: "use-time-revalidate", path: [] }], protocolExposure: "ui-safe", schema: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(true))), presentation: { kind: "custom-row" }, seed: true } as const satisfies PersistedSettingDefinition;

// No default: absence means that no one chose, and a reset must not make or undo this choice.
const projectData = { kind: "root-scalar", ownership: "generated-writer", id: "projectData", path: [PROJECT_DATA_KEY], applications: [{ mode: "next-use", path: [] }], protocolExposure: "ui-safe", machineOnly: true, schema: Schema.optionalKey(Schema.Literals(PROJECT_DATA_PLACES)), presentation: { kind: "custom-row" } } as const satisfies PersistedSettingDefinition;

const persistedSettingDefinitions = [theme, moduleSelection, enabledModuleSelection, disabledPromptSections, allowPersistentProcesses, shellWriteGuard, foregroundBashHoldSeconds, showThinking, showBuild, idleCompaction, writeSyntaxTheme, requireWorkflowConfirmation, diffColors, compatibleRendering, sessionListPreview, sessionListSide, reduceMotion, webSearchProvider, fontTipDismissed, tabsHintDismissed, acknowledgedReleaseVersion, proactiveCompactionThreshold, autoInstall, notificationsDesktop, projectData] as const satisfies readonly PersistedSettingDefinition[];
export const PERSISTED_SETTING_DEFINITIONS: readonly PersistedSettingDefinition[] = persistedSettingDefinitions;
export type PersistedSettingId = (typeof persistedSettingDefinitions)[number]["id"];

export function isPersistedSettingId(id: string): id is PersistedSettingId {
  return persistedSettingDefinitions.some((definition) => definition.id === id);
}

/** Ids of the settings a Settings row presents. */
export type PresentedSettingId = Exclude<(typeof persistedSettingDefinitions)[number], { readonly presentation: { readonly kind: "none" } }>["id"];

export function isPresentedSettingId(id: string): id is PresentedSettingId {
  return persistedSettingDefinitions.some((definition) => definition.id === id && definition.presentation.kind !== "none");
}

/** The catalog row that names, describes, and places a presented setting. A
 *  presented setting the catalog has no row for does not compile here. */
export function presentedSettingRow(id: PresentedSettingId): SettingCatalogRow {
  return settingCatalogRowFor(id);
}

export function persistedSettingDefinition(id: string): PersistedSettingDefinition {
  const definition = persistedSettingDefinitions.find((candidate) => candidate.id === id);
  if (definition === undefined) throw new Error(`Unknown persisted setting: ${id}`);
  return definition;
}

/** The definitions a plain cycle row edits, keyed by id. */
export const SIMPLE_SETTING_DEFINITIONS = { showThinking, showBuild, idleCompaction, shellWriteGuard, writeSyntaxTheme, diffColors, compatibleRendering, sessionListPreview, sessionListSide, reduceMotion, webSearchProvider } as const satisfies { readonly [K in PresentedSettingId]?: PersistedSettingDefinition & { readonly id: K; readonly presentation: { readonly kind: "simple-boolean" | "simple-enum" } } };

type DefinitionOwnedRootField = (typeof persistedSettingDefinitions)[number]["path"][0] extends infer AuthoredRoot
  ? AuthoredRoot extends "disabled_modules" | "enabled_modules" ? "modules" : AuthoredRoot
  : never;
type DefinitionOwnedRootFields = { readonly [K in DefinitionOwnedRootField]: SettingSchema };

const autoInstallPath = ["updates", "auto_install"] as const satisfies typeof autoInstall.path;
const notificationsDesktopPath = ["notifications", "desktop"] as const satisfies typeof notificationsDesktop.path;
const projectDataPath = [PROJECT_DATA_KEY] as const satisfies typeof projectData.path;
const webSearchProviderPath = ["web_search", "provider"] as const satisfies typeof webSearchProvider.path;

export const DEFINITION_OWNED_SCHEMA_FIELDS = {
  theme: theme.schema,
  modules: moduleSelection.schema,
  disabled_prompt_sections: disabledPromptSections.schema,
  allow_persistent_processes: allowPersistentProcesses.schema,
  shell_write_guard: shellWriteGuard.schema,
  foreground_bash_hold_seconds: foregroundBashHoldSeconds.schema,
  show_thinking: showThinking.schema,
  show_build: showBuild.schema,
  idle_compaction: idleCompaction.schema,
  write_syntax_theme: writeSyntaxTheme.schema,
  require_workflow_confirmation: requireWorkflowConfirmation.schema,
  diff_colors: diffColors.schema,
  compatible_rendering: compatibleRendering.schema,
  session_list_preview: sessionListPreview.schema,
  session_list_side: sessionListSide.schema,
  reduce_motion: reduceMotion.schema,
  font_tip_dismissed: fontTipDismissed.schema,
  tabs_hint_dismissed: tabsHintDismissed.schema,
  acknowledged_release_version: acknowledgedReleaseVersion.schema,
  proactive_compaction_threshold: proactiveCompactionThreshold.schema,
  [projectDataPath[0]]: projectData.schema,
  [autoInstallPath[0]]: Schema.Struct({ [autoInstallPath[1]]: autoInstall.schema }).pipe(Schema.withDecodingDefaultType(Effect.succeed({ [autoInstallPath[1]]: true }))),
  [webSearchProviderPath[0]]: Schema.Struct({ [webSearchProviderPath[1]]: webSearchProvider.schema }).pipe(Schema.withDecodingDefaultType(Effect.succeed({ [webSearchProviderPath[1]]: "chatgpt" as const }))),
  [notificationsDesktopPath[0]]: Schema.Struct({ [notificationsDesktopPath[1]]: notificationsDesktop.schema }).pipe(Schema.withDecodingDefaultType(Effect.succeed({ [notificationsDesktopPath[1]]: true }))),
} as const satisfies DefinitionOwnedRootFields;

const retained = <K extends string, S extends SettingSchema>(key: K, schema: S, owner: string, applications: readonly [SettingApplication, ...SettingApplication[]], protocolExposure: ProtocolExposure) => ({ kind: "retained-section" as const, id: key, key, schema, owner, applications, protocolExposure, presentation: { kind: "none" as const } });
const PROFILE_BOOLEAN_SETTING_DEFINITIONS = {
  gitAiAttribution: { key: "git_ai_attribution", defaultValue: false },
  allowTrainingRoutes: { key: "allow_training_routes", defaultValue: false },
} as const;
/** The settings of one project (ARCH-RUNTIME-086), stored in the project's own
 *  settings file or, without one, in the account config under
 *  `projects.<canonical project root>`. A project that states no
 *  value has the default; no account-wide value sits under it. `row` is the
 *  setting whose row edits this one, and so shows its problems. */
const PROJECT_SETTING_DEFINITIONS = {
  monitorPrsUntil: { key: "monitor_prs_until", row: "monitorPrsUntil", defaultValue: "green" },
  autoDeleteSessionDays: { key: "auto_delete_session_days", row: "autoDeleteSessionDays", defaultValue: 0 },
  header: { key: "header", row: "header", defaultValue: DEFAULT_HEADER },
  headerTabs: { key: "header_tabs", row: "header", defaultValue: DEFAULT_HEADER_TABS },
} as const;
export type ProjectSettingId = keyof typeof PROJECT_SETTING_DEFINITIONS;
type ProjectSettingKey = (typeof PROJECT_SETTING_DEFINITIONS)[ProjectSettingId]["key"];

export function projectSettingDefinition<Id extends ProjectSettingId>(id: Id): (typeof PROJECT_SETTING_DEFINITIONS)[Id] {
  return PROJECT_SETTING_DEFINITIONS[id];
}

export type ProjectSettingRowId = (typeof PROJECT_SETTING_DEFINITIONS)[ProjectSettingId]["row"];

/** The setting whose row edits what a project's table holds under `key`, if any. */
export function projectSettingRowOfKey(key: string): ProjectSettingRowId | undefined {
  return Object.values(PROJECT_SETTING_DEFINITIONS).find((definition) => definition.key === key)?.row;
}

const ProjectSettingsSchema = Schema.Struct({
  monitor_prs_until: described(Schema.Literals(PR_WATCH_DEFAULTS).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROJECT_SETTING_DEFINITIONS.monitorPrsUntil.defaultValue))), "The default stopping condition for new pull request watches in this project."),
  auto_delete_session_days: described(NonNegativeInt.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROJECT_SETTING_DEFINITIONS.autoDeleteSessionDays.defaultValue))), "Permanently delete this project's sessions that no one has used for this many days. 0 turns it off."),
  // The ids are open strings: a closed list would reject the whole value for one id that a newer Flywheel wrote.
  header: described(Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROJECT_SETTING_DEFINITIONS.header.defaultValue)), Schema.annotate({ exampleValue: PROJECT_SETTING_DEFINITIONS.header.defaultValue })), "The readings that the header shows in this project, in order."),
  header_tabs: described(NonNegativeInt.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROJECT_SETTING_DEFINITIONS.headerTabs.defaultValue))), "How many whole tabs the terminal header always shows in this project. The header readings use the room that is left."),
} satisfies { readonly [K in ProjectSettingKey]: SettingSchema });
type ProjectSettings = typeof ProjectSettingsSchema.Type;
const PROJECT_SETTINGS_DEFAULTS: ProjectSettings = Schema.decodeUnknownSync(ProjectSettingsSchema)({});

/** The settings in force in the project at `projectRoot`, its canonical root.
 *  No other project's value applies there (ARCH-RUNTIME-086). */
export function projectSettings(config: { readonly projects: { readonly [projectRoot: string]: ProjectSettings } }, projectRoot: string): ProjectSettings {
  return config.projects[projectRoot] ?? PROJECT_SETTINGS_DEFAULTS;
}

export type ProfileBooleanSettingId = keyof typeof PROFILE_BOOLEAN_SETTING_DEFINITIONS;
export type ProfileBooleanSettingDefinition = (typeof PROFILE_BOOLEAN_SETTING_DEFINITIONS)[ProfileBooleanSettingId];

export function profileBooleanSettingDefinition(id: ProfileBooleanSettingId): ProfileBooleanSettingDefinition {
  return PROFILE_BOOLEAN_SETTING_DEFINITIONS[id];
}
/** One [custom_providers] or [local_providers] entry. Both tables share the shape; only a custom provider takes a key. */
function configProviderEntrySchema(noun: string) {
  const facts = (which: string) => ({
    context_limit: Schema.optionalKey(described(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), `Context window in tokens of ${which}.`)),
    output_limit: Schema.optionalKey(described(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), `Most output tokens of ${which}. When no source states a limit, a request carries no output cap.`)),
    efforts: Schema.optionalKey(described(Schema.Array(Schema.Literals(FIXED_EFFORTS)), `Reasoning efforts that ${which} takes. An empty list states that it takes none.`)),
  });
  return Schema.Struct({
    base_url: described(Schema.NonEmptyString, `Base URL of the ${noun}.`),
    api: Schema.optionalKey(described(Schema.Literals(CONFIG_PROVIDER_APIS), `API that the ${noun} speaks. Omit it for chat-completions.`)),
    models: Schema.optionalKey(described(Schema.Array(Schema.Union([Schema.NonEmptyString, Schema.Struct({ id: Schema.NonEmptyString, ...facts("this model") })])), `Models served by the ${noun}: each a model id, or a table with an id and what this model takes, which wins over models.dev. Omit it to use the models that the endpoint lists.`)),
    display_name: Schema.optionalKey(described(Schema.NonEmptyString, `Display name of the ${noun}.`)),
    catalog_id: Schema.optionalKey(described(Schema.NonEmptyString, "Catalog id used for model metadata.")),
    ...facts("each model that models.dev does not know"),
  });
}
// Keyed by section name so adding or removing a section never re-indexes the
// schema-fields map below; positional indexing broke silently three times.
const RETAINED_CONFIG_SECTIONS = {
  cache_retention: retained("cache_retention", described(Schema.Record(Schema.String, CacheRetentionPolicySchema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "openai_api" })), "Prompt-cache retention keyed by API provider id. Omitted entries preserve existing defaults; provider selects the provider-managed policy."), "provider cache policy", [{ mode: "next-request", path: [] }], "ui-safe"),
  profiles: retained("profiles", described(Schema.Record(Schema.String, Schema.Struct({ git_ai_attribution: described(Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROFILE_BOOLEAN_SETTING_DEFINITIONS.gitAiAttribution.defaultValue))), "Add AI attribution to Git commits created for this profile."), allow_training_routes: described(Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PROFILE_BOOLEAN_SETTING_DEFINITIONS.allowTrainingRoutes.defaultValue))), "Allow model routes that may use requests for training for this profile."), roles: described(Schema.Record(Schema.String, TierConfigSchema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "review role" })), "Role overrides keyed by user-defined role name."), providers: described(Schema.Record(Schema.String, described(Schema.Record(Schema.String, NonNegativeInt), "Numeric settings the provider module declares, keyed by setting.")).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "provider id" })), "Provider-scoped settings keyed by provider id; each provider module declares its keys and defaults.") })).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "work" })), "Auth profile overlays keyed by profile name."), "auth profile overlays", [{ mode: "next-request", path: [] }], "ui-safe"),
  keybindings: retained("keybindings", described(Schema.Record(Schema.String, Schema.String.pipe(Schema.annotate({ exampleValue: "ctrl+g" }))).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "help" })), "Key chords of TUI commands keyed by command id, such as help = \"ctrl+g\". keys.md lists the command ids."), "TUI keymap", [{ mode: "live", path: [] }], "ui-safe"),
  budget: retained("budget", BudgetConfigSchema, "workflow budget", [{ mode: "next-request", path: [] }], "ui-safe"),
  workflow: retained("workflow", Schema.Struct({ max_attempts: described(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(50))), "The most attempts that one workflow run can make, when its file declares no guardrails.max_attempts.") }).pipe(Schema.withDecodingDefaultType(Effect.succeed({ max_attempts: 50 }))), "workflow", [{ mode: "next-request", path: [] }], "ui-safe"),
  auth: retained("auth", Schema.Struct({ project_profiles: described(Schema.Record(Schema.String, AuthProfileNameSchema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "/workspace/project" })), "Auth profiles keyed by canonical project root.") }).pipe(Schema.withDecodingDefaultType(Effect.succeed({ project_profiles: {} }))), "auth project bindings", [{ mode: "replace-resource", path: [] }], "secret"),
  projects: retained("projects", described(Schema.Record(Schema.String, ProjectSettingsSchema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "/workspace/project" })), "Project settings keyed by canonical project root."), "project settings", [{ mode: "live", path: [] }], "ui-safe"),
  custom_providers: retained("custom_providers", described(Schema.Record(Schema.String, configProviderEntrySchema("custom provider")).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "acme" })), "Custom providers keyed by user-defined provider id."), "custom model providers", [{ mode: "replace-resource", path: [] }], "secret"),
  local_providers: retained("local_providers", described(Schema.Record(Schema.String, configProviderEntrySchema("local provider")).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({})), Schema.annotate({ exampleKey: "ollama" })), "Self-hosted OpenAI-compatible servers that take no API key, keyed by user-defined provider id."), "local model providers", [{ mode: "replace-resource", path: [] }], "secret"),
} as const;

const RETAINED_CONFIG_SECTION_DEFINITIONS = Object.values(RETAINED_CONFIG_SECTIONS);

export const RETAINED_CONFIG_SCHEMA_FIELDS = {
  cache_retention: RETAINED_CONFIG_SECTIONS.cache_retention.schema,
  profiles: RETAINED_CONFIG_SECTIONS.profiles.schema,
  keybindings: RETAINED_CONFIG_SECTIONS.keybindings.schema,
  budget: RETAINED_CONFIG_SECTIONS.budget.schema,
  workflow: RETAINED_CONFIG_SECTIONS.workflow.schema,
  auth: RETAINED_CONFIG_SECTIONS.auth.schema,
  projects: RETAINED_CONFIG_SECTIONS.projects.schema,
  custom_providers: RETAINED_CONFIG_SECTIONS.custom_providers.schema,
  local_providers: RETAINED_CONFIG_SECTIONS.local_providers.schema,
} as const;

/** The kernel's own definitions: every persisted setting and every retained section the kernel owns. */
const KERNEL_SETTING_DEFINITIONS = [...persistedSettingDefinitions, ...RETAINED_CONFIG_SECTION_DEFINITIONS] as const;
export type SettingDefinitionId = (typeof KERNEL_SETTING_DEFINITIONS)[number]["id"];
export type SettingDefinition = (typeof KERNEL_SETTING_DEFINITIONS)[number] | ReturnType<typeof retained<string, SettingSchema>>;

function composeSettingDefinitions(modules: readonly FirstPartyModule[]): readonly SettingDefinition[] {
  return [...KERNEL_SETTING_DEFINITIONS, ...installedConfigSections(modules).map((section) => retained(section.key, section.schema, section.owner, section.applications, section.protocolExposure))];
}

let installedSettingDefinitions: readonly SettingDefinition[] | undefined;

/** Every setting definition in force: the kernel's, then one retained section
 *  per config contribution of the installed catalog. Composed on first read
 *  rather than at load, because the catalog locks on its first read and a
 *  source run installs the development catalog after this module loads. A
 *  catalog other than the installed one is a test's. */
export function settingDefinitions(modules?: readonly FirstPartyModule[]): readonly SettingDefinition[] {
  if (modules) return composeSettingDefinitions(modules);
  installedSettingDefinitions ??= composeSettingDefinitions(installedModules());
  return installedSettingDefinitions;
}

export const MODAL_SETTINGS_DEFAULTS = {
  showThinking: showThinking.reset,
  showBuild: showBuild.reset,
  idleCompaction: idleCompaction.reset,
  shellWriteGuard: shellWriteGuard.reset,
  writeSyntaxTheme: writeSyntaxTheme.reset,
  diffColors: diffColors.reset,
  compatibleRendering: compatibleRendering.reset,
  sessionListPreview: sessionListPreview.reset,
  sessionListSide: sessionListSide.reset,
  reduceMotion: reduceMotion.reset,
  webSearchProvider: webSearchProvider.reset,
  proactiveCompactionThreshold: proactiveCompactionThreshold.reset,
} as const;
