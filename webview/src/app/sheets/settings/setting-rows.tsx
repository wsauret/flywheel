import { currentOf, shownOf, standsIn } from "../../../../../src/protocol/runtime/reading.js"
import { Key } from "@solid-primitives/keyed"
import { createMemo, createSignal, Show, untrack, type Accessor, type JSX } from "solid-js"

import { accountStateReading } from "../../../../../src/protocol/client/auth/auth-status-state.js"
import { formatModuleNumberList, parseModuleNumberList } from "../../../../../src/protocol/client/modules/module-number-list.js"
import { formatAutoDeleteSessionDays, parseAutoDeleteSessionDays, settingScopeMark } from "../../../../../src/protocol/client/format.js"
import { PROJECT_DATA_COPY } from "../../../../../src/protocol/client/projects/project-data-copy.js"
import { gitAiAttributionReading } from "../../../../../src/protocol/client/copy/git-ai-attribution-copy.js"
import { moduleUnavailableReason, workflowModeUnavailableReason } from "../../../../../src/protocol/client/capabilities.js"
import { autoInstallCopy, persistentProcessesCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-policy-copy.js"
import { PROMPT_SECTION_RESULTS, promptSectionsSummary, promptSectionState } from "../../../../../src/protocol/settings/prompt-section-copy.js"
import { describeUpdateStatus } from "../../../../../src/protocol/client/runtime/copy/update-status-copy.js"
import type { ModuleProtocolRow, RuntimeModulesView } from "../../../../../src/protocol/runtime/module-protocol-types.js"
import type { ModuleSettingsRow } from "../../../../../src/protocol/protocol-module.js"
import { RESET_POLICIES_PENDING, prepareSettingsReset, resetSettingsDetail } from "../../../../../src/protocol/settings/settings-reset.js"
import { COMPATIBLE_RENDERING_MODES, inHeadingOrder, PR_WATCH_DEFAULTS, PR_WATCH_LABELS, renderSettingEntries, searchSettings, SESSION_LIST_PREVIEWS, SESSION_LIST_SIDES, settingCatalogRow, settingSections, settingShortcuts, SETTINGS_INDEX, type InPlaceSettingRowId, type SettingCatalogEntry, type SettingRenderers, type SettingRowId, type SettingScope, type SettingTopic } from "../../../../../src/protocol/settings/setting-catalog.js"
import { WRITE_SYNTAX_THEME_OPTIONS } from "../../../../../src/protocol/settings/write-syntax-theme.js"
import { namedTheme } from "../../../../../src/protocol/settings/themes.js"
import { moduleRows, PROTOCOL_MODULE_DOMAINS, settingQuickAccess } from "../../../../../src/protocol/modules.js"
import { pageDomainReader } from "../../../client/domains/module-domain-views.js"
import { moduleMenuRows } from "../modules/module-menu-rows.js"
import type { WebMenuRows } from "../../../web-module.js"
import { sessionLocationOf } from "../../../client/session/view-state.js"
import type { PanelModuleSetting, PanelProviderSetting, PanelSettings } from "../../../client/session-settings.js"
import { desktopPermissionDetail, desktopSwitchOn, isDesktopNotificationsSetting } from "../../../client/notifications/desktop-notifier.js"
import { openFont, openTheme } from "./appearance.js"
import { headerChoiceSummary } from "../../../../../src/protocol/client/session/header/header-composition.js"
import { parseSettingNumber, moduleConfigId, moduleSettingId, parseProviderSetting, providerSettingId, settingKeys, settingRowKey, settingTarget, validCompactionThreshold, type InlineSettingAction, type SettingId, type SettingOutcome } from "../../../client/settings-actions.js"
import type { ClientContextValue } from "../../client-context.js"
import { applyCapabilityPreset, presetKeys, presetOptions, WORKFLOWS_MODE_OPTIONS } from "./capability-preset.js"
import { openBuiltInInstructions } from "./instructions/built-in-instructions.js"
import { SettingRow, SheetField, SheetSegment, SheetSwitch } from "../controls.js"
import { ModuleRowView, ResultTopic, SheetRow } from "../sheet.js"

/** The browser's rendering of the setting catalog (ARCH-PROTOCOL-066).
 *
 *  Every row takes its name and description from the catalog and edits its
 *  setting where it is read: a switch for a boolean, a segment for a short
 *  enum, a field for a number or a list. Every write states the value in force
 *  when it runs as its expectation, so two clients cannot silently overwrite
 *  each other, and a refusal is reported under the row. A setting the runtime
 *  rejected or normalized says so under its row too. */

type SettingWrite = InlineSettingAction | { readonly kind: "set-capability-preset"; readonly preset: "minimal" | "full" }

/** What every row of one surface shares: its writes and the refusal each write
 *  left under its row, until the next successful write. */
export interface SettingRowState {
  readonly apply: (action: SettingWrite) => Promise<void | boolean>
  /** The row's refusal, else the problem the runtime reported under the
   *  configuration's own name for the setting, `configId`. */
  readonly problem: (row: SettingId, configId?: string) => string | undefined
  /** Whether any write of the setting `row` is in flight. */
  readonly busy: (row: SettingId) => boolean
  /** Whether the shown chat's settings are not there, so no row writes: they are read, their read failed, or the last
   *  chat's stand in. */
  readonly waiting: () => boolean
  /** Whether a write of exactly this value is in flight, for one segment option. */
  readonly writing: (action: InlineSettingAction) => boolean
}

export function createSettingRowState(client: ClientContextValue): SettingRowState {
  const settings = () => shownOf(client.state().panelSettings)
  const [refusals, setRefusals] = createSignal<ReadonlyMap<SettingId, string>>(new Map())
  const record = (rowId: SettingId, outcome: SettingOutcome | undefined) => {
    setRefusals((current) => {
      const next = new Map(current)
      if (outcome?.kind === "notice" && outcome.severity === "warning") next.set(rowId, outcome.message)
      else next.delete(rowId)
      return next
    })
  }
  return {
    // A row's id is the setting it writes, so the row reads its working state
    // from the actions layer under the keys the write runs under: the same
    // value joins the write in flight, and another value runs after it.
    apply: (action) => {
      if (action.kind === "set-capability-preset") {
        const keys = presetKeys(action.preset)
        return client.actions.runInOrder(keys.row, keys.write, async () => record("preset", await applyCapabilityPreset(client, action.preset)))
      }
      return client.actions.applySetting(action).then((outcome) => {
        if (action.kind !== "set-provider-setting" || action.profileId === settings()?.profileId) record(settingTarget(action), outcome)
      })
    },
    problem: (row, configId) => {
      const refused = refusals().get(row)
      if (refused !== undefined) return refused
      return configId === undefined ? undefined : settings()?.problems.find((entry) => entry.settingId === configId)?.message
    },
    busy: (row) => client.actions.working(settingRowKey(row)),
    waiting: () => currentOf(client.state().panelSettings) === undefined,
    writing: (action) => client.actions.working(settingKeys(action, settings()).write),
  }
}

const compactionText = (tokens: number) => (tokens === 0 ? "off" : tokens.toLocaleString())
const parseTokens = (raw: string) => raw.trim().toLowerCase() === "off" ? 0 : parseSettingNumber(raw)

/** What one row that changes a value in place shows, whichever control edits it. */
interface InPlaceShown {
  readonly label: string
  /** What the row applies to, beside its name, when that is not every project (PI-INTERACTION-199). */
  readonly mark?: string | undefined
  readonly detail: string | undefined
  readonly detailTone?: ReturnType<typeof accountStateReading>["tone"] | undefined
  readonly problem: string | undefined
  /** Whether a write of the row's setting is in flight. */
  readonly working: boolean
  /** Whether the value belongs to the last chat, so the control changes nothing until the shown chat's arrives. */
  readonly waiting: boolean
}

interface SwitchShown extends InPlaceShown {
  readonly on: boolean
  readonly disabled: boolean
  readonly set: (on: boolean) => void
}

/** One value of a choice, with the write that picks it. */
interface ChoiceOption {
  readonly value: string
  readonly label: string
  /** Whether a write of exactly this value is in flight. */
  readonly writing: boolean
  readonly select: () => void
}

interface ChoiceShown extends InPlaceShown {
  readonly disabled?: boolean
  readonly picker?: boolean
  readonly value: string
  readonly options: readonly ChoiceOption[]
}

/** A choice that needs its own scope and override review. */
interface PickerShown extends InPlaceShown {
  readonly text: string
  readonly open: () => void
}

/** A number or a list, typed into the row's field. */
interface FieldShown extends InPlaceShown {
  readonly text: string
  readonly numeric: boolean
  readonly validate: (draft: string) => string | undefined
  readonly commit: (draft: string) => void | Promise<void | boolean>
}

/** One in-place row, by the control that edits it, read reactively. A row's
 *  control never changes; what it shows does. Settings draws the row from
 *  this, and a command surface steers the same values and writes with its
 *  own keys (PI-INTERACTION-081). */
type InPlaceRowModel =
  | { readonly kind: "switch"; readonly read: () => SwitchShown }
  | { readonly kind: "choice"; readonly read: () => ChoiceShown }
  | { readonly kind: "picker"; readonly read: () => PickerShown }
  | { readonly kind: "field"; readonly read: () => FieldShown }

function inPlaceControl(row: Exclude<InPlaceRowModel, { kind: "picker" }>): JSX.Element {
  switch (row.kind) {
    case "switch": {
      const { read } = row
      return <SheetSwitch label={read().detailTone ? `${read().label}: ${read().detail}` : read().label} on={read().on} disabled={read().disabled} waiting={read().waiting} working={read().working} onChange={(on) => read().set(on)} />
    }
    case "choice": {
      const { read } = row
      const option = (value: string) => read().options.find((candidate) => candidate.value === value)
      return <SheetSegment disabled={read().disabled === true} picker={read().picker === true} label={read().label} value={read().value} options={read().options} waiting={read().waiting} working={read().working} writing={(value) => option(value)?.writing ?? false} onChange={(value) => option(value)?.select()} />
    }
    case "field": {
      const { read } = row
      return <SheetField label={read().label} value={read().text} inputMode={read().numeric ? "numeric" : "text"} waiting={read().waiting} working={read().working} validate={(draft) => read().validate(draft)} onCommit={read().commit} />
    }
  }
}

/** One in-place row as Settings draws it: its name, detail, and problem, with
 *  its control on the right. `row` is read once, so a caller passes a model it
 *  built, never a call that builds one per read. */
function InPlaceSettingView(props: { readonly row: InPlaceRowModel }) {
  if (props.row.kind === "picker") {
    const { read } = props.row
    return <SheetRow label={read().label} mark={read().mark} detail={read().detail} value={read().text} working={read().working} onClick={() => read().open()} />
  }
  const shown = (): InPlaceShown => props.row.read()
  return <SettingRow label={shown().label} mark={shown().mark} detail={shown().detail} detailTone={shown().detailTone} problem={shown().problem}>{inPlaceControl(props.row)}</SettingRow>
}

/** One module's switch. An invalid selection disables every switch, and the
 *  surface states that error once at its top: only a complete replacement,
 *  such as a preset, repairs it. */
function moduleSwitchModel(client: ClientContextValue, view: () => RuntimeModulesView, module: () => ModuleProtocolRow): InPlaceRowModel {
  return { kind: "switch", read: () => {
    const { id, setting } = module()
    const reason = moduleUnavailableReason(view(), module())
    const on = view().moduleIds.includes(id)
    const provider = setting?.providerId === undefined || !on
      ? undefined
      : accountStateReading(shownOf(client.state().authStatus)?.auth, setting.providerId)
    return {
      label: setting?.label ?? id,
      detail: provider?.text ?? setting?.description,
      detailTone: provider?.tone,
      problem: reason,
      working: client.actions.working(settingRowKey(`module:${id}`)),
      waiting: standsIn(client.state().panelSettings),
      on,
      disabled: view().error !== undefined || (reason !== undefined && !on),
      set: (next) => {
        const apply = () => { void client.actions.applySetting({ kind: "set-module", moduleId: id, on: next }) }
        // A module that declares a turn-on warning turns on only after the person confirms it; off asks nothing.
        const warning = setting?.control === "binary" ? setting.turnOnWarning : undefined
        if (!next || warning === undefined) { apply(); return }
        void client.confirm({ title: setting?.label ?? id, detail: warning, confirmLabel: "Turn on", destructive: true })
          .then((confirmed) => { if (confirmed) apply() })
      },
    }
  } }
}

function settingConfigId(row: ReturnType<typeof settingCatalogRow>): string | undefined {
  return "setting" in row ? row.setting : undefined
}

type BrowserEntry = SettingCatalogEntry<"browser", ModuleSettingsRow | WebMenuRows["settings"]>

/** Join each declaration to the value that this publication supplies. The
 *  keyed item keeps its last value during disposal, when a field commits. */
function bindSetting(entry: BrowserEntry, current: PanelSettings) {
  switch (entry.kind) {
    case "row":
    case "switch":
      return entry
    case "link":
      return "run" in entry.link
        ? { ...entry, kind: "host" as const, link: entry.link }
        : { ...entry, kind: "protocol" as const, link: entry.link }
    case "config": {
      const setting = current.moduleSettings.find((candidate) => `module-setting:${moduleConfigId(candidate)}` === entry.id)
      return setting && { ...entry, setting, id: moduleSettingId(setting) }
    }
    case "provider": {
      const setting = current.providerSettings.find((candidate) => providerSettingId(candidate) === entry.id)
      return setting && { ...entry, setting, profileId: current.profileId }
    }
  }
}

type BoundSetting = NonNullable<ReturnType<typeof bindSetting>>
/** A search also finds each switch of the built-in instructions, which has its place in the view behind their row. */
type SettingResult = BoundSetting | (typeof PROMPT_SECTION_RESULTS)[number]

/** The catalog id fixes the kind for the lifetime of the keyed accessor. */
function hasKind<K extends SettingResult["kind"]>(item: Accessor<SettingResult>, kind: K): item is Accessor<Extract<SettingResult, { kind: K }>> {
  return item().kind === kind
}

/** The same controls, writes and readings serve the sheet and the slash panel. */
function browserSettingParts(client: ClientContextValue, state: SettingRowState, current: () => PanelSettings, index: Accessor<boolean> = () => false) {
  const named = (id: SettingRowId) => settingCatalogRow(id)
  const profile = () => shownOf(client.state().authStatus)?.auth.profile
  const settings = createMemo(() => shownOf(client.state().panelSettings))
  const profileName = createMemo(() => settings()?.profile.displayName)
  const projectName = createMemo(() => sessionLocationOf(client.state(), client.stack?.placement()?.project).project)
  // The marks name the scope of the values beside them: the one that stands in, or else the shown chat's.
  const target = createMemo(() => {
    const { panelSettings: held, sessionId } = client.state()
    const session = held.kind === "ready" && !held.current ? held.scope !== "defaults" : sessionId !== undefined
    return session ? "session" : "defaults"
  })
  const mark = (scope: SettingScope) => settingScopeMark(scope, { profile: profileName(), project: projectName() }, target())

  /** One module's configuration row. */
  const moduleSettingModel = (setting: () => PanelModuleSetting, scope: SettingScope): InPlaceRowModel => {
    const row = moduleSettingId(setting())
    const shown = (): InPlaceShown => {
      // The desktop notifications switch shows whether this page notifies, which the browser decides too.
      const desktop = isDesktopNotificationsSetting(setting())
      return {
        label: setting().label,
        mark: mark(scope),
        detail: (desktop ? desktopPermissionDetail(client.state().desktopPermission) : undefined) ?? setting().description,
        problem: state.problem(row, moduleConfigId(setting())),
        working: state.busy(row),
        waiting: state.waiting(),
      }
    }
    if (setting().control === "config-boolean") {
      return { kind: "switch", read: () => {
        const entry = setting()
        const value = entry.control === "config-boolean" && entry.value
        return {
          ...shown(),
          on: isDesktopNotificationsSetting(entry) ? desktopSwitchOn(value, client.state().desktopPermission) : value,
          disabled: false,
          set: (on) => { const latest = setting(); if (latest.control === "config-boolean") void state.apply({ kind: "set-module-setting", setting: latest, on }) },
        }
      } }
    }
    return { kind: "field", read: () => {
      const item = setting()
      const entry = item.control === "config-number-list" ? item : undefined
      const parse = (draft: string) => entry && parseModuleNumberList(entry.suffix === undefined ? draft : draft.replaceAll(entry.suffix, ""), entry)
      return {
        ...shown(),
        text: entry === undefined ? "" : formatModuleNumberList(entry.value, entry),
        numeric: false,
        validate: (draft) => entry !== undefined && parse(draft) === undefined ? `Use increasing whole numbers from ${entry.min} to ${entry.max}.` : undefined,
        commit: (draft) => { const value = parse(draft); if (entry !== undefined && value !== undefined) return state.apply({ kind: "set-module-number-list", setting: entry, value }) },
      }
    } }
  }
  /** One provider module's numeric setting, for the profile it was read for. */
  const providerSettingModel = (setting: () => PanelProviderSetting, scope: SettingScope, profileId: string): InPlaceRowModel => {
    const row = providerSettingId(setting())
    const asTyped = (draft: string) => (draft === "off" ? String(setting().off) : draft)
    return { kind: "field", read: () => ({
      label: setting().label,
      mark: mark(scope),
      detail: setting().description,
      problem: state.problem(row),
      working: state.busy(row),
      waiting: state.waiting(),
      text: setting().value === setting().off ? "off" : setting().value.toLocaleString(),
      numeric: true,
      validate: (draft) => { const parsed = parseProviderSetting(asTyped(draft), setting()); return "problem" in parsed ? parsed.problem : undefined },
      commit: (draft) => { const parsed = parseProviderSetting(asTyped(draft), setting()); if ("value" in parsed) return state.apply({ kind: "set-provider-setting", profileId, setting: setting(), value: parsed.value }) },
    }) }
  }

  /** The name, detail, problem, and working state of catalog row `id`, whose writes run under `row`. */
  const shownFor = (id: SettingRowId, row: SettingId, detail?: string): InPlaceShown => ({
    label: named(id).label,
    mark: mark(named(id).scope),
    detail: detail ?? named(id).description,
    problem: state.problem(row, settingConfigId(named(id))),
    working: state.busy(row),
    waiting: state.waiting(),
  })
  const choice = (value: string, label: string, action: InlineSettingAction): ChoiceOption => ({ value, label, writing: state.writing(action), select: () => { void state.apply(action) } })

  /** Every catalog row the browser changes in place. */
  const models = {
    "auth-profile": { kind: "picker", read: () => ({
      ...shownFor("auth-profile", "profile"),
      text: current().profile.displayName,
      open: () => client.openSheet("profiles", { kind: "pick-profile" }),
    }) },
    "project-profile": { kind: "choice", read: () => {
      const shown = profile()
      const option = (id: string, label: string) => choice(id, label, { kind: "set-project-profile", profileId: id === "" ? undefined : id })
      const detail = shown?.source === "environment"
        ? `The environment enforces ${shown.displayName}. This binding applies only when that override is removed.`
        : undefined
      return {
        ...shownFor("project-profile", "project-profile", detail),
        picker: true,
        value: shown?.projectBinding ?? "",
        options: [option("", "None"), ...(shown?.availableProfiles ?? []).map(available => option(available.id, available.displayName))],
      }
    } },
    "show-build": { kind: "switch", read: () => ({ ...shownFor("show-build", "show-build"), on: current().showBuild, disabled: false, set: (on) => { void state.apply({ kind: "set-show-build", on }) } }) },
    "git-ai-attribution": { kind: "switch", read: () => {
      const shown = shownFor("git-ai-attribution", "git-attribution")
      return {
        ...shown,
        problem: shown.problem ?? (current().gitAiAttribution ? gitAiAttributionReading(client.state().gitAiAttribution) : undefined),
        on: current().gitAiAttribution,
        disabled: false,
        set: (on) => { void state.apply({ kind: "set-git-ai-attribution", on }) },
      }
    } },
    "allow-training-routes": { kind: "switch", read: () => ({ ...shownFor("allow-training-routes", "training-routes"), on: current().allowTrainingRoutes, disabled: false, set: (on) => { void state.apply({ kind: "set-allow-training-routes", on }) } }) },
    "show-thinking": { kind: "switch", read: () => ({ ...shownFor("show-thinking", "thinking"), on: current().showThinking, disabled: false, set: (on) => { void state.apply({ kind: "set-show-thinking", on }) } }) },
    "write-syntax-theme": { kind: "choice", read: () => ({ ...shownFor("write-syntax-theme", "write-syntax-theme"), value: current().writeSyntaxTheme, options: WRITE_SYNTAX_THEME_OPTIONS.map(({ value, label }) => choice(value, label, { kind: "set-write-syntax-theme", theme: value })) }) },
    "compatible-rendering": { kind: "choice", read: () => ({
      ...shownFor("compatible-rendering", "compatible-rendering"),
      value: current().compatibleRendering,
      options: COMPATIBLE_RENDERING_MODES.map(mode => choice(mode, mode.charAt(0).toUpperCase() + mode.slice(1), { kind: "set-compatible-rendering", mode })),
    }) },
    "session-list-preview": { kind: "choice", read: () => ({
      ...shownFor("session-list-preview", "session-list-preview"),
      value: String(current().sessionListPreview),
      options: SESSION_LIST_PREVIEWS.map(count => choice(String(count), String(count), { kind: "set-session-list-preview", count })),
    }) },
    "session-list-side": { kind: "choice", read: () => ({
      ...shownFor("session-list-side", "session-list-side"),
      value: current().sessionListSide,
      options: SESSION_LIST_SIDES.map(side => choice(side, side.charAt(0).toUpperCase() + side.slice(1), { kind: "set-session-list-side", side })),
    }) },
    "reduce-motion": { kind: "switch", read: () => ({ ...shownFor("reduce-motion", "reduce-motion"), on: current().reduceMotion, disabled: false, set: (on) => { void state.apply({ kind: "set-reduce-motion", on }) } }) },
    "diff-colors": { kind: "choice", read: () => ({ ...shownFor("diff-colors", "diff-colors"), value: current().diffColors, options: [choice("theme", "Theme", { kind: "set-diff-colors", mode: "theme" }), choice("standard", "Standard", { kind: "set-diff-colors", mode: "standard" })] }) },
    "auto-install": { kind: "switch", read: () => {
      const autoInstall = client.state().update?.autoInstall
      return { ...shownFor("auto-install", "updates", autoInstall === undefined ? undefined : autoInstallCopy(autoInstall).override), on: autoInstall?.persisted ?? false, disabled: false, set: () => { void state.apply({ kind: "toggle-auto-install" }) } }
    } },
    "proactive-compaction-threshold": { kind: "field", read: () => ({
      ...shownFor("proactive-compaction-threshold", "compaction"),
      text: compactionText(current().compactionThreshold),
      numeric: true,
      validate: (draft) => (validCompactionThreshold(parseTokens(draft)) ? undefined : "0, off, or a whole number of at least 50,000."),
      commit: (draft) => state.apply({ kind: "set-compaction-threshold", tokens: parseTokens(draft) }),
    }) },
    "idle-compaction": { kind: "switch", read: () => ({ ...shownFor("idle-compaction", "idle-compaction"), on: current().idleCompaction, disabled: false, set: (on) => { void state.apply({ kind: "set-idle-compaction", on }) } }) },
    "auto-delete-session-days": { kind: "field", read: () => ({
      ...shownFor("auto-delete-session-days", "auto-delete-session-days"),
      text: formatAutoDeleteSessionDays(current().autoDeleteSessionDays),
      numeric: true,
      validate: (draft) => { const parsed = parseAutoDeleteSessionDays(draft); return "problem" in parsed ? parsed.problem : undefined },
      commit: (draft) => { const parsed = parseAutoDeleteSessionDays(draft); if ("value" in parsed) return state.apply({ kind: "set-auto-delete-session-days", days: parsed.value }) },
    }) },
    "project-data": { kind: "choice", read: () => {
      const option = (place: PanelSettings["projectData"]) => choice(place, PROJECT_DATA_COPY.places[place], { kind: "set-project-data", place })
      const move = option("flywheel-folder")
      const { title, detail, action } = PROJECT_DATA_COPY.confirmation
      return {
        ...shownFor("project-data", "project-data"),
        value: current().projectData,
        options: [option("project-folder"), { ...move, select: () => {
          void client.confirm({ title, detail, confirmLabel: action, destructive: true, cancelByDefault: true }).then((confirmed) => { if (confirmed) move.select() })
        } }],
      }
    } },
    "capability-preset": { kind: "choice", read: () => ({
      ...shownFor("capability-preset", "preset"),
      value: current().capabilityPreset,
      // Custom is a reading, never a write: it names a selection that matches neither preset.
      options: presetOptions(current().capabilityPreset).map(({ value, label }) => ({ value, label, writing: client.actions.working(presetKeys(value).write), select: () => { if (value !== "custom") void state.apply({ kind: "set-capability-preset", preset: value }) } })),
    }) },
    "monitor-prs-until": { kind: "choice", read: () => ({
      ...shownFor("monitor-prs-until", "monitor-prs-until"),
      value: current().monitorPrsUntil,
      options: PR_WATCH_DEFAULTS.map(until => choice(until, PR_WATCH_LABELS[until], { kind: "set-monitor-prs-until", until })),
    }) },
    "workflow-mode": { kind: "choice", read: () => {
      const shown = shownFor("workflow-mode", "workflow-mode")
      const view = current().capabilities
      const reason = workflowModeUnavailableReason(view)
      return {
        ...shown,
        disabled: reason !== undefined,
        problem: view.error === undefined ? reason ?? shown.problem : undefined,
        value: current().workflowMode,
        options: WORKFLOWS_MODE_OPTIONS.map(({ value, label }) => choice(value, label, { kind: "set-workflow-mode", mode: value })),
      }
    } },
    "allow-persistent-processes": { kind: "switch", read: () => ({
      ...shownFor("allow-persistent-processes", "persistent", persistentProcessesCopy(current().persistentProcesses).override),
      on: current().persistentProcesses.persisted,
      disabled: false,
      set: () => { void state.apply({ kind: "toggle-persistent-processes" }) },
    }) },
    "shell-write-guard": { kind: "switch", read: () => ({ ...shownFor("shell-write-guard", "shell-write-guard"), on: current().shellWriteGuard, disabled: false, set: (on) => { void state.apply({ kind: "set-shell-write-guard", on }) } }) },
    "web-search-provider": { kind: "choice", read: () => ({ ...shownFor("web-search-provider", "web-search"), value: current().webSearchProvider, options: [choice("chatgpt", "ChatGPT", { kind: "set-web-search", provider: "chatgpt" }), choice("exa", "Exa", { kind: "set-web-search", provider: "exa" })] }) },
  } satisfies { readonly [K in InPlaceSettingRowId]: InPlaceRowModel }
  const inPlace = (id: InPlaceSettingRowId) => () => [<InPlaceSettingView row={models[id]} />]

  const renderers: SettingRenderers<JSX.Element, "browser"> = {
    "auth-profile": inPlace("auth-profile"),
    "project-profile": inPlace("project-profile"),
    "show-build": inPlace("show-build"),
    "git-ai-attribution": inPlace("git-ai-attribution"),
    models: () => [<SheetRow label={named("models").label} mark={mark(named("models").scope)} detail={named("models").description} value={shownOf(client.state().seat)?.seatModel} onClick={() => client.openSheet("models")} />],
    "available-models": entry => [<SheetRow label={entry.label} mark={mark(entry.scope)} detail={!index() && entry.description} onClick={() => client.openSheet("provider-models")} />],
    authentication: entry => [<SheetRow label={entry.label} mark={mark(entry.scope)} detail={!index() && entry.description} onClick={() => client.openSheet("providers")} />],
    "auth-profiles": () => [<SheetRow label={named("auth-profiles").label} mark={mark(named("auth-profiles").scope)} detail={named("auth-profiles").description} value={current().profile.displayName} onClick={() => client.openSheet("profiles")} />],
    "allow-training-routes": inPlace("allow-training-routes"),
    status: () => [<SheetRow label={named("status").label} mark={mark(named("status").scope)} detail={named("status").description} value={describeUpdateStatus(client.state().update?.status)} onClick={() => client.openSheet("status")} />],
    "show-thinking": inPlace("show-thinking"),
    "write-syntax-theme": inPlace("write-syntax-theme"),
    theme: entry => [<SheetRow label={entry.label} detail={current().problems.find(problem => problem.settingId === entry.setting)?.message ?? entry.description} value={namedTheme(current().theme) ?? "system"} onClick={() => openTheme(client)} />],
    header: entry => [<SheetRow label={entry.label} mark={mark(entry.scope)} detail={current().problems.find(problem => problem.settingId === entry.setting)?.message ?? entry.description} value={headerChoiceSummary({ choice: current().header, enabled: current().moduleIds })} onClick={() => client.openSurface("header")} />],
    font: entry => [<SheetRow label={entry.label} detail={entry.description} onClick={() => openFont(client)} />],
    "compatible-rendering": inPlace("compatible-rendering"),
    "session-list-preview": inPlace("session-list-preview"),
    "session-list-side": inPlace("session-list-side"),
    "reduce-motion": inPlace("reduce-motion"),
    "diff-colors": inPlace("diff-colors"),
    "auto-install": inPlace("auto-install"),
    "proactive-compaction-threshold": inPlace("proactive-compaction-threshold"),
    "idle-compaction": inPlace("idle-compaction"),
    "monitor-prs-until": inPlace("monitor-prs-until"),
    "auto-delete-session-days": inPlace("auto-delete-session-days"),
    "project-data": inPlace("project-data"),
    "capability-preset": inPlace("capability-preset"),
    "workflow-mode": inPlace("workflow-mode"),
    "allow-persistent-processes": inPlace("allow-persistent-processes"),
    "shell-write-guard": inPlace("shell-write-guard"),
    "web-search-provider": inPlace("web-search-provider"),
    "disabled-prompt-sections": entry => [<SheetRow label={entry.label} detail={current().problems.find(problem => problem.settingId === entry.setting)?.message ?? entry.description} value={promptSectionsSummary(current().disabledPromptSections)} onClick={() => openBuiltInInstructions(client)} />],
    sessions: () => [<SheetRow label={named("sessions").label} mark={mark(named("sessions").scope)} detail={named("sessions").description} value={`${client.state().sessions.length}`} onClick={() => client.openSheet("sessions")} />],
    "reset-defaults": () => [
      <SheetRow label={named("reset-defaults").label} mark={mark(named("reset-defaults").scope)} detail={named("reset-defaults").description} tone="warn" working={state.busy("reset")} disabled={state.busy("reset") || state.waiting()} onClick={() => {
        const { profileId, profile: owner, capabilities } = current()
        if (!prepareSettingsReset(capabilities, client.state().update?.autoInstall)) {
          client.report("warning", RESET_POLICIES_PENDING)
          return
        }
        void client.confirm({
          title: "Reset settings to their defaults?",
          detail: resetSettingsDetail(owner.displayName),
          confirmLabel: "Reset",
          destructive: true,
        }).then((confirmed) => {
          if (confirmed) void state.apply({ kind: "reset-defaults", profileId })
        })
      }} />,
      <Show when={state.problem("reset")}>{(message) => <div class="sheet-problem">{message()}</div>}</Show>,
    ],
  }
  /** Both menus wait for the runtime to publish the value a row edits. */
  const hasProfile = createMemo(() => profile() !== undefined)
  const hasUpdates = createMemo(() => client.state().update?.autoInstall !== undefined)
  const awaitsRuntime = (id: SettingRowId): boolean =>
    (id === "project-profile" && !hasProfile()) || (id === "auto-install" && !hasUpdates())
  const moduleModel = (item: Accessor<SettingResult>) => {
    if (hasKind(item, "switch")) return moduleSwitchModel(client, () => current().capabilities, () => item().module)
    if (hasKind(item, "config")) return moduleSettingModel(() => item().setting, item().scope)
    if (hasKind(item, "provider")) return providerSettingModel(() => item().setting, item().scope, item().profileId)
    return undefined
  }
  return { renderers, models, awaitsRuntime, moduleModel, mark }
}

/** Capabilities shows the switch subset of Settings, in the same task order. */
export function SettingTopics(props: {
  readonly client: ClientContextValue
  readonly current: Accessor<PanelSettings>
} & (
  | { readonly capabilitiesOnly: true }
  | { readonly capabilitiesOnly?: false; readonly query: string; readonly topic: SettingTopic | undefined; readonly select: (topic: SettingTopic) => void; readonly topicRef: (topic: SettingTopic, element: HTMLElement) => void }
)) {
  const { client, current } = props
  const index = () => !props.capabilitiesOnly && !props.query && !props.topic
  const parts = browserSettingParts(client, createSettingRowState(client), current, index)
  // A frame rebuilds the domain map even when only the transcript changed.
  const modules = createMemo(() => client.state().modules, undefined, {
    equals: (before, after) => PROTOCOL_MODULE_DOMAINS.every(({ domain }) => before[domain] === after[domain]),
  })
  const health = createMemo(() => client.state().health, undefined, { equals: (before, after) => before.kind === after.kind })
  const read = pageDomainReader(() => ({ modules: modules(), health: health() }))
  const moduleIds = createMemo(() => current().moduleIds)
  const declarations = createMemo(() => current().capabilities.modules)
  const layout = createMemo(() => {
    const links = props.capabilitiesOnly ? [] : [
      ...moduleRows("settings", read, moduleIds()),
      ...moduleMenuRows(client, "settings", moduleIds()),
    ]
    return settingSections("browser", declarations(), links)
  })
  const sections = createMemo(() => {
    const settings = current()
    return layout().map(({ title, description, entries }) => ({
      title,
      description,
      entries: entries.flatMap((entry) => {
        if (props.capabilitiesOnly && entry.kind !== "switch" && entry.id !== "workflow-mode" && entry.id !== "capability-preset") return []
        if (entry.kind === "row" && parts.awaitsRuntime(entry.id)) return []
        const item = bindSetting(entry, settings)
        return item ? [item] : []
      }),
    })).filter((section) => !props.capabilitiesOnly || section.entries.length > 0)
  })
  const hasWarning = (entries: readonly SettingResult[]) => entries.some((entry) => {
    const id = entry.kind === "config" ? moduleConfigId(entry.setting)
      : entry.kind === "row" ? settingConfigId(entry) : undefined
    return id !== undefined && current().problems.some((problem) => problem.settingId === id)
  })
  const render = (item: Accessor<SettingResult>) => {
    if (hasKind(item, "prompt-section")) return <SheetRow label={item().label} detail={item().description} value={promptSectionState(item().section, current().disabledPromptSections).on ? "On" : "Off"} onClick={() => openBuiltInInstructions(client, item().section)} />
    if (hasKind(item, "row")) return [...renderSettingEntries([item()], parts.renderers)]
    if (hasKind(item, "host")) return <SheetRow label={item().link.label} detail={item().link.description} value={item().link.value} working={item().link.working} onClick={item().link.run} />
    if (hasKind(item, "protocol")) return <ModuleRowView row={item().link} onAction={(action) => { if (action.kind === "command") client.actions.invokeCommand(action.id); else client.openSurface(action.id) }} />
    const model = parts.moduleModel(item)
    return model && <InPlaceSettingView row={model} />
  }
  const shortcuts = createMemo(() => index() ? settingQuickAccess(moduleIds()) : [])
  const ranked = createMemo(() => !props.capabilitiesOnly && props.query !== "" && props.query !== "/")
  const rows = createMemo((): readonly SettingResult[] => {
    if (props.capabilitiesOnly) return sections().flatMap(section => section.entries)
    if (!props.query) return inHeadingOrder(sections().find(section => section.title === props.topic)?.entries ?? [])
    const searchable = sections().flatMap(section => section.entries.map(entry => ({
      ...entry, scopeMark: parts.mark(entry.scope),
    })))
    return searchSettings(ranked() ? [...searchable, ...PROMPT_SECTION_RESULTS] : searchable, props.query)
  })
  /** What a row stands under: its heading on a topic's page, its topic in a list of every topic, and nothing in ranked results. */
  const sectionOf = (item: SettingResult | undefined) => {
    if (item === undefined || ranked()) return undefined
    if (props.capabilitiesOnly || props.query) return item.topic
    return "heading" in item ? item.heading : undefined
  }
  return (
    <>
      <Show when={current().capabilities.error}>{(problem) => <div class="sheet-problem">{problem()}</div>}</Show>
      <Show when={index()}>
        <div class="sheet-section">{SETTINGS_INDEX.quick}</div>
        <Key each={shortcuts()} by="id">
          {item => {
            const entry = untrack(item)
            return entry.kind === "row" ? [...renderSettingEntries([entry], parts.renderers)]
              : <SheetRow label={entry.label} mark={parts.mark(entry.scope)} onClick={() => client.openSurface(entry.id)} />
          }}
        </Key>
        <div class="sheet-section">{SETTINGS_INDEX.all}</div>
        <Key each={sections()} by="title">
          {section => <SheetRow
            label={section().title}
            detail={section().description}
            tone={hasWarning(section().entries) ? "warn" : undefined}
            value={hasWarning(section().entries) ? "Check settings" : undefined}
            rowRef={element => { if (!props.capabilitiesOnly) props.topicRef(section().title, element) }}
            onClick={() => { if (!props.capabilitiesOnly) props.select(section().title) }}
          />}
        </Key>
      </Show>
      <Key each={rows()} by={(item) => item.kind === "provider" ? JSON.stringify([item.profileId, item.id]) : item.id}>
        {(item, position) => {
          const section = () => { const own = sectionOf(item()); return own === sectionOf(rows()[position() - 1]) ? undefined : own }
          const warning = () => hasWarning(rows().filter(row => sectionOf(row) === sectionOf(item())))
          const topic = () => <Show when={ranked()}>
            <span class={hasWarning([item()]) ? "sheet-row-topic tone-warn" : "sheet-row-topic"}>{item().topic}</span>
          </Show>
          return <>
            <Show when={section()}>
              {name => <div class={warning() ? "sheet-section tone-warn" : "sheet-section"}>{name()}</div>}
            </Show>
            <ResultTopic.Provider value={topic}>{untrack(() => render(item))}</ResultTopic.Provider>
          </>
        }}
      </Key>
      <Show when={!index() && !rows().length}><div class="sheet-empty">No settings match.</div></Show>
    </>
  )
}

/** One row that changes its value in place, as a command surface lists it. */
export interface InPlaceSettingRow {
  readonly id: string
  readonly topic: string
  readonly keywords?: string
  readonly tokens?: readonly string[]
  readonly model: InPlaceRowModel
}

/** Every available in-place setting in the command panel's shortcut order. */
export function createInPlaceSettingRows(client: ClientContextValue, state: SettingRowState, current: () => PanelSettings): () => readonly InPlaceSettingRow[] {
  const parts = browserSettingParts(client, state, current)
  return () => {
    const settings = current()
    return settingShortcuts(settings.capabilities.modules).flatMap((entry): InPlaceSettingRow[] => {
      if (entry.kind === "row") return parts.awaitsRuntime(entry.id) ? [] : [{ ...entry, model: parts.models[entry.id] }]
      const item = bindSetting(entry, settings)
      const model = item && parts.moduleModel(() => item)
      return model ? [{ ...entry, model }] : []
    })
  }
}
