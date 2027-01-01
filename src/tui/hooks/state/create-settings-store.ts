import type { Accessor } from "solid-js"
import { Schema } from "effect"
import { MODAL_SETTINGS_DEFAULTS, type ProfileBooleanSettingId, type ProjectSettingId } from "../../../orchestration/config/schema/setting-definitions.js"
import type { ModuleConfigBooleanSettingId, ModuleConfigNumberListControl, ModuleConfigSettingControl, ModuleProviderSetting } from "../../../protocol/runtime/module-protocol-types.js"
import type { CompatibleRenderingMode, DiffColorMode, SessionListSide, WebSearchProvider } from "../../../orchestration/config/schema/schema.js"
import { SESSION_LIST_PREVIEWS } from "../../../protocol/settings/setting-catalog.js"
import { WriteSyntaxThemeIdSchema, type WriteSyntaxThemeId } from "../../../protocol/settings/write-syntax-theme.js"
import type { getFontStatus, fontInstallSummary, installBundledFont } from "../../../infra/environment/font-installer.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { RuntimeConfigMutation, RuntimeConfigMutationResult, RuntimeConfigStatusView, RuntimeConfigValues, RuntimeConfigView } from "../../../protocol/settings/runtime-config-protocol-types.js"
import type { RuntimeConfigCache } from "./runtime/create-runtime-config-cache.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { changeHeaderChoice, type HeaderChange } from "../../../protocol/client/session/header/header-choice.js"
import { changePromptSections, type PromptSectionChange } from "../../../protocol/settings/prompt-sections.js"

type SectionBooleanControl = Extract<ModuleConfigSettingControl, { readonly section: string; readonly control: "config-boolean" }>
type BooleanControl = ModuleConfigBooleanSettingId | SectionBooleanControl

type LocalSettingOverrides = {
  diffColors: DiffColorMode
  writeSyntaxTheme: WriteSyntaxThemeId
  compatibleRendering: CompatibleRenderingMode
  sessionListPreview: RuntimeConfigValues["sessionListPreview"]
  sessionListSide: SessionListSide
  webSearchProvider: WebSearchProvider
}

type WidenSetting<T> = T extends boolean ? boolean : T extends number ? number : T
type SettingsValues = {
  [K in keyof typeof MODAL_SETTINGS_DEFAULTS]: K extends keyof LocalSettingOverrides
    ? LocalSettingOverrides[K]
    : WidenSetting<typeof MODAL_SETTINGS_DEFAULTS[K]>
}
type LocalSettingsKey = keyof SettingsValues

function isLocalSettingsKey(key: string): key is LocalSettingsKey {
  return key in MODAL_SETTINGS_DEFAULTS
}

/** The project settings that one write replaces whole. An edit of the header
 *  depends on the edit before it, so it goes through `changeHeader` or `updateHeaderTabs`. */
type WholeProjectSettingId = Exclude<ProjectSettingId, "header" | "headerTabs">
type ProjectSettingUpdate = { [Id in WholeProjectSettingId]: [id: Id, value: RuntimeConfigValues[Id]] }[WholeProjectSettingId]

type SettingsPublication =
  | { readonly kind: "pending" }
  | { readonly kind: "ready"; readonly view: RuntimeConfigView }
  | { readonly kind: "error"; readonly message: string }

type SettingsMutationResult =
  | { readonly ok: true; readonly notice?: string }
  | { readonly ok: false; readonly error: Error }

