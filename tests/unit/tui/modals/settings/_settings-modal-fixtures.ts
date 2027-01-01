import { currentHeld } from "../../../../helpers/current-held.js"
import { mock } from "bun:test"
import type { ModuleSettingsRow, ModuleRowAction } from "../../../../../src/protocol/protocol-module.js"
import type { PromptSectionPreview } from "../../../../../src/protocol/settings/prompt-sections.js"
import { createSignal } from "solid-js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import type { UpdateStatusView } from "../../../../../src/protocol/runtime/update-protocol-types.js"
import { createSettingsStore, type SettingsOperations } from "../../../../../src/tui/hooks/state/create-settings-store.js"
import { useSettingsModal, type SettingsModalDeps, type SettingsModalHook } from "../../../../../src/tui/hooks/overlays/modals/settings/use-settings-modal.js"
import { createAuthProfileSelection } from "../../../../../src/tui/hooks/overlays/modals/profile/auth-profile-selection.js"
import { useProfileModal } from "../../../../../src/tui/hooks/overlays/modals/profile/use-profile-modal.js"
import { createSettingsTree } from "../../../../../src/tui/hooks/overlays/modals/settings/settings-tree.js"
import type { RuntimeModulesView, WorkflowsMode } from "../../../../../src/protocol/runtime/module-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthProfileMutation, RuntimeAuthProfileMutationResult } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { normalizeModuleSelection, workflowsModeOf, decodeModuleState } from "../../../../../src/orchestration/config/module-descriptor.js"
import { effectiveModuleIds as effectiveSelection, moduleProtocolRows, type ModuleId } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import type { SettingsRow } from "../../../../../src/tui/modals/settings/settings-modal-types.js"
import type { SettingsDestination } from "../../../../../src/tui/modals/settings/settings-destination.js"
import type { RuntimeConfigMutation, RuntimeConfigMutationResult, RuntimeConfigValues, RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"

import { canonicalModuleIds, DEFAULT_MODULE_IDS, MODULE_IDS, MODULE_PRESETS, persistedDisabledModuleIds } from "../../../../../src/protocol/runtime/module-ids.js"
export const DIRECTORIES = testDirectories(process.cwd())
const launcher: import("../../../../../src/infra/process-supervisor.js").LauncherScope = {
  spawnOwned: () => { throw new Error("no process launch in this test") },
  adoptOwned: () => { throw new Error("no command adoption in this test") },
  open: () => launcher,
  close: async () => ({ settled: true, terminated: 0, remaining: 0 }),
}
export const okWrite = { ok: true } as const
export type WriteResult = { ok: true } | { ok: false; error: Error }
export type PolicyResult = { ok: true } | { ok: false; error: { message: string } }
export const updateShowThinking = mock((_value: boolean): WriteResult => okWrite)
export const updateDiffColors = mock((_value: "theme" | "standard") => okWrite)
export const updateCompatibleRendering = mock((_value: "auto" | "on" | "off") => okWrite)
export const updateProactiveCompactionThreshold = mock((_value: number) => okWrite)
export const updateWebSearchProvider = mock((_value: "chatgpt" | "exa") => okWrite)
export const refreshRuntime = mock(async () => {})
export const installBundledFont = mock(async () => ({ status: fontStatus, installedFiles: [], targetDir: "/scratch/fonts", warnings: [] }))
export const fontStatus = { installed: false, installedFiles: [], missingFiles: ["font.otf"], sourceDir: "/src", targetDir: "/scratch/fonts", installable: true }

export const settingsOperations = {
  getFontStatus: () => fontStatus,
  installBundledFont,
  fontInstallSummary: () => "Installed font",
} satisfies SettingsOperations

/** The Copilot cap as the module declares it, for the rows the fixtures exercise. */
export const COPILOT_CAP = { control: "number", key: "monthly_credit_cap", label: "Copilot monthly credit cap", description: "Monthly AI Credits cap for pooled Copilot seats. 0 means no cap.", min: 0, max: 1_000_000, off: 0, defaultValue: 3_900, topic: "Usage & costs", providerId: "github_copilot" } as const
export const COPILOT_CAP_ROW_ID = `provider-setting:${COPILOT_CAP.providerId}:${COPILOT_CAP.key}`
export const profileConfig = (monthlyCreditCap = 3_900, gitAiAttribution = false, allowTrainingRoutes = false) => ({ gitAiAttribution, allowTrainingRoutes, roles: {}, providers: { github_copilot: { monthly_credit_cap: monthlyCreditCap } } })



/** Settings row ids, which the modal keys as plain strings. */
export const CAPABILITY_ROW_IDS: readonly string[] = moduleProtocolRows(MODULE_IDS).flatMap((module) => module.setting === undefined ? [] : [module.setting.control === "workflow-mode" ? "workflow-mode" : module.id])
export const PRESET_ROW_ID = "capability-preset"
export const UNKNOWN_ID_ERROR = 'features contains unknown capability id(s): "mind_reading"'

export function clearMocks(): void {
  updateShowThinking.mockClear()
  updateDiffColors.mockClear()
  updateCompatibleRendering.mockClear()
  updateProactiveCompactionThreshold.mockClear()
  updateWebSearchProvider.mockClear()
  installBundledFont.mockClear()
  refreshRuntime.mockClear()
}

export function moduleDescriptorIdentity(moduleIds: readonly string[], requireWorkflowConfirmation: boolean): string {
  const disabled = persistedDisabledModuleIds(moduleIds)
  const source = `${disabled.length === 0 ? "" : `disabled_modules = ${JSON.stringify(disabled)}\n`}require_workflow_confirmation = ${requireWorkflowConfirmation}\n`
  return decodeModuleState(source).identity
}

/** Stands in for the runtime capability projection and the three mutations a
 *  client may ask for. It derives the published view and refuses an invalid
 *  dependency the way the runtime does, so the modal is exercised against real
 *  capability semantics instead of a hand-written view. A mutation publishes
 *  only what it committed, which is the modal's sole source of row values. */
export function moduleRuntime(options: {
  capabilities?: readonly ModuleId[]
  confirmationRequired?: boolean
  error?: string
  persistentProcesses?: { persisted: boolean; effective: boolean; forcedByCli: boolean }
  hydrated?: boolean
} = {}) {
  let selected = canonicalModuleIds(options.capabilities ?? DEFAULT_MODULE_IDS)
  let moduleIds: readonly ModuleId[] = options.capabilities === undefined ? DEFAULT_MODULE_IDS : selected
  let confirmationRequired = options.confirmationRequired ?? true
  let error = options.error
  let persistentProcesses = options.persistentProcesses ?? { persisted: false, effective: false, forcedByCli: false }
  const [view, setView] = createSignal<RuntimeModulesView | undefined>()

  function publish(): void {
    const effectiveModuleIds = error === undefined ? moduleIds : []
    // Production derives capabilities and the Workflows mode from the
    // effective selection, where a module whose dependency is off is off.
    const effective = effectiveSelection(selected)
    setView({
      capabilities: effective,
      moduleIds: effectiveModuleIds,
      descriptorIdentity: moduleDescriptorIdentity(moduleIds, confirmationRequired),
      modules: moduleProtocolRows(effectiveModuleIds),
      warnings: [],
      requireWorkflowConfirmation: confirmationRequired,
      workflowsMode: workflowsModeOf(effective, confirmationRequired),
      persistentProcesses,
      ...(error === undefined ? {} : { error }),
    })
  }
  if (options.hydrated !== false) publish()

  function commit(next: readonly ModuleId[], nextConfirmation = confirmationRequired, nextModuleIds: readonly ModuleId[] = next): PolicyResult {
    const canonical = canonicalModuleIds(next)
    const normalized = normalizeModuleSelection(canonical)
    if (!normalized.ok) return { ok: false, error: { message: normalized.error } }
    selected = canonical
    moduleIds = nextModuleIds
    confirmationRequired = nextConfirmation
    error = undefined
    publish()
    return { ok: true }
  }

  const setModule = mock(async (feature: ModuleId, _expected: boolean, enabled: boolean): Promise<PolicyResult> => {
    const nextModules = enabled ? [...moduleIds, feature] : moduleIds.filter((member) => member !== feature)
    const nextCapabilities = MODULE_IDS.filter((capability) => nextModules.includes(capability))
    return commit(nextCapabilities, confirmationRequired, nextModules)
  })
  const setModules = mock(async (preset: "minimal" | "full", _expected: { descriptorIdentity: string }): Promise<PolicyResult> => commit(
    MODULE_PRESETS[preset].moduleIds,
    MODULE_PRESETS[preset].workflowsMode === "on" ? false : confirmationRequired,
    MODULE_PRESETS[preset].moduleIds,
  ))
  const setWorkflowMode = mock(async (_expected: WorkflowsMode, mode: WorkflowsMode): Promise<PolicyResult> => {
    const next: readonly ModuleId[] = mode === "off" ? selected.filter((member) => member !== "workflows") : [...selected, "workflows"]
    const nextModuleIds: readonly ModuleId[] = mode === "off" ? moduleIds.filter((member) => member !== "workflows") : [...moduleIds, "workflows"]
    return commit(next, mode === "ask", nextModuleIds)
  })

  const setPersistentProcesses = mock(async (_expected: boolean, enabled: boolean): Promise<PolicyResult> => {
    persistentProcesses = {
      persisted: enabled,
      effective: persistentProcesses.forcedByCli || enabled,
      forcedByCli: persistentProcesses.forcedByCli,
    }
    publish()
    return { ok: true }
  })
  return {
    capabilities: { view, setModule, setModules, setWorkflowMode, setPersistentProcesses },
    hydrate: publish,
    /** An external replacement, as a config edit outside this process makes it. */
    replace: (next: readonly ModuleId[]) => {
      selected = canonicalModuleIds(next)
      moduleIds = selected
      publish()
    },
    publishError: (message: string) => {
      error = message
      publish()
    },
    clearError: () => {
      error = undefined
      publish()
    },
    confirmationRequired: () => confirmationRequired,
  }
}

export function configValues(overrides: Partial<RuntimeConfigValues> = {}): RuntimeConfigValues {
  return {
    theme: "flywheel", header: [], headerTabs: 1, disabledPromptSections: [], moduleSelection: [], allowPersistentProcesses: false, foregroundBashHoldSeconds: 2,
    showThinking: true, idleCompaction: true, shellWriteGuard: true, autoDeleteSessionDays: 0, monitorPrsUntil: "green", projectData: "project-folder", writeSyntaxTheme: "nord", requireWorkflowConfirmation: true,
    diffColors: "theme", compatibleRendering: "auto", sessionListPreview: 5, sessionListSide: "right", reduceMotion: false, webSearchProvider: "chatgpt",
    fontTipDismissed: false, tabsHintDismissed: false, proactiveCompactionThreshold: 500_000, showBuild: false,
    moduleSections: { remote: { keep_awake: true } }, autoInstall: true,
    profiles: { default: profileConfig() }, keybindings: {}, budget: { max_invocations: 10, max_tokens: 10, max_wall_clock_minutes: 10 },
    workflow: { max_attempts: 10 }, notificationsDesktop: true,
    ...overrides,
  }
}

export function createModal(options: {
  initialProactiveCompactionThreshold?: number
  initialCopilotMonthlyCreditCap?: number
  siblingCopilotMonthlyCreditCap?: number
  initialUpdateAutoInstall?: boolean
  /** Stands in for `FLYWHEEL_DISABLE_AUTOUPDATE`. The durable value moves and
   *  the effective one does not, which is the case a fixture that echoed back
   *  the requested value could not express at all. */
  updateOverrideHoldsOff?: boolean
  runtime?: ReturnType<typeof moduleRuntime>
  authView?: RuntimeAuthView
  /** The auth reading of the terminal, in place of the one that `publishAuth` publishes. */
  auth?: SettingsModalDeps["auth"]
  foregroundSessionId?: string
  configStatus?: RuntimeConfigView["status"]
  configWarnings?: RuntimeConfigView["warnings"]
  configDiagnostics?: RuntimeConfigView["diagnostics"]
  /** What each switch of the built-in instructions changes for the chat in front. */
  promptSections?: readonly PromptSectionPreview[]
  /** The Settings rows the modules contribute. */
  moduleRows?: readonly ModuleSettingsRow[]
  /** The terminal shows a project of another machine, so it has no Projects view. */
  remote?: true
} = {}) {
  const modals = createModalStack()
  const showToast = mock(() => {})
  const openThemeModal = mock(() => {})
  const openModelsModal = mock(() => {})
  const openSessionsModal = mock(() => {})
  const openProjectsModal = mock(() => {})
  const openStatusModal = mock(() => {})
  const openAuthModal = mock(() => {})
  const activateModuleRow = mock((_action: ModuleRowAction) => {})
  const openSettingsDestination = mock(async (destination: SettingsDestination) => {
    if (destination.kind === "models") openModelsModal()
    else if (destination.kind === "auth") openAuthModal()
    else if (destination.kind === "active-profile") profileModal.openProfileSwitcher()
  })
  // Stands in for the workspace update projection: the runtime publishes the
  // policy, so a successful command is only observable through this view. The
  // policy is derived the way the service derives it, never echoed.
  const overrideHoldsOff = options.updateOverrideHoldsOff ?? false
  const autoInstallView = (persisted: boolean) => ({ persisted, forcedOff: overrideHoldsOff, effective: persisted && !overrideHoldsOff })
  const [updateStatus, publishUpdateStatus] = createSignal<UpdateStatusView | undefined>(
    options.initialUpdateAutoInstall === undefined
      ? undefined
      : { revision: 1, autoInstall: autoInstallView(options.initialUpdateAutoInstall), status: { kind: "idle" } },
  )
  const setUpdateAutoInstall = mock(async (_expected: boolean, value: boolean): Promise<WriteResult> => {
    publishUpdateStatus({ revision: 2, autoInstall: autoInstallView(value), status: { kind: "idle" } })
    return okWrite
  })
  const runtime = options.runtime ?? moduleRuntime()
  const initialAuth: RuntimeAuthView = options.authView ?? {
    providers: [],
    warnings: [],
    authFilePath: "/profiles/default/auth.json",
    profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] },
    subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
  }
  const [published, publishAuth] = createSignal<RuntimeAuthView | undefined>(initialAuth)
  const auth = options.auth ?? (() => currentHeld(published()))
  const lanes = fakeLanes()
  const promptSections = mock(async (_query: { readonly sessionId: string }) => options.promptSections ?? [])
  const [foregroundSessionId, setForegroundSessionId] = createSignal(options.foregroundSessionId)
  const [gitAiAttributionStatus] = createSignal({ kind: "available" as const })
  const dispatch = mock(async (command: RuntimeAuthProfileMutation): Promise<RuntimeAuthProfileMutationResult> => {
    if (command.type === "auth.profile.create") return { id: command.displayName }
    if (command.type === "auth.profile.rename") return { id: command.id, displayName: command.displayName }
    if (command.type === "auth.profile.unbind_current_project") return { bound: false }
    return { id: command.id }
  })
  const authProfiles = runtimeDispatch({
    "auth.profile.select": dispatch, "auth.profile.create": dispatch, "auth.profile.rename": dispatch,
    "auth.profile.bind_current_project": dispatch, "auth.profile.unbind_current_project": dispatch, "auth.profile.delete": dispatch,
  })
  const query = mock(async (): Promise<import("../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js").RuntimeAuthProfileDeletionPreview> => ({ kind: "automatic", source: { id: "work", displayName: "Work" }, successor: { id: "default", displayName: "Default" } }))
  const [config, publishConfig] = createSignal<RuntimeConfigView>({
    revision: 1,
    values: configValues({
      proactiveCompactionThreshold: options.initialProactiveCompactionThreshold ?? 500_000,
      profiles: { default: profileConfig(options.initialCopilotMonthlyCreditCap ?? 3_900), work: profileConfig(options.siblingCopilotMonthlyCreditCap ?? 3_900) },
    }),
    status: options.configStatus ?? { kind: "valid" }, warnings: options.configWarnings ?? [], diagnostics: options.configDiagnostics ?? [],
  })
  const configDispatch = mock(async (command: RuntimeConfigMutation): Promise<RuntimeConfigMutationResult> => {
    if (command.type === "config.reset") {
      publishConfig({ ...config(), revision: config().revision + 1 })
      return { kind: "committed", revision: config().revision }
    }
    const values = config().values
    const { setting } = command
    let next: RuntimeConfigValues
    if (command.target?.kind === "profile") {
      const { profileId } = command.target
      const profile = values.profiles[profileId]
      const sections = profile?.moduleSections
      const update = setting.id === "module" && typeof setting.desired !== "boolean"
        ? { moduleSections: { ...sections, [setting.section]: { ...sections?.[setting.section], [setting.key]: setting.desired } } }
        : setting.id === "provider"
          ? { providers: { [setting.providerId]: { [setting.key]: setting.desired } } }
          : { [setting.id]: setting.desired }
      next = { ...values, profiles: { ...values.profiles, [profileId]: { ...profileConfig(), ...profile, ...update } } }
    } else {
      next = setting.id === "module"
        ? { ...values, moduleSections: { ...values.moduleSections, [setting.section]: { ...values.moduleSections[setting.section], [setting.key]: setting.desired } } }
        : { ...values, [setting.id]: setting.desired }
    }
    publishConfig({ revision: config().revision + 1, values: next, status: { kind: "valid" }, warnings: [], diagnostics: [] })
    return { kind: "committed", revision: config().revision } as const
  })
  const settled = (command: Extract<FrontendMutation, { type: "config.mutate" }>): boolean => {
    const values = config().values
    const setting = command.setting
    if (command.target?.kind === "profile") {
      const profile = values.profiles[command.target.profileId]
      if (setting.id === "module") return JSON.stringify(profile?.moduleSections?.[setting.section]?.[setting.key]) === JSON.stringify(setting.desired)
      if (setting.id === "gitAiAttribution" || setting.id === "allowTrainingRoutes") return profile?.[setting.id] === setting.desired
      return setting.id === "provider" && profile?.providers[setting.providerId]?.[setting.key] === setting.desired
    }
    if (setting.id === "module") return JSON.stringify(values.moduleSections[setting.section]?.[setting.key]) === JSON.stringify(setting.desired)
    return setting.id !== "gitAiAttribution" && setting.id !== "allowTrainingRoutes" && setting.id !== "provider" && values[setting.id] === setting.desired
  }
  const settings = createSettingsStore({ view: config, settlePublication: async (command, revision) => config().revision >= revision && (command.type === "config.reset" || settled(command)) }, { dispatch: runtimeDispatch({ "config.mutate": configDispatch, "config.reset": configDispatch }) })
  const tree = createSettingsTree(modals)
  const authProfileSelection = createAuthProfileSelection({ appService: { dispatch: authProfiles }, foregroundSessionId, showToast })
  const profileModal = useProfileModal({
    auth, refreshAuth: () => {}, authProfileSelection, modal: tree.childModal, renderModal: () => "profile", showToast,
    appService: {
      query: runtimeQuery({ authStatusSnapshot: () => ({ snapshotPosition: 0, auth: initialAuth }) }),
      subscribe: () => () => {},
      onLane: fakeLanes().onLane,
    },
  })
  const modal = useSettingsModal({
    directories: DIRECTORIES,
    launcher,
    modal: modals,
    renderModal: () => "mock-settings-modal",
    showToast,
    settings,
    projectRoot: () => "/work/tidewater",
    foregroundChatId: foregroundSessionId,
    operations: settingsOperations,
    currentThemeName: () => "flywheel",
    openThemeModal,
    openSettingsDestination,
    openSessionsModal,
    openProjectsModal: options.remote ? undefined : openProjectsModal,
    openStatusModal,
    moduleRows: () => options.moduleRows ?? [],
    activateModuleRow,
    updateStatus,
    auth,
    refreshAuth: () => {},
    appService: { dispatch: authProfiles, query: runtimeQuery({ authProfileDeletionPreview: query, promptSections }), onLane: lanes.onLane },
    authProfileSelection,
    setUpdateAutoInstall,
    capabilities: runtime.capabilities,
    gitAiAttributionStatus,
  })
  tree.bindRoot({ open: modal.openSettingsModal, isOpen: modal.settingsModalOpen })
  return { lanes, promptSections, setForegroundSessionId, modal, modals, profileModal, showToast, settings, runtime, activateModuleRow, openThemeModal, openAuthModal, openModelsModal, openSettingsDestination, openSessionsModal, openProjectsModal, openStatusModal, setUpdateAutoInstall, publishUpdateStatus, publishAuth, dispatch, query, configDispatch, publishConfig }
}

