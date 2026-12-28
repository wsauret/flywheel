import { type Accessor, createEffect, createMemo, createSignal, type JSX, untrack } from "solid-js"
import { formatAutoDeleteSessionDays, formatTokens, parseAutoDeleteSessionDays, projectNameOf, settingScopeMark } from "../../../../../protocol/client/format.js"
import type { AccountDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { ownedCommandRunner } from "../../../../../infra/owned-command.js"
import type { LauncherScope } from "../../../../../infra/process-supervisor.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { UpdateStatusView } from "../../../../../protocol/runtime/update-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthProfileDeletionPreview } from "../../../../../protocol/auth/auth-profile-selection-protocol-types.js"
import type { GitAiAttributionStatus } from "../../../../../protocol/git/git-ai-attribution-protocol-types.js"
import type { SettingsOperations, SettingsStore } from "../../../state/create-settings-store.js"
import { MIN_PROACTIVE_COMPACTION_THRESHOLD, presentedSettingRow, SIMPLE_SETTING_DEFINITIONS } from "../../../../../orchestration/config/schema/setting-definitions.js"
import type { PromptSectionSwitch } from "../../../../../protocol/settings/prompt-sections.js"
import { renderSettingEntries, settingSections, settingCatalogRow, type SettingCatalogEntry, type SettingRenderers, type SettingRowId, type SettingScope } from "../../../../../protocol/settings/setting-catalog.js"
import { PROJECTS_ELSEWHERE } from "../../../../../protocol/client/projects/project-data-copy.js"
import { settingQuickAccess } from "../../../../../protocol/modules.js"
import type { ModalContext } from "../../../../components/modal-stack.js"
import type { TerminalRowAction } from "../../../../commands/command-surfaces.js"
import { createSettingsModalController } from "./settings-modal-controller.js"
import { AUTH_PROFILE_PENDING, type AuthProfileSelection } from "../profile/auth-profile-selection.js"
import { createProfileEdit, renameProfileEdit } from "../profile/auth-profile-edits.js"
import { cycleRowActions, simpleSettingRow, type SettingsEditResult, type SettingsRow, type SettingsSelectionConfirmation, type SettingsView } from "../../../../modals/settings/settings-modal-types.js"
import { capabilityRows, type CapabilityRowDeps } from "./settings-capability-rows.js"
import type { ShellServices } from "../../../state/shell-state.js"
import type { OpenSettingsDestination } from "../../../../modals/settings/settings-destination.js"
import type { AttachedRuntimeClient, RuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { ModuleSettingsRow } from "../../../../../protocol/protocol-module.js"
import { annotateConfigDiagnostic, createWriteRefusals } from "./settings-diagnostic-projection.js"
import { groupDigits, parseDigits, sanitizeDigitInput, sanitizeDigitPaste } from "./settings-digit-input.js"
import { createGitAiAttributionRow } from "./settings-git-ai-attribution-row.js"
import { createProviderSettingRow } from "./settings-provider-setting-row.js"
import { createHeaderRow } from "./settings-header-row.js"
import { createProjectDataRow } from "./settings-project-data-row.js"
import { createInstructionSwitches } from "./settings-instructions-row.js"
import { createTrainingRoutesRow } from "./settings-training-routes-row.js"
import { prepareSettingsReset, resetSettingsDetail, RESET_POLICIES_PENDING, RESET_PROFILE_CHANGED } from "../../../../../protocol/settings/settings-reset.js"
import { autoInstallCopy, persistentProcessesCopy } from "../../../../../protocol/client/runtime/copy/runtime-policy-copy.js"

interface SettingsModalDeps {
  /** Account directories the font rows and the config writes resolve from. */
  directories: AccountDirectories
  /** Launch authority the font install's cache refresh runs in. */
  launcher: LauncherScope
  modal: ModalContext
  renderModal: () => JSX.Element
  showToast: ShellServices["showToast"]
  settings: SettingsStore
  /** The canonical root of the project that a project setting changes. */
  projectRoot: Accessor<string>
  /** The chat in front, or the chat that started the session in front. */
  foregroundChatId: Accessor<string | undefined>
  operations: SettingsOperations
  currentThemeName: Accessor<string>
  openThemeModal: () => void
  openSettingsDestination: OpenSettingsDestination
  openSessionsModal: () => void
  /** Opens the Projects view. Absent for a terminal on another machine. */
  openProjectsModal: (() => void) | undefined
  openStatusModal: () => void
  moduleRows: Accessor<readonly ModuleSettingsRow[]>
  activateModuleRow: (action: TerminalRowAction) => void
  /** The runtime's published update view. It is the only source of the
   *  auto-install value: the policy lives in the runtime, never in a client
   *  store, so this row shows what the runtime published and nothing else. */
  updateStatus: Accessor<UpdateStatusView | undefined>
  setUpdateAutoInstall: (expected: boolean, value: boolean) => Promise<RuntimePolicyResult>
  /** The runtime's complete effective-profile projection. Profile rows never
   *  retain a client-side selection. */
  auth: Accessor<RuntimeAuthView | undefined>
  appService: Pick<AttachedRuntimeClient, "dispatch" | "query" | "onLane"> & Partial<Pick<RuntimeClient, "subscribe">>
  gitAiAttributionStatus: Accessor<GitAiAttributionStatus | undefined>
  authProfileSelection: AuthProfileSelection
  /** The runtime's published capability projection and the three mutations a
   *  client may ask for. The rows render what the runtime published; this modal
   *  holds no selection of its own. */
  capabilities: CapabilityRowDeps["capabilities"] & {
    setPersistentProcesses: (expected: boolean, enabled: boolean) => Promise<RuntimePolicyResult>
  }
}

export interface SettingsModalHook {
  settingsItems: Accessor<readonly SettingsRow[]>
  settingsView: Accessor<SettingsView>
  settingsModalCursor: Accessor<number>
  openSettingsModal: () => void
  /** Opens the switches of the built-in instructions on `section`, over whatever modal is open. */
  openPromptSection: (section: PromptSectionSwitch) => void
  /** True while the settings modal entry is on the stack; the settings tree
   *  reads it to decide whether the root must be opened under a child. */
  settingsModalOpen: () => boolean
  closeSettingsModal: () => void
  finishSettingsEdit: () => void
  activateSettingsRow: (index: number) => void
  toggleSettingsOption: (rowIndex: number) => void
  selectSettingsOption: (rowIndex: number) => void
}

type RuntimePolicyResult = { ok: true } | { ok: false; error: { message: string } }

const UPDATE_POLICY_PENDING = "Automatic updates are unavailable until Flywheel checks the update status."


export function useSettingsModal(deps: SettingsModalDeps): SettingsModalHook {
  const { settings } = deps
  const [fontStatus, setFontStatus] = createSignal(deps.operations.getFontStatus(deps.directories))
  const [updatingRuntimePolicy, setUpdatingRuntimePolicy] = createSignal(false)
  const [profileMutationPending, setProfileMutationPending] = createSignal(false)

  function dispatchProfile(command: Parameters<SettingsModalDeps["appService"]["dispatch"]>[0], success: string): void {
    void deps.appService.dispatch(command).then((result) => {
      if (result === undefined) deps.showToast({ message: "Profile command returned no result", variant: "error" })
      else if ("ok" in result && result.ok === false) {
        const message = "error" in result && typeof result.error === "string" ? result.error : "Profile command failed"
        deps.showToast({ message, variant: "error" })
      }
      else if ("warning" in result && typeof result.warning === "string") deps.showToast({ message: result.warning, variant: "warning", duration: 8000 })
      else deps.showToast({ message: success, variant: "success" })
    }).catch((err) => deps.showToast({ message: errorMessage(err), variant: "error" }))
  }

  function deleteProfile(id: string, displayName: string): void {
    if (profileMutationPending()) return
    const [state, setState] = createSignal<
      | { phase: "loading"; preview?: never; error?: never; successorId?: never }
      | { phase: "preview-error"; error: string; preview?: never; successorId?: never }
      | { phase: "ready"; preview: RuntimeAuthProfileDeletionPreview; successorId?: string; error?: string }
    >({ phase: "loading" })
    const load = async () => {
      setState({ phase: "loading" })
      try {
        const preview = await deps.appService.query({ type: "authProfileDeletionPreview", id })
        setState({ phase: "ready", preview })
      } catch (error) {
        setState({ phase: "preview-error", error: errorMessage(error) })
      }
    }
    // A plain derivation, not a memo. The `d` hotkey runs with no Solid owner.
    // A memo made here has no owner to dispose it, so it runs again on every
    // later change of `profileMutationPending`. The controller view memo tracks
    // these reads, and the key handlers read them once.
    const details = (): SettingsSelectionConfirmation => {
      const current = state()
      const base = { kind: "confirmation", label: "Delete Profile", choice: "cancel" } as const
      if (current.phase === "loading") return { ...base, phase: "loading", message: "Loading deletion preview...", actionLabel: "Delete" }
      if (current.phase === "preview-error") return { ...base, phase: "preview-error", message: `Could not preview deletion of ${displayName}.`, actionLabel: "Retry", error: current.error }
      const preview = current.preview
      const destination = preview?.kind === "automatic" ? `Sessions will move to ${preview.successor.displayName}. ` : preview?.kind === "fresh-default" ? "A fresh Default will be created. Sessions will move to it. " : ""
      return { ...base, phase: "ready", pending: profileMutationPending(), message: `Delete ${displayName}? ${destination}Credentials and profile settings will be removed.`, actionLabel: "Delete", ...(preview.kind === "choose" ? { candidates: preview.candidates } : {}), ...(current.successorId ? { selectedId: current.successorId } : {}), ...(current.error ? { error: current.error } : {}) }
    }
    untrack(() => controller.confirmSelection(details, (successorId) => {
      const current = untrack(state)
      if (current.phase === "ready") setState({ ...current, successorId })
    }, async () => {
      if (untrack(profileMutationPending)) return false
      const current = untrack(state)
      if (current.phase === "loading") return false
      if (current.phase === "preview-error") { await load(); return false }
      const preview = current.preview
      const successorId = preview.kind === "fresh-default" ? null : preview.kind === "automatic" ? preview.successor.id : current.successorId
      if (successorId === undefined) return false
      setProfileMutationPending(true)
      try {
        const result = await deps.appService.dispatch({ type: "auth.profile.delete", scope: { kind: "defaults" }, id, successorId })
        if ("warning" in result && result.warning) deps.showToast({ message: result.warning, variant: "warning", duration: 8000 })
        else deps.showToast({ message: `Profile ${displayName} deleted`, variant: "success" })
        return true
      } catch (error) {
        setState({ ...current, error: errorMessage(error) })
        return false
      } finally {
        setProfileMutationPending(false)
      }
    }))
    void load()
  }

  /** A closed modal cannot hide a failed write. Only the entry that started the write can clear its pending state. */
  async function saveRuntimePolicy(input: {
    save: () => Promise<RuntimePolicyResult>
    label: string
    success: string
    /** How long the success message stays, for one that is longer than a sentence. */
    successMs?: number
  }): Promise<void> {
    if (updatingRuntimePolicy()) return
    const owner = controller.handle()
    setUpdatingRuntimePolicy(true)
    try {
      const result = await input.save()
      if (!result.ok) {
        deps.showToast({ message: `${input.label} update failed: ${result.error.message}`, variant: "error" })
        return
      }
      if (owner?.isOpen()) deps.showToast({ message: input.success, variant: "success", ...(input.successMs === undefined ? {} : { duration: input.successMs }) })
    } catch (error) {
      deps.showToast({ message: `${input.label} update failed: ${errorMessage(error)}`, variant: "error" })
    } finally {
      if (owner?.isOpen()) setUpdatingRuntimePolicy(false)
    }
  }

  function showMutationNotice(result: { readonly ok: true; readonly notice?: string }): void {
    if (result.notice !== undefined) deps.showToast({ message: result.notice, variant: "warning" })
  }

  const prepareReset = () => prepareSettingsReset(deps.capabilities.view(), deps.updateStatus()?.autoInstall)

  async function resetToDefaults(profileId: string): Promise<void> {
    if (updatingRuntimePolicy()) return
    const owner = controller.handle()
    setUpdatingRuntimePolicy(true)
    try {
      if (deps.auth()?.profile.id !== profileId) {
        deps.showToast({ message: RESET_PROFILE_CHANGED, variant: "error" })
        return
      }
      const applyPolicies = prepareReset()
      if (!applyPolicies) {
        deps.showToast({ message: RESET_POLICIES_PENDING, variant: "error" })
        return
      }
      const local = await settings.resetDefaults(profileId)
      if (!local.ok) {
        deps.showToast({ message: `Reset failed: ${local.error.message}`, variant: "error" })
        return
      }
      const failure = await applyPolicies({
        setModules: deps.capabilities.setModules,
        setPersistentProcesses: deps.capabilities.setPersistentProcesses,
        setUpdateAutoInstall: deps.setUpdateAutoInstall,
        describeFailure: errorMessage,
      })
      if (failure !== undefined) {
        deps.showToast({ message: local.notice ? `${failure} ${local.notice}` : failure, variant: "error" })
        return
      }
      showMutationNotice(local)
      if (!owner?.isOpen()) return
      if (!local.notice) deps.showToast({ message: "Settings reset to defaults", variant: "success" })
      controller.close()
    } catch (cause) {
      deps.showToast({ message: `Reset failed: ${errorMessage(cause)}`, variant: "error" })
    } finally {
      if (owner?.isOpen()) setUpdatingRuntimePolicy(false)
    }
  }

  /** A configuration error is feedback, never a block: the rows stay active so
   *  the user can repair the selection from here. It is reported once per
   *  distinct error, so clearing it leaves no stale message behind. */
  let reportedCapabilityError: string | undefined
  function reportCapabilityError(): void {
    const error = deps.capabilities.view()?.error
    if (error === reportedCapabilityError) return
    reportedCapabilityError = error
    if (error !== undefined) deps.showToast({ message: `Capability configuration: ${error}`, variant: "error", duration: 10000 })
  }

  function installFont(): void {
    const owner = controller.handle()
    void deps.operations.installBundledFont(deps.directories, { run: ownedCommandRunner(deps.launcher) })
      .then((result) => {
        if (!owner?.isOpen()) return
        setFontStatus(result.status)
        deps.showToast({ message: deps.operations.fontInstallSummary(result), variant: "success", duration: 6000 })
      })
      .catch((err) => {
        if (owner?.isOpen()) deps.showToast({ message: `Font install failed: ${errorMessage(err)}`, variant: "error" })
      })
  }

  /** Opens a surface over Settings, which stays open under it. */
  function openAbove(id: string): void {
    const parent = controller.handle()
    if (parent) deps.activateModuleRow({ kind: "surface", id, parent })
  }

  /** Why a row that reads the published configuration cannot act yet. */
  const configPendingReason = (): string => { const publication = settings.publication(); return publication.kind === "error" ? publication.message : "Configuration is still loading" }
  const refusals = createWriteRefusals(() => { const publication = settings.publication(); return publication.kind === "ready" ? publication.view.revision : undefined })
  function reportRefusal(rowId: string, label: string, message: string): void {
    refusals.record(rowId, message)
    deps.showToast({ message: `${label} update failed: ${message}`, variant: "error" })
  }

  function submitThresholdEdit(text: string): SettingsEditResult | Promise<SettingsEditResult> {
    const parsed = parseDigits(text)
    if (parsed === undefined || (parsed !== 0 && parsed < MIN_PROACTIVE_COMPACTION_THRESHOLD)) {
      return { ok: false, error: `Enter 0 to turn it off, or at least ${groupDigits(String(MIN_PROACTIVE_COMPACTION_THRESHOLD))} tokens.` }
    }
    if (parsed === settings.values.proactiveCompactionThreshold) return { ok: true }
    return settings.update("proactiveCompactionThreshold", parsed).then((result): SettingsEditResult => {
      if (!result.ok) {
        const row = settingCatalogRow("proactive-compaction-threshold")
        refusals.record(row.id, result.error.message)
        return { ok: false, error: `${row.label} update failed: ${result.error.message}` }
      }
      showMutationNotice(result)
      return { ok: true }
    })
  }

  const activeProfileName = () => {
    const profile = deps.auth()?.profile
    return profile?.source === "environment" ? `${profile.displayName} (environment)` : profile?.displayName
  }
  /** The mark of what a row applies to (PI-INTERACTION-199), from the catalog's one declaration of its scope.
   *  It names the project and the profile as every client does; how the profile was chosen belongs to the Active profile row. */
  const scopeMark = (scope: SettingScope) => () => settingScopeMark(scope, { profile: deps.auth()?.profile.displayName, project: projectNameOf(deps.projectRoot()) }, deps.authProfileSelection.scope().kind)
  const named = <Id extends SettingRowId>(id: Id) => { const row = settingCatalogRow(id); return { id: row.id, label: row.label, description: row.description, scopeMark: scopeMark(row.scope) } }

  const simpleRow = (id: keyof typeof SIMPLE_SETTING_DEFINITIONS): SettingsRow => {
    const row = presentedSettingRow(id)
    return simpleSettingRow(SIMPLE_SETTING_DEFINITIONS[id], row, {
      read: (definition) => settings.presentation.read(definition.id),
      write: (definition, value) => {
        void settings.presentation.update(definition.id, value).then((result) => {
          if (!result.ok) reportRefusal(row.id, row.label, result.error.message)
          else if (result.notice !== undefined) showMutationNotice(result)
        }).catch((error: unknown) => reportRefusal(row.id, row.label, errorMessage(error)))
        return { ok: true }
      },
      showFeedback: deps.showToast,
    })
  }

  const profileOptionId = (id: string): string => `profile:${id}`
  const profileIdFromOptionId = (id: string): string | undefined => id.startsWith("profile:") ? id.slice("profile:".length) : undefined
  const profileEditDeps = { auth: deps.auth, appService: deps.appService, onWarning: (message: string) => deps.showToast({ message, variant: "warning" }) }
  const profileChoices = () => (deps.auth()?.profile.availableProfiles ?? []).map((profile) => ({
    kind: "choice" as const, id: profileOptionId(profile.id), label: profile.displayName,
  }))
  const profilePending = () => deps.auth() ? undefined : AUTH_PROFILE_PENDING
  function renameProfile(optionId: string): void {
    const id = profileIdFromOptionId(optionId)
    const profile = deps.auth()?.profile.availableProfiles.find((available) => available.id === id)
    if (profile !== undefined) controller.editChoice(optionId, "Rename Profile", renameProfileEdit(profileEditDeps, profile.id, profile.displayName))
  }
  const projectProfileOptions = () => [
    { kind: "choice" as const, id: "sentinel:unbound", label: "No project binding" },
    ...profileChoices(),
  ]

  const activeProfileId = () => deps.auth()?.profile.id
  const gitAiAttributionEnabled = () => { const profileId = activeProfileId(); return profileId === undefined ? undefined : settings.profileBoolean(profileId, "gitAiAttribution") }
  const gitAiAttributionRow = createGitAiAttributionRow({
    row: named("git-ai-attribution"),
    profileId: activeProfileId,
    enabled: gitAiAttributionEnabled,
    status: deps.gitAiAttributionStatus,
    profilePendingReason: AUTH_PROFILE_PENDING,
    configUnavailableReason: () => { const publication = settings.publication(); return publication.kind === "error" ? publication.message : "Active profile configuration is still loading" },
    update: (profileId, enabled) => settings.updateProfileBoolean(profileId, "gitAiAttribution", enabled),
    save: saveRuntimePolicy,
  })
  const allowTrainingRoutesRow = createTrainingRoutesRow({ row: named("allow-training-routes"), profileId: activeProfileId, profileName: activeProfileName, profilePendingReason: AUTH_PROFILE_PENDING, settings, save: saveRuntimePolicy })

  const instructions = createInstructionSwitches({
    row: named("disabled-prompt-sections"), settings, pendingReason: configPendingReason, chatId: deps.foregroundChatId, client: deps.appService, modal: deps.modal,
    onNotice: (message) => deps.showToast({ message, variant: "warning" }),
    onRefused: (message) => reportRefusal("disabled-prompt-sections", settingCatalogRow("disabled-prompt-sections").label, message),
  })

  /** Every Settings entry the terminal shows, by catalog id (ARCH-PROTOCOL-066). */
  const renderers: SettingRenderers<SettingsRow, "terminal"> = {
    "auth-profile": () => [{
      kind: "picker", ...named("auth-profile"),
      value: () => activeProfileName() ?? "N/A",
      unavailableReason: profilePending,
      onActivate: () => { void deps.openSettingsDestination({ kind: "active-profile" }) },
    }],
    "auth-profiles": () => [{
      kind: "single-select", ...named("auth-profiles"),
      filterable: false,
      unavailableReason: profilePending,
      currentId: () => {
        const id = activeProfileId()
        return id === undefined ? undefined : profileOptionId(id)
      },
      value: () => "→",
      options: () => [
        ...profileChoices(),
        { kind: "action" as const, id: "action:create-profile", label: "Create Profile", edit: createProfileEdit(profileEditDeps) },
      ],
      onSelect: renameProfile,
      hotkeys: [{
        key: "r", hint: "r rename", run: renameProfile,
        available: (optionId) => profileIdFromOptionId(optionId) !== undefined,
      }, {
        key: "d", hint: "d delete",
        available: (optionId: string) => {
          const id = profileIdFromOptionId(optionId)
          return deps.auth()?.profile.source !== "environment" && id !== undefined
        },
        run: (optionId: string) => {
          const id = profileIdFromOptionId(optionId)
          const profile = deps.auth()?.profile.availableProfiles.find((available) => available.id === id)
          if (profile !== undefined) deleteProfile(profile.id, profile.displayName)
        },
      }],
    }],
    "project-profile": () => [{
      kind: "single-select", ...named("project-profile"),
      valueTone: () => deps.auth()?.profile.projectBinding === undefined ? "textMuted" : undefined,
      value: () => {
        const profile = deps.auth()?.profile
        const binding = profile?.projectBinding
        return binding === undefined ? "None" : profile?.availableProfiles.find((available) => available.id === binding)?.displayName ?? binding
      },
      options: projectProfileOptions,
      currentId: () => {
        const binding = deps.auth()?.profile.projectBinding
        return binding === undefined ? "sentinel:unbound" : profileOptionId(binding)
      },
      unavailableReason: profilePending,
      onSelect: (optionId: string) => {
        const id = profileIdFromOptionId(optionId)
        const displayName = deps.auth()?.profile.availableProfiles.find((available) => available.id === id)?.displayName
        return dispatchProfile(
          id === undefined ? { type: "auth.profile.unbind_current_project", scope: { kind: "defaults" } } : { type: "auth.profile.bind_current_project", scope: { kind: "defaults" }, id },
          id === undefined ? "Project profile binding removed" : `Project bound to ${displayName ?? id}`,
        )
      },
    }],
    "show-build": () => [simpleRow("showBuild")],
    "git-ai-attribution": () => [gitAiAttributionRow],
    models: () => [{ kind: "navigation", ...named("models"), onActivate: () => { void deps.openSettingsDestination({ kind: "models" }) } }],
    "available-models": () => [{ kind: "navigation", ...named("available-models"), onActivate: () => { void deps.openSettingsDestination({ kind: "available-models" }) } }],
    authentication: () => [{ kind: "navigation", ...named("authentication"), onActivate: () => { void deps.openSettingsDestination({ kind: "auth" }) } }],
    "allow-training-routes": () => [allowTrainingRoutesRow],
    status: () => [{ kind: "navigation", ...named("status"), onActivate: deps.openStatusModal }],
    theme: () => [{ kind: "picker", ...named("theme"), value: deps.currentThemeName, onActivate: deps.openThemeModal }],
    header: () => [createHeaderRow({ row: named("header"), settings, enabled: () => deps.capabilities.view()?.moduleIds, pendingReason: configPendingReason, onActivate: () => openAbove("header") })],
    "show-thinking": () => [simpleRow("showThinking")],
    "write-syntax-theme": () => [simpleRow("writeSyntaxTheme")],
    "diff-colors": () => [simpleRow("diffColors")],
    "compatible-rendering": () => [simpleRow("compatibleRendering")],
    "session-list-preview": () => [simpleRow("sessionListPreview")],
    "session-list-side": () => [simpleRow("sessionListSide")],
    "reduce-motion": () => [simpleRow("reduceMotion")],
    font: () => [{
      kind: "action", ...named("font"),
      value: () => fontStatus().installed ? "Installed" : "Not installed",
      unavailableReason: () => fontStatus().installed || fontStatus().installable ? undefined : "Bundled Monaspace Argon font files were not found",
      onActivate: installFont,
    }],
    "auto-install": () => [{
      kind: "cycle", ...named("auto-install"),
      valueTone: () => deps.updateStatus()?.autoInstall.persisted ? "primary" : "textMuted",
      value: () => deps.updateStatus()?.autoInstall.persisted ? "On" : "Off",
      override: () => {
        const policy = deps.updateStatus()?.autoInstall
        return policy && autoInstallCopy(policy).override
      },
      unavailableReason: () => deps.updateStatus() ? undefined : UPDATE_POLICY_PENDING,
      // oxlint-disable-next-line solid/reactivity -- boundary: callback becomes a keyboard event handler.
      ...cycleRowActions(() => {
        const policy = deps.updateStatus()?.autoInstall
        if (!policy) return
        // The durable value is what this row writes. Toggling the effective
        // one could never flip while an override held it, which is how a
        // successful write used to report success and change nothing.
        const enabled = !policy.persisted
        void saveRuntimePolicy({
          save: () => deps.setUpdateAutoInstall(policy.persisted, enabled),
          label: settingCatalogRow("auto-install").label,
          success: autoInstallCopy(policy).saved,
        })
      }),
    }],
    "proactive-compaction-threshold": () => [{
      kind: "edit", ...named("proactive-compaction-threshold"),
      valueTone: () => settings.values.proactiveCompactionThreshold === 0 ? "textMuted" : undefined,
      value: () => settings.values.proactiveCompactionThreshold === 0 ? "None" : formatTokens(settings.values.proactiveCompactionThreshold),
      edit: {
        hint: "Compact after this many input tokens. Enter 0 to turn it off.",
        current: () => groupDigits(String(settings.values.proactiveCompactionThreshold)),
        initialDraft: () => "",
        formatDraft: groupDigits,
        sanitizeInput: sanitizeDigitInput,
        sanitizePaste: sanitizeDigitPaste,
        submit: submitThresholdEdit,
      },
    }],
    "idle-compaction": () => [simpleRow("idleCompaction")],
    "disabled-prompt-sections": () => [instructions.row],
    "auto-delete-session-days": () => {
      const row = named("auto-delete-session-days")
      const days = () => settings.projectSetting("autoDeleteSessionDays")
      return [{
        kind: "edit", ...row,
        valueTone: () => days() === 0 ? "textMuted" : undefined,
        value: () => { const current = days(); return current === undefined ? "N/A" : formatAutoDeleteSessionDays(current) },
        unavailableReason: () => days() === undefined ? configPendingReason() : undefined,
        edit: {
          hint: "Deletion is permanent. Enter whole days, or Off.",
          current: () => String(days() ?? ""),
          initialDraft: () => String(days() ?? ""),
          submit: (text) => {
            const parsed = parseAutoDeleteSessionDays(text)
            if ("problem" in parsed) return { ok: false, error: parsed.problem }
            if (parsed.value === days()) return { ok: true }
            return settings.updateProjectSetting("autoDeleteSessionDays", parsed.value).then((result): SettingsEditResult => {
              if (!result.ok) {
                refusals.record(row.id, result.error.message)
                return { ok: false, error: `${row.label} update failed: ${result.error.message}` }
              }
              showMutationNotice(result)
              return { ok: true }
            })
          },
        },
      }]
    },
    "project-data": () => [createProjectDataRow({ row: named("project-data"), settings, pendingReason: configPendingReason, confirm: (...question) => controller.confirmAction(...question), save: saveRuntimePolicy })],
    "capability-preset": () => {
      const preset = capabilities()?.preset
      return preset ? [preset] : []
    },
    "workflow-mode": () => {
      const mode = capabilities()?.workflowMode
      return mode ? [mode] : []
    },
    "allow-persistent-processes": () => [{
      kind: "cycle", ...named("allow-persistent-processes"),
      valueTone: () => deps.capabilities.view()?.persistentProcesses.persisted ? "primary" : "textMuted",
      value: () => deps.capabilities.view()?.persistentProcesses.persisted ? "On" : "Off",
      override: () => {
        const policy = deps.capabilities.view()?.persistentProcesses
        return policy && persistentProcessesCopy(policy).override
      },
      // oxlint-disable-next-line solid/reactivity -- boundary: callback becomes a keyboard event handler.
      ...cycleRowActions(() => {
        const policy = deps.capabilities.view()?.persistentProcesses
        if (!policy) return
        const enabled = !policy.persisted
        void saveRuntimePolicy({
          save: () => deps.capabilities.setPersistentProcesses(policy.persisted, enabled),
          label: settingCatalogRow("allow-persistent-processes").label,
          success: persistentProcessesCopy(policy).saved,
        })
      }),
    }],
    "shell-write-guard": () => [simpleRow("shellWriteGuard")],
    "web-search-provider": () => [simpleRow("webSearchProvider")],
    sessions: () => [{ kind: "navigation", ...named("sessions"), onActivate: deps.openSessionsModal }],
    projects: () => [{ kind: "navigation", ...named("projects"), unavailableReason: () => deps.openProjectsModal ? undefined : PROJECTS_ELSEWHERE, onActivate: () => deps.openProjectsModal?.() }],
    "reset-defaults": () => {
      const profile = deps.auth()?.profile
      return [{
        kind: "confirmation", ...named("reset-defaults"),
        unavailableReason: () => profilePending() ?? (prepareReset() ? undefined : RESET_POLICIES_PENDING),
        message: resetSettingsDetail(profile?.displayName ?? ""),
        actionLabel: "Reset", onConfirm: () => { if (profile) void resetToDefaults(profile.id) },
      }]
    },
  }

  const capabilities = createMemo(() => capabilityRows({
    capabilities: deps.capabilities,
    auth: deps.auth,
    config: {
      numberList: settings.configNumberList,
      updateNumberList: settings.updateConfigNumberList,
      boolean: (setting) => settings.configBoolean(setting),
      updateBoolean: (setting, value) => settings.updateConfigBoolean(setting, value),
    },
    save: saveRuntimePolicy,
    confirm: (label, message, actionLabel, onConfirm) => controller.confirmAction(label, message, actionLabel, onConfirm),
  }))

  function renderEntry(entry: SettingCatalogEntry<"terminal", ModuleSettingsRow>): readonly SettingsRow[] {
    switch (entry.kind) {
      case "row": return renderSettingEntries([entry], renderers)
      case "switch": return capabilities()?.switchRow(entry.module) ?? []
      case "config": {
        const controls = capabilities()
        return controls ? [controls.configRow(entry.module, entry.setting)] : []
      }
      case "provider": {
        const { setting } = entry
        const profileId = activeProfileId()
        return [createProviderSettingRow({
          setting, profileId: () => profileId,
          value: () => profileId === undefined ? undefined : settings.profileProviderSetting(profileId, setting),
          profilePendingReason: AUTH_PROFILE_PENDING,
          update: settings.updateProfileProviderSetting,
          showNotice: (message) => deps.showToast({ message, variant: "warning" }),
        })]
      }
      case "link": {
        const { action, hint, value } = entry.link
        return [{
          kind: "picker", id: entry.id, label: entry.label, value: () => value,
          ...(hint === undefined ? {} : { description: hint }),
          onActivate: () => { if (action) deps.activateModuleRow(action) },
        }]
      }
    }
  }

  const items = createMemo(() => {
    const sections = settingSections("terminal", deps.capabilities.view()?.modules ?? [], deps.moduleRows())
    return sections.map(({ title, description, entries }): SettingsRow => {
      const rows = entries.flatMap((entry) => renderEntry(entry).map((row) => {
        const annotated = refusals.annotate(annotateConfigDiagnostic(row, settings.diagnostics(), settings.status()))
        return {
          ...annotated, scopeMark: annotated.scopeMark ?? scopeMark(entry.scope),
          ...("keywords" in entry ? { keywords: entry.keywords } : {}),
          ...("tokens" in entry ? { tokens: entry.tokens } : {}),
        }
      }))
      const warning = rows.some((row) => row.warning !== undefined)
      return {
        kind: "group", id: title, label: title, description, rows: () => rows,
        ...(warning ? { warning: "A setting in this group has a configuration problem." } : {}),
      }
    })
  })

  const index = createMemo(() => {
    const shortcuts = settingQuickAccess(deps.capabilities.view()?.moduleIds ?? []).flatMap((entry): readonly SettingsRow[] => {
      if (entry.kind === "row") return renderSettingEntries([entry], renderers)
      return [{
        kind: "navigation", id: entry.id, label: entry.label, description: entry.description, scopeMark: scopeMark(entry.scope),
        onActivate: () => openAbove(entry.id),
      }]
    })
    return [...shortcuts, ...items()]
  })

  const controller = createSettingsModalController({
    rows: index,
    modal: deps.modal,
    renderModal: deps.renderModal,
    blocked: () => updatingRuntimePolicy() || profileMutationPending(),
    onError: (message) => deps.showToast({ message, variant: "error" }),
  })

  // Live publication while the modal is open reports a newly stated error, and
  // its clearing leaves nothing behind.
  createEffect(() => {
    deps.capabilities.view()
    if (controller.handle()?.isOpen()) reportCapabilityError()
  })

  function openSettingsModal(): void {
    setFontStatus(deps.operations.getFontStatus(deps.directories))
    setUpdatingRuntimePolicy(false)
    reportCapabilityError()
    controller.open()
  }

  return {
    settingsItems: items,
    settingsView: controller.view,
    settingsModalCursor: controller.cursor,
    openSettingsModal,
    openPromptSection: instructions.open,
    settingsModalOpen: () => controller.handle()?.isOpen() ?? false,
    closeSettingsModal: controller.close,
    finishSettingsEdit: controller.finishEdit,
    activateSettingsRow: controller.activateRow,
    toggleSettingsOption: controller.toggleOption,
    selectSettingsOption: controller.selectOption,
  }
}