export interface SettingsStore {
  readonly publication: Accessor<SettingsPublication>
  readonly values: SettingsValues
  readonly diagnostics: Accessor<RuntimeConfigView["diagnostics"]>
  /** The configuration file's state, which says what an invalid value leaves in force. */
  readonly status: Accessor<RuntimeConfigStatusView>
  profileBoolean(profileId: string, key: ProfileBooleanSettingId): boolean | undefined
  /** The value in force for one provider-scoped numeric setting, or undefined before the view is published. */
  profileProviderSetting(profileId: string, setting: ModuleProviderSetting): number | undefined
  updateProfileBoolean(profileId: string, key: ProfileBooleanSettingId, value: boolean): Promise<SettingsMutationResult>
  /** The attached project's value of a project setting (ARCH-RUNTIME-086), or undefined before the view is published. */
  projectSetting<Id extends ProjectSettingId>(id: Id): RuntimeConfigValues[Id] | undefined
  /** Writes a setting of the attached project only; the runtime names the project. */
  updateProjectSetting(...args: ProjectSettingUpdate): Promise<SettingsMutationResult>
  updateProfileProviderSetting(profileId: string, setting: ModuleProviderSetting, value: number): Promise<SettingsMutationResult>
  update(key: LocalSettingsKey, value: SettingsValues[LocalSettingsKey]): Promise<SettingsMutationResult>
  /** Read the declared scope. A profile control waits for the profile and the configuration. */
  configNumberList(setting: ModuleConfigNumberListControl, profileId?: string): readonly number[] | undefined
  /** Submit against the value and profile that opened the editor. */
  updateConfigNumberList(setting: ModuleConfigNumberListControl, value: readonly number[], profileId?: string, expected?: readonly number[]): Promise<SettingsMutationResult>
  configBoolean(setting: BooleanControl): boolean | undefined
  updateConfigBoolean(setting: BooleanControl, value: boolean): Promise<SettingsMutationResult>
  /** The attached project's chosen header readings and its count of tabs that always show, or undefined before the view is published. */
  readonly header: Accessor<{ readonly choice: readonly string[]; readonly tabs: number } | undefined>
  /** Applies one edit to the readings in force when it runs. Edits run in order, so quick ones all land. */
  changeHeader(change: HeaderChange): Promise<SettingsMutationResult>
  /** Saves how many whole tabs always show. The count in force writes nothing. */
  updateHeaderTabs(count: number): Promise<SettingsMutationResult>
  /** The account's sections of the built-in instructions that are off, with ids that this build does not know, or undefined before the view is published. */
  readonly disabledPromptSections: Accessor<readonly string[] | undefined>
  /** Applies one edit to the sections that are off when it runs. Edits run in order, so quick ones all land. */
  changePromptSections(change: PromptSectionChange): Promise<SettingsMutationResult>
  /** The place that holds for the data of projects, or undefined before the view is published. */
  readonly projectData: Accessor<RuntimeConfigValues["projectData"] | undefined>
  chooseProjectData(place: RuntimeConfigValues["projectData"]): Promise<SettingsMutationResult>
  resetDefaults(profileId: string): Promise<SettingsMutationResult>
  presentation: {
    read(definitionId: string): boolean | string
    update(definitionId: string, value: boolean | string): Promise<SettingsMutationResult>
  }
}

export interface SettingsOperations {
  getFontStatus: typeof getFontStatus
  installBundledFont: typeof installBundledFont
  fontInstallSummary: typeof fontInstallSummary
}

/** Dispatch one config CAS and settle only after its committed value is present in the shared protocol cache. */
export async function mutateRuntimeConfig(
  config: RuntimeConfigCache,
  appService: Pick<RuntimeClient, "dispatch">,
  command: RuntimeConfigMutation,
): Promise<RuntimeConfigMutationResult> {
  const result = await appService.dispatch(command)
  if (result.kind !== "committed" && result.kind !== "committed-with-durability-warning" && result.kind !== "committed-with-degraded-application") return result
  if (await config.settlePublication(command, result.revision)) return result
  return { kind: "disposed", message: "Configuration updates are unavailable." }
}

function resultOf(result: RuntimeConfigMutationResult): SettingsMutationResult {
  switch (result.kind) {
    case "committed": return { ok: true }
    case "committed-with-durability-warning": return { ok: true, notice: result.warning }
    case "committed-with-degraded-application": return {
      ok: true,
      notice: result.durabilityWarning === undefined
        ? "Flywheel saved the change but could not apply it everywhere."
        : `Flywheel could not apply the change everywhere. ${result.durabilityWarning}`,
    }
    default: return { ok: false, error: new Error(result.message) }
  }
}


/** A reactive settings view over the runtime-owned configuration cache. Writes
 * use compare-and-swap mutations and become visible only through publication. */