function flattenRows(modal: SettingsModalHook): readonly SettingsRow[] {
  return modal.settingsItems().flatMap((row) => row.kind === "group" ? [row, ...row.rows()] : [row])
}

export function rowIds(modal: SettingsModalHook): string[] {
  return flattenRows(modal).map((row) => row.id)
}

export function rowOf(modal: SettingsModalHook, id: string) {
  const row = flattenRows(modal).find((candidate) => candidate.id === id)
  if (row === undefined) throw new Error(`Missing settings row: ${id}`)
  return row
}

export function valueOf(modal: SettingsModalHook, id: string): string {
  const row = rowOf(modal, id)
  if (!("value" in row)) throw new Error(`Settings row carries no value: ${id}`)
  return row.value()
}

export function activate(modal: SettingsModalHook, id: string): void {
  const view = modal.settingsView()
  if (view.kind !== "list") throw new Error("Expected settings list")
  const index = view.rows.findIndex((row) => row.id === id)
  if (index >= 0) {
    modal.activateSettingsRow(index)
    return
  }
  if (view.label !== undefined) modal.openSettingsModal()
  const root = modal.settingsView()
  if (root.kind !== "list") throw new Error("Expected settings index")
  const parent = root.rows.findIndex((row) => row.kind === "group" && row.rows().some((child) => child.id === id))
  if (parent < 0) throw new Error(`Missing settings row: ${id}`)
  modal.activateSettingsRow(parent)
  const topic = modal.settingsView()
  if (topic.kind !== "list") throw new Error("Expected settings topic")
  const child = topic.rows.findIndex((row) => row.id === id)
  if (child < 0) throw new Error(`Missing grouped settings row: ${id}`)
  modal.activateSettingsRow(child)
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}