export function createSettingsStore(config: RuntimeConfigCache, appService: Pick<RuntimeClient, "dispatch">): SettingsStore {
  const publication = (): SettingsPublication => {
    const view = config.view()
    if (!view) return { kind: "pending" }
    return view.status.kind === "disposed" ? { kind: "error", message: view.status.message } : { kind: "ready", view }
  }
  const readyValues = (): RuntimeConfigView["values"] | undefined => {
    const state = publication()
    return state.kind === "ready" ? state.view.values : undefined
  }
  const values: SettingsValues = {
    get showThinking() { return readyValues()?.showThinking ?? MODAL_SETTINGS_DEFAULTS.showThinking },
    get showBuild() { return readyValues()?.showBuild ?? MODAL_SETTINGS_DEFAULTS.showBuild },
    get idleCompaction() { return readyValues()?.idleCompaction ?? MODAL_SETTINGS_DEFAULTS.idleCompaction },
    get shellWriteGuard() { return readyValues()?.shellWriteGuard ?? MODAL_SETTINGS_DEFAULTS.shellWriteGuard },
    get writeSyntaxTheme() { return readyValues()?.writeSyntaxTheme ?? MODAL_SETTINGS_DEFAULTS.writeSyntaxTheme },
    get diffColors() { return readyValues()?.diffColors ?? MODAL_SETTINGS_DEFAULTS.diffColors },
    get compatibleRendering() { return readyValues()?.compatibleRendering ?? MODAL_SETTINGS_DEFAULTS.compatibleRendering },
    get sessionListPreview() { return readyValues()?.sessionListPreview ?? MODAL_SETTINGS_DEFAULTS.sessionListPreview },
    get sessionListSide() { return readyValues()?.sessionListSide ?? MODAL_SETTINGS_DEFAULTS.sessionListSide },
    get reduceMotion() { return readyValues()?.reduceMotion ?? MODAL_SETTINGS_DEFAULTS.reduceMotion },
    get webSearchProvider() { return readyValues()?.webSearchProvider ?? MODAL_SETTINGS_DEFAULTS.webSearchProvider },
    get proactiveCompactionThreshold() { return readyValues()?.proactiveCompactionThreshold ?? MODAL_SETTINGS_DEFAULTS.proactiveCompactionThreshold },
  }
  const update = async (key: LocalSettingsKey, value: SettingsValues[LocalSettingsKey]): Promise<SettingsMutationResult> => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    switch (key) {
      case "showThinking": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "showThinking", expected: { kind: "value", value: state.view.values.showThinking }, desired: Boolean(value) } }))
      case "showBuild": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "showBuild", expected: { kind: "value", value: state.view.values.showBuild }, desired: Boolean(value) } }))
      case "idleCompaction": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "idleCompaction", expected: { kind: "value", value: state.view.values.idleCompaction }, desired: Boolean(value) } }))
      case "shellWriteGuard": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "shellWriteGuard", expected: { kind: "value", value: state.view.values.shellWriteGuard }, desired: Boolean(value) } }))
      case "writeSyntaxTheme":
        if (!Schema.is(WriteSyntaxThemeIdSchema)(value)) return { ok: false, error: new Error(`Invalid setting value: ${key}`) }
        return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "writeSyntaxTheme", expected: { kind: "value", value: state.view.values.writeSyntaxTheme }, desired: value } }))
      case "diffColors": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "diffColors", expected: { kind: "value", value: state.view.values.diffColors }, desired: value === "standard" ? "standard" : "theme" } }))
      case "compatibleRendering": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "compatibleRendering", expected: { kind: "value", value: state.view.values.compatibleRendering }, desired: value === "on" || value === "off" ? value : "auto" } }))
      case "sessionListPreview": {
        const desired = SESSION_LIST_PREVIEWS.find((size) => size === value)
        if (desired === undefined) return { ok: false, error: new Error(`Invalid setting value: ${key}`) }
        return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: key, expected: { kind: "value", value: state.view.values[key] }, desired } }))
      }
      case "sessionListSide": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "sessionListSide", expected: { kind: "value", value: state.view.values.sessionListSide }, desired: value === "left" ? "left" : "right" } }))
      case "reduceMotion": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "reduceMotion", expected: { kind: "value", value: state.view.values.reduceMotion }, desired: Boolean(value) } }))
      case "webSearchProvider": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "webSearchProvider", expected: { kind: "value", value: state.view.values.webSearchProvider }, desired: value === "exa" ? "exa" : "chatgpt" } }))
      case "proactiveCompactionThreshold": return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "proactiveCompactionThreshold", expected: { kind: "value", value: state.view.values.proactiveCompactionThreshold }, desired: typeof value === "number" ? value : 0 } }))
    }
  }
  const configNumberList = (setting: ModuleConfigNumberListControl, profileId?: string): readonly number[] | undefined => {
    const published = readyValues()
    if (published === undefined) return undefined
    if (setting.scope === "profile") {
      if (profileId === undefined) return undefined
      return published.profiles[profileId]?.moduleSections?.[setting.section]?.[setting.key] ?? setting.defaultValue
    }
    const value = published.moduleSections[setting.section]?.[setting.key]
    return typeof value === "boolean" ? setting.defaultValue : value ?? setting.defaultValue
  }
  const updateConfigNumberList: SettingsStore["updateConfigNumberList"] = async (setting, value, profileId, expected) => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    const initial = expected ?? configNumberList(setting, profileId) ?? setting.defaultValue
    const mutation = { id: "module", section: setting.section, key: setting.key, expected: { kind: "value", value: initial }, desired: value } as const
    if (setting.scope === "profile") {
      if (profileId === undefined) return { ok: false, error: new Error("Active profile is unavailable") }
      return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", target: { kind: "profile", profileId }, setting: mutation }))
    }
    return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: mutation }))
  }
  const configBoolean = (setting: BooleanControl): boolean | undefined => {
    const published = readyValues()
    if (!published) return undefined
    if (typeof setting === "string") return published[setting]
    const value = published.moduleSections[setting.section]?.[setting.key]
    return typeof value === "boolean" ? value : setting.defaultValue
  }
  const updateConfigBoolean = async (setting: BooleanControl, value: boolean): Promise<SettingsMutationResult> => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    if (typeof setting !== "string") {
      const expected = configBoolean(setting) ?? setting.defaultValue
      return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "module", section: setting.section, key: setting.key, expected: { kind: "value", value: expected }, desired: value } }))
    }
    return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: setting, expected: { kind: "value", value: state.view.values[setting] }, desired: value } }))
  }
  const profileBoolean = (profileId: string, key: ProfileBooleanSettingId): boolean | undefined => {
    const state = publication()
    return state.kind === "ready" ? state.view.values.profiles[profileId]?.[key] ?? false : undefined
  }
  const profileProviderSetting = (profileId: string, setting: ModuleProviderSetting): number | undefined => {
    const state = publication()
    return state.kind === "ready" ? state.view.values.profiles[profileId]?.providers[setting.providerId]?.[setting.key] ?? setting.defaultValue : undefined
  }
  const updateProfileBoolean = async (profileId: string, key: ProfileBooleanSettingId, value: boolean): Promise<SettingsMutationResult> => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    const expected = state.view.values.profiles[profileId]?.[key] ?? false
    const command = {
      type: "config.mutate",
      target: { kind: "profile", profileId },
      setting: { id: key, expected: { kind: "value", value: expected }, desired: value },
    } as const
    const result = await appService.dispatch(command)
    if (result.kind !== "committed" && result.kind !== "committed-with-durability-warning" && result.kind !== "committed-with-degraded-application") return resultOf(result)
    await config.settlePublication(command, result.revision)
    const published = config.view()
    return published !== undefined && published.revision >= result.revision && published.values.profiles[profileId]?.[key] === value
      ? resultOf(result)
      : { ok: false, error: new Error("Configuration updates are unavailable.") }
  }
  const updateProfileProviderSetting = async (profileId: string, setting: ModuleProviderSetting, value: number): Promise<SettingsMutationResult> => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    const expected = state.view.values.profiles[profileId]?.providers[setting.providerId]?.[setting.key] ?? setting.defaultValue
    const command = { type: "config.mutate", target: { kind: "profile", profileId }, setting: { id: "provider", providerId: setting.providerId, key: setting.key, expected: { kind: "value", value: expected }, desired: value } } as const
    const result = await appService.dispatch(command)
    if (result.kind !== "committed" && result.kind !== "committed-with-durability-warning" && result.kind !== "committed-with-degraded-application") return resultOf(result)
    await config.settlePublication(command, result.revision)
    const published = config.view()
    return published !== undefined && published.revision >= result.revision && published.values.profiles[profileId]?.providers[setting.providerId]?.[setting.key] === value
      ? resultOf(result)
      : { ok: false, error: new Error("Configuration updates are unavailable.") }
  }
  const orderedWrites = createOrderedLane()
  /** One write against the values in force once the earlier ones settled. `mutation` answers undefined for no change. */
  const writeInOrder = (mutation: (values: RuntimeConfigValues) => RuntimeConfigMutation | undefined): Promise<SettingsMutationResult> => orderedWrites.run(async () => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    const next = mutation(state.view.values)
    return next === undefined ? { ok: true } : resultOf(await mutateRuntimeConfig(config, appService, next))
  })
  const changeHeader = (change: HeaderChange) => writeInOrder(({ header }) => {
    const desired = changeHeaderChoice(header, change)
    return desired === header ? undefined : { type: "config.mutate", target: { kind: "project" }, setting: { id: "header", expected: { kind: "value", value: header }, desired } }
  })
  const updateHeaderTabs = (count: number) => writeInOrder(({ headerTabs }) =>
    count === headerTabs ? undefined : { type: "config.mutate", target: { kind: "project" }, setting: { id: "headerTabs", expected: { kind: "value", value: headerTabs }, desired: count } })
  const changeSections = (change: PromptSectionChange) => writeInOrder(({ disabledPromptSections }) => {
    const desired = changePromptSections(disabledPromptSections, change)
    return desired === disabledPromptSections ? undefined : { type: "config.mutate", setting: { id: "disabledPromptSections", expected: { kind: "value", value: disabledPromptSections }, desired } }
  })
  const projectSetting = <Id extends ProjectSettingId>(id: Id): RuntimeConfigValues[Id] | undefined => readyValues()?.[id]
  const updateProjectSetting = async (...[id, value]: ProjectSettingUpdate): Promise<SettingsMutationResult> => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    const setting = id === "monitorPrsUntil"
      ? { id, expected: { kind: "value", value: state.view.values.monitorPrsUntil }, desired: value } as const
      : { id, expected: { kind: "value", value: state.view.values.autoDeleteSessionDays }, desired: value } as const
    return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", target: { kind: "project" }, setting }))
  }
  const chooseProjectData: SettingsStore["chooseProjectData"] = async (place) => {
    const state = publication()
    if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
    return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: state.view.values.projectData }, desired: place } }))
  }
  return {
    publication,
    values,
    diagnostics: () => {
      const state = publication()
      return state.kind === "ready" ? state.view.diagnostics : []
    },
    status: (): RuntimeConfigStatusView => {
      const state = publication()
      return state.kind === "ready" ? state.view.status : { kind: "valid" }
    },
    profileBoolean,
    updateProfileBoolean,
    projectSetting,
    updateProjectSetting,
    profileProviderSetting,
    updateProfileProviderSetting,
    update,
    configNumberList,
    updateConfigNumberList,
    configBoolean,
    updateConfigBoolean,
    header: () => {
      const published = readyValues()
      return published && { choice: published.header, tabs: published.headerTabs }
    },
    changeHeader,
    updateHeaderTabs,
    disabledPromptSections: () => readyValues()?.disabledPromptSections,
    changePromptSections: changeSections,
    projectData: () => readyValues()?.projectData,
    chooseProjectData,
    presentation: {
      read(definitionId) {
        if (!isLocalSettingsKey(definitionId)) throw new Error(`Unknown simple presentation setting: ${definitionId}`)
        if (definitionId === "sessionListPreview") return String(values[definitionId])
        const value = values[definitionId]
        if (typeof value === "boolean" || typeof value === "string") return value
        throw new Error(`Invalid simple presentation value: ${definitionId}`)
      },
      async update(definitionId, value) {
        if (!isLocalSettingsKey(definitionId)) throw new Error(`Invalid presentation setting write: ${definitionId}`)
        switch (definitionId) {
          case "showThinking":
          case "showBuild":
          case "idleCompaction":
          case "shellWriteGuard":
          case "reduceMotion":
            if (typeof value !== "boolean") throw new TypeError(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          case "writeSyntaxTheme":
            if (!Schema.is(WriteSyntaxThemeIdSchema)(value)) throw new Error(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          case "diffColors":
            if (value !== "theme" && value !== "standard") throw new Error(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          case "compatibleRendering":
            if (value !== "auto" && value !== "on" && value !== "off") throw new Error(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          case "sessionListPreview": return update(definitionId, Number(value))
          case "sessionListSide":
            if (value !== "right" && value !== "left") throw new Error(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          case "webSearchProvider":
            if (value !== "chatgpt" && value !== "exa") throw new Error(`Invalid presentation setting value: ${definitionId}`)
            return update(definitionId, value)
          default: throw new Error(`Invalid presentation setting write: ${definitionId}`)
        }
      },
    },
    async resetDefaults(profileId) {
      const state = publication()
      if (state.kind !== "ready") return { ok: false, error: new Error(state.kind === "pending" ? "Configuration is still loading" : state.message) }
      return resultOf(await mutateRuntimeConfig(config, appService, { type: "config.reset", profileId }))
    },
  }
}
