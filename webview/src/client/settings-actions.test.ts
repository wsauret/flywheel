import { CHAT_SLOT } from "./session/residents/active-model.js"
import { currentOf } from "../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../tests/helpers/current-held.js"
import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { ModelAssignmentRow } from "../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { FrontendMutation, MutationResult } from "../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { RuntimeConfigMutationResult } from "../../../src/protocol/settings/runtime-config-protocol-types.js"
import { PROJECT_DATA_COPY } from "../../../src/protocol/client/projects/project-data-copy.js"
import type { HostCapabilities } from "../host.js"
import { actionKey } from "./action-key.js"
import { createClientActions } from "./actions.js"
import { fakeConnection } from "../test-support/session-connection-fixture.js"
import { fakeSessionView } from "../app/client-context-fixture.js"
import type { PanelModuleSetting, PanelSeat, SettingsTarget, PanelSettings } from "./session-settings.js"
import { applyInlineSetting, parseProviderSetting, validCompactionThreshold } from "./settings-actions.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../tests/helpers/runtime-dispatch.js"

/** The settings sheet edits values as text, so what the runtime receives is
 *  decided here: a typo must be refused with a reason, and an accepted draft
 *  must be exactly the value the runtime's schema admits. */


const creditCap = { providerId: "github_copilot", key: "monthly_credit_cap", label: "Monthly credit cap", description: "Monthly AI credits", min: 0, max: 1_000_000, off: 0, value: 3900 }

describe("parseProviderSetting", () => {
  test("reads a whole number inside the declared bounds, off included", () => {
    assert.deepEqual(parseProviderSetting("3,900", creditCap), { value: 3900 })
    assert.deepEqual(parseProviderSetting("0", creditCap), { value: 0 })
  })

  test("refuses out-of-bounds, fractional, and non-numeric values", () => {
    assert.ok("problem" in parseProviderSetting("-1", creditCap))
    assert.ok("problem" in parseProviderSetting("1000001", creditCap))
    assert.ok("problem" in parseProviderSetting("12.5", creditCap))
    assert.ok("problem" in parseProviderSetting("lots", creditCap))
    assert.ok("problem" in parseProviderSetting("", creditCap))
    assert.ok("problem" in parseProviderSetting("1e3", creditCap))
  })
})

describe("validCompactionThreshold", () => {
  test("accepts off and windows worth summarising, refuses the rest", () => {
    assert.equal(validCompactionThreshold(0), true)
    assert.equal(validCompactionThreshold(50_000), true)
    assert.equal(validCompactionThreshold(49_999), false)
    assert.equal(validCompactionThreshold(50_000.5), false)
  })
})

const nordSettings: PanelSettings = {
  capabilities: {
    capabilities: ["web"], moduleIds: ["web"], descriptorIdentity: "one", modules: [{ id: "workflows", installed: true, effective: false, dependencies: [], setting: { control: "workflow-mode", topic: "Agents & workflows", heading: "Delegation", label: "Workflows", description: "Run workflows" } }], warnings: [], requireWorkflowConfirmation: false, workflowsMode: "ask",
    persistentProcesses: { effective: false, persisted: false, forcedByCli: false },
  },
  moduleIds: [], capabilitiesOn: 0,
  capabilitiesTotal: 0,
  capabilityPreset: "minimal",
  workflowMode: "ask",
  persistentProcesses: { effective: false, persisted: false, forcedByCli: false },
  moduleSettings: [],
  compactionThreshold: 50_000,
  idleCompaction: true, shellWriteGuard: true,
  autoDeleteSessionDays: 0, monitorPrsUntil: "green",
  projectData: "project-folder",
  webSearchProvider: "chatgpt",
  header: ["context", "from-a-newer-build", "time"],
  headerTabs: 1,
  disabledPromptSections: ["design", "from-a-newer-build"],
  showThinking: true,
  showBuild: false,
  writeSyntaxTheme: "nord",
  diffColors: "theme",
  compatibleRendering: "auto", sessionListPreview: 5, sessionListSide: "right", reduceMotion: false,
  fontTipDismissed: false,
  profileId: "default",
  providerSettings: [],
  gitAiAttribution: false,
  allowTrainingRoutes: false,
  problems: [],
  profile: { displayName: "Default", count: 1 },
  configProblems: [], revision: "1",
}

/** What a write takes once the shown chat has answered. */
const targetOf = (settings: PanelSettings, seat?: PanelSeat): SettingsTarget =>
  ({ settings: currentOf(currentHeld(settings)), seat: currentOf(currentHeld(seat)) })
const nord = targetOf(nordSettings)

test("a refused capability write reports the runtime's reason", async () => {
  const mutations: FrontendMutation[] = []
  const refuse = async () => ({ ok: false as const, error: "Disable ChatGPT web search and Exa web search before disabling Web." })
  const dispatch = recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({ "settings.set_module": refuse, "settings.set_workflow_mode": refuse }))
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
  const refusal = { kind: "notice", severity: "warning", message: "Flywheel did not change that capability: Disable ChatGPT web search and Exa web search before disabling Web." }
  assert.deepEqual(await applyInlineSetting(connection, { kind: "set-module", moduleId: "web", on: false }, nord, undefined), refusal)
  assert.deepEqual(await applyInlineSetting(connection, { kind: "set-workflow-mode", mode: "on" }, nord, undefined), refusal)
  assert.deepEqual(await applyInlineSetting(connection, { kind: "cycle-workflow-mode", direction: 1 }, nord, undefined), refusal)
  assert.deepEqual(mutations, [
    { type: "settings.set_module", moduleId: "web", expected: true, enabled: false },
    { type: "settings.set_workflow_mode", expected: "ask", mode: "on" },
    { type: "settings.set_workflow_mode", expected: "ask", mode: "off" },
  ])
})

test("an effort that disappears before the write reports why nothing changed", async () => {
  const connection: RuntimeConnection = {
    ...fakeConnection([]),
    query: runtimeQuery({ effortOptions: async () => [], modelAssignments: async () => [] }),
  }
  const outcome = await applyInlineSetting(connection, { kind: "set-effort", effort: "high" }, targetOf(nordSettings, { seatSlot: CHAT_SLOT, seatModel: "one" }), undefined)
  assert.equal(outcome.kind, "notice")
  assert.match(outcome.message, /effort.*no longer available/i)
})

test("a seat that is not read yet gets no write", async () => {
  const mutations: FrontendMutation[] = []
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch: recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({})) }
  for (const action of [{ kind: "set-effort", effort: "high" }, { kind: "set-fast", on: true }] as const) {
    assert.deepEqual(await applyInlineSetting(connection, action, nord, undefined), { kind: "notice", severity: "warning", message: "The model has not been read yet; try again in a moment." })
  }
  assert.deepEqual(mutations, [])
})

test("a Fast switch saves the speed alone, expects the entry in force, and waits for each earlier write to the same seat", async () => {
  const slot = CHAT_SLOT
  let entry: Required<Pick<ModelAssignmentRow, "model" | "effort">> & Pick<ModelAssignmentRow, "speed"> = { model: "one", effort: "low" }
  const running = Promise.withResolvers<void>()
  const saves: FrontendMutation[] = []
  const connection: RuntimeConnection = {
    ...fakeConnection([]),
    query: runtimeQuery({
      effortOptions: async () => [{ slot, effort: "high", label: "High", selectable: true }],
      modelAssignments: async () => [{ slot, label: "Main agent", ...entry, modelSource: "explicit", matchesInheritedPair: false, configured: { kind: "value", value: entry } }],
    }),
    dispatch: runtimeDispatch({ "model.save_effort": async (request) => {
      saves.push(request)
      if (saves.length === 1) await running.promise
      entry = { model: "one", effort: "high", ...(request.speed === "fast" ? { speed: "fast" } : {}) }
      return { label: "Main agent" }
    } }),
  }
  const actions = createClientActions({
    connection, session: fakeSessionView({ panelSettings: currentHeld(nordSettings), seat: currentHeld<PanelSeat>({ seatSlot: slot, seatModel: "one", seatSessionId: "chat" }), workspace: { refreshSettings: async () => {} } }),
    capabilities: {} satisfies HostCapabilities, report: () => {}, captureSurfaceOpener: () => () => {},
  })
  const effort = actions.applySetting({ kind: "set-effort", effort: "high" })
  const on = actions.applySetting({ kind: "set-fast", on: true })
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  assert.equal(saves.length, 1, "the Fast write waits, so it expects the entry that the effort save left")
  running.resolve()
  await Promise.all([effort, on])
  await actions.applySetting({ kind: "set-fast", on: false })
  // A model save of a sheet runs under the seat's own queue. A Fast write behind it expects the entry that save left.
  const picked = Promise.withResolvers<void>()
  const model = actions.runInOrder(actionKey("model-seat", slot.roleId), "pick", async () => {
    await picked.promise
    entry = { model: "two", effort: "low" }
  })
  const behind = actions.applySetting({ kind: "set-fast", on: true })
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  assert.equal(saves.length, 3, "the Fast write waits for the model save")
  picked.resolve()
  await Promise.all([model, behind])
  const scope = { kind: "session", sessionId: "chat" }
  assert.deepEqual(saves, [
    { type: "model.save_effort", scope, slot, model: "one", effort: "high", expected: { kind: "value", value: { model: "one", effort: "low" } } },
    { type: "model.save_effort", scope, slot, speed: "fast", expected: { kind: "value", value: { model: "one", effort: "high" } } },
    { type: "model.save_effort", scope, slot, speed: "standard", expected: { kind: "value", value: { model: "one", effort: "high", speed: "fast" } } },
    { type: "model.save_effort", scope, slot, speed: "fast", expected: { kind: "value", value: { model: "two", effort: "low" } } },
  ])
})

test("an overridden runtime policy still writes its stored setting and says the change waits for the next run", async () => {
  const mutations: FrontendMutation[] = []
  const results: MutationResult[] = [{ ok: true }, { ok: true }, { ok: false, error: "The setting changed in another client." }]
  const next = async () => {
    const result = results.shift()
    if (result === undefined) throw new Error("no scripted result left")
    return result
  }
  const dispatch = recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({ "settings.set_persistent_processes": next, "settings.set_update_auto_install": next }))
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
  const forced = { ...nordSettings, persistentProcesses: { effective: true, persisted: true, forcedByCli: true } }
  assert.deepEqual(await applyInlineSetting(connection, { kind: "toggle-persistent-processes" }, targetOf(forced), undefined),
    { kind: "notice", severity: "info", message: "Persistent processes off for future runs; still on for this run by the command line" })
  assert.deepEqual(await applyInlineSetting(connection, { kind: "toggle-auto-install" }, nord, { persisted: true, forcedOff: true, effective: false }),
    { kind: "notice", severity: "info", message: "Automatic updates off" })
  assert.deepEqual(await applyInlineSetting(connection, { kind: "toggle-auto-install" }, nord, { persisted: false, forcedOff: false, effective: false }),
    { kind: "notice", severity: "warning", message: "Flywheel did not change that setting: The setting changed in another client." })
  assert.deepEqual(mutations, [
    { type: "settings.set_persistent_processes", expected: true, enabled: false },
    { type: "settings.set_update_auto_install", expected: true, value: false },
    { type: "settings.set_update_auto_install", expected: false, value: true },
  ])
})

test("direct profile selection writes only the requested scope and reports refusals and overrides", async () => {
  const mutations: FrontendMutation[] = []
  for (const scope of [{ kind: "session", sessionId: "chat" }, { kind: "defaults" }, { kind: "defaults-and-session", sessionId: "chat" }] as const) {
    const result = scope.kind === "session" ? { ok: false as const, error: "cannot switch the environment-selected auth profile" }
      : { id: "work", warning: "This project still uses Personal." }
    const dispatch = runtimeDispatch({ "auth.profile.select": async (mutation) => { mutations.push(mutation); return result } })
    const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
    assert.deepEqual(await applyInlineSetting(connection, { kind: "set-profile", profileId: "work", scope }, nord, undefined),
      "error" in result ? { kind: "notice", severity: "warning", message: result.error } : { kind: "applied", warning: result.warning })
    assert.deepEqual(mutations.pop(), { type: "auth.profile.select", scope, id: "work" })
  }
})

function settingsActionsFixture(
  result: RuntimeConfigMutationResult,
  refreshed: PanelSettings = nordSettings,
  initial: PanelSettings = nordSettings,
) {
  const mutations: FrontendMutation[] = []
  const reports: { severity: "info" | "warning"; message: string }[] = []
  let settings = initial
  let refreshes = 0
  const answer = async () => result
  const dispatch = recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({ "config.mutate": answer, "config.reset": answer, "settings.set_modules": async () => ({ ok: true }), "settings.set_update_auto_install": async () => ({ ok: true }), "settings.set_persistent_processes": async () => ({ ok: true }) }))
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
  const session = fakeSessionView({
    get panelSettings() {
      return currentHeld(settings)
    },
    workspace: {
      update: { revision: 1, autoInstall: { persisted: false, forcedOff: false, effective: false }, status: { kind: "idle" } },
      async refreshSettings() {
        refreshes += 1
        settings = refreshed
      },
    },
  })
  const actions = createClientActions({
    connection,
    session,
    capabilities: {} satisfies HostCapabilities,
    report: (severity, message) => reports.push({ severity, message }),
    captureSurfaceOpener: () => () => {},
  })
  return { actions, mutations, reports, settings: () => settings, refreshes: () => refreshes }
}

test("automatic deletion writes whole days with the published value as its expectation", async () => {
  const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, { ...nordSettings, autoDeleteSessionDays: 14 })
  assert.deepEqual(await fixture.actions.applySetting({ kind: "set-auto-delete-session-days", days: 14 }), { kind: "applied" })
  assert.deepEqual(fixture.mutations, [{ type: "config.mutate", target: { kind: "project" }, setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 0 }, desired: 14 } }])
  assert.equal(fixture.settings().autoDeleteSessionDays, 14)
  assert.deepEqual(await fixture.actions.applySetting({ kind: "set-auto-delete-session-days", days: 14 }), { kind: "applied" })
  assert.equal(fixture.mutations.length, 1)
})

test("a choice of the place of project data states the published value and says what follows, but keeps a refusal", async () => {
  const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, { ...nordSettings, projectData: "flywheel-folder" })
  const said = { kind: "notice", severity: "info", message: PROJECT_DATA_COPY.chosen["flywheel-folder"] }
  assert.deepEqual(await fixture.actions.applySetting({ kind: "set-project-data", place: "flywheel-folder" }), said)
  assert.deepEqual(fixture.reports, [{ severity: "info", message: said.message }])
  assert.deepEqual(fixture.mutations, [{ type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: "project-folder" }, desired: "flywheel-folder" } }])
  assert.deepEqual(await fixture.actions.applySetting({ kind: "set-project-data", place: "flywheel-folder" }), { kind: "applied" })
  assert.equal(fixture.mutations.length, 1)
  const refused = settingsActionsFixture({ kind: "stale", message: "The configuration changed before this update. Try again." })
  assert.deepEqual(await refused.actions.applySetting({ kind: "set-project-data", place: "flywheel-folder" }),
    { kind: "notice", severity: "warning", message: "The setting did not change. The configuration changed before this update. Try again." })
})

/** The workspace switches that the browser writes directly, each through its own action and setting. */
const WORKSPACE_SWITCHES = [
  { name: "Idle compaction", kind: "set-idle-compaction", id: "idleCompaction" },
  { name: "Show build", kind: "set-show-build", id: "showBuild" },
  { name: "Reduce motion", kind: "set-reduce-motion", id: "reduceMotion" },
  { name: "Restrict Bash writes", kind: "set-shell-write-guard", id: "shellWriteGuard" },
] as const

for (const { name, kind, id } of WORKSPACE_SWITCHES) describe(`${name} settings action`, () => {
  const on: PanelSettings = { ...nordSettings, [id]: true }
  const off: PanelSettings = { ...nordSettings, [id]: false }

  test("writes off for the account once even when selected again", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, off, on)

    assert.deepEqual(await fixture.actions.applySetting({ kind, on: false }), { kind: "applied" })
    assert.deepEqual(fixture.mutations, [{
      type: "config.mutate",
      setting: { id, expected: { kind: "value", value: true }, desired: false },
    }])
    assert.equal(fixture.settings()[id], false)
    assert.equal(fixture.refreshes(), 1)
    assert.deepEqual(await fixture.actions.applySetting({ kind, on: false }), { kind: "applied" })
    assert.equal(fixture.mutations.length, 1)
  })

  test("can turn the setting on again", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, on, off)

    await fixture.actions.applySetting({ kind, on: true })
    assert.deepEqual(fixture.mutations, [{
      type: "config.mutate",
      setting: { id, expected: { kind: "value", value: false }, desired: true },
    }])
    assert.equal(fixture.settings()[id], true)
  })
})

test("writes the terminal preview size as an account setting", async () => {
  const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, { ...nordSettings, sessionListPreview: 10 })
  assert.deepEqual(await fixture.actions.applySetting({ kind: "set-session-list-preview", count: 10 }), { kind: "applied" })
  assert.deepEqual(fixture.mutations, [{
    type: "config.mutate",
    setting: { id: "sessionListPreview", expected: { kind: "value", value: 5 }, desired: 10 },
  }])
})

describe("Write syntax settings actions", () => {
  test("writes Vesper with the canonical Nord expectation and refreshes the projection", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, { ...nordSettings, writeSyntaxTheme: "vesper" })

    const outcome = await fixture.actions.applySetting({ kind: "set-write-syntax-theme", theme: "vesper" })

    assert.deepEqual(outcome, { kind: "applied" })
    assert.deepEqual(fixture.mutations, [{
      type: "config.mutate",
      setting: {
        id: "writeSyntaxTheme",
        expected: { kind: "value", value: "nord" },
        desired: "vesper",
      },
    }])
    assert.equal(fixture.settings().writeSyntaxTheme, "vesper")
    assert.equal(fixture.refreshes(), 1)
    assert.deepEqual(await fixture.actions.applySetting({ kind: "set-write-syntax-theme", theme: "vesper" }), { kind: "applied" })
    assert.equal(fixture.mutations.length, 1)
    assert.equal(fixture.refreshes(), 2)
  })

  test("surfaces stale refusal and keeps the refreshed canonical theme", async () => {
    const fixture = settingsActionsFixture({ kind: "stale", message: "The configuration changed before this update. Try again." })

    const outcome = await fixture.actions.applySetting({ kind: "set-write-syntax-theme", theme: "vesper" })

    assert.deepEqual(outcome, {
      kind: "notice",
      severity: "warning",
      message: "The setting did not change. The configuration changed before this update. Try again.",
    })
    assert.deepEqual(fixture.reports, [{
      severity: "warning",
      message: "The setting did not change. The configuration changed before this update. Try again.",
    }])
    assert.equal(fixture.settings().writeSyntaxTheme, "nord")
  })

  test("reports an unknown save without claiming that the setting did not change", async () => {
    const message = "Saving the configuration could not be verified. Refresh before trying again."
    const fixture = settingsActionsFixture(
      { kind: "write-outcome-unknown", message },
      { ...nordSettings, writeSyntaxTheme: "vesper" },
    )

    assert.deepEqual(await fixture.actions.applySetting({ kind: "set-write-syntax-theme", theme: "vesper" }), {
      kind: "notice",
      severity: "warning",
      message,
    })
    assert.deepEqual(fixture.reports, [{ severity: "warning", message }])
    assert.equal(fixture.settings().writeSyntaxTheme, "vesper")
    assert.equal(fixture.refreshes(), 1)
  })

  test("reports degraded application with any publication verification or durability warning", async () => {
    for (const durabilityWarning of [undefined, "The configuration was saved, but publication verification or durability could not be confirmed."] as const) {
      const fixture = settingsActionsFixture({
        kind: "committed-with-degraded-application",
        revision: 2,
        errors: ["A runtime component could not apply the configuration change."],
        ...(durabilityWarning === undefined ? {} : { durabilityWarning }),
      }, { ...nordSettings, writeSyntaxTheme: "vesper" })
      const message = `Flywheel saved the change but could not apply it everywhere. Restart Flywheel to apply it.${durabilityWarning === undefined ? "" : ` ${durabilityWarning}`}`

      assert.deepEqual(await fixture.actions.applySetting({ kind: "set-write-syntax-theme", theme: "vesper" }), {
        kind: "notice",
        severity: "warning",
        message,
      })
      assert.deepEqual(fixture.reports, [{ severity: "warning", message }])
      assert.equal(fixture.settings().writeSyntaxTheme, "vesper")
    }
  })

  test("reset dispatches through config reset and refreshes the projected Nord default", async () => {
    const fixture = settingsActionsFixture(
      { kind: "committed", revision: 3 },
      nordSettings,
      { ...nordSettings, writeSyntaxTheme: "vesper" },
    )

    assert.deepEqual(await fixture.actions.applySetting({ kind: "reset-defaults", profileId: "default" }), { kind: "applied" })
    assert.deepEqual(fixture.mutations, [
      { type: "config.reset", profileId: "default" },
      { type: "settings.set_modules", preset: "full", expected: { moduleIds: ["web"], descriptorIdentity: "one", requireWorkflowConfirmation: false } },
      { type: "settings.set_persistent_processes", expected: false, enabled: false },
      { type: "settings.set_update_auto_install", expected: false, value: true },
    ])
    assert.equal(fixture.settings().writeSyntaxTheme, "nord")
    assert.equal(fixture.refreshes(), 1)
  })

  test("reset stops after a refused configuration write and reports partial policy failures after a commit", async () => {
    const refused = settingsActionsFixture({ kind: "write-not-applied", message: "The configuration could not be saved." })
    await refused.actions.applySetting({ kind: "reset-defaults", profileId: "default" })
    assert.deepEqual(refused.mutations, [{ type: "config.reset", profileId: "default" }])
    assert.match(refused.reports[0]?.message ?? "", /could not be saved/)

    const dispatch = runtimeDispatch({
      "config.reset": async () => ({ kind: "committed", revision: 2 }),
      "settings.set_modules": async () => ({ ok: false, error: "Selection changed" }),
      "settings.set_persistent_processes": async () => ({ ok: true }),
      "settings.set_update_auto_install": async () => { throw new Error("Update policy changed") },
    })
    const outcome = await applyInlineSetting({ ...fakeConnection([]), dispatch }, { kind: "reset-defaults", profileId: "default" }, nord, { persisted: false, forcedOff: false, effective: false })
    assert.deepEqual(outcome, { kind: "notice", severity: "warning", message: "Reset partially completed: Capabilities preset: Selection changed; Automatic updates: Update policy changed" })
  })
})

describe("module configuration settings", () => {
  test("writes a section boolean with the displayed expectation", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 })
    const setting = { control: "config-boolean" as const, topic: "Tools & permissions" as const, heading: "Commands" as const, section: "synthetic", key: "enabled", defaultValue: true, value: true, label: "Synthetic switch", description: "An independently registered setting" }
    await fixture.actions.applySetting({ kind: "set-module-setting", setting, on: false })
    assert.deepEqual(fixture.mutations, [{ type: "config.mutate", setting: { id: "module", section: "synthetic", key: "enabled", expected: { kind: "value", value: true }, desired: false } }])
  })

  test("preserves the kernel boolean row contract", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 })
    const setting = { control: "config-boolean" as const, topic: "Appearance & notifications" as const, heading: "Notifications" as const, setting: "notificationsDesktop" as const, value: true, label: "Desktop notifications", description: "Notify on this machine" }
    await fixture.actions.applySetting({ kind: "set-module-setting", setting, on: false })
    assert.deepEqual(fixture.mutations, [{ type: "config.mutate", setting: { id: "notificationsDesktop", expected: { kind: "value", value: true }, desired: false } }])
  })
})

describe("a queued write states the value in force when it runs", () => {
  // A write that waited behind another one for the same setting must state
  // what that write left, not what the row showed at the tap, or the runtime
  // refuses it as stale and the latest choice is lost.
  const numberList: Extract<PanelModuleSetting, { readonly control: "config-number-list" }> = { control: "config-number-list", topic: "Tools & permissions", heading: "Commands", section: "synthetic", key: "steps", min: 1, max: 9, defaultValue: [1], value: [1, 2], label: "Steps", description: "A list" }
  const toggle = { control: "config-boolean" as const, topic: "Tools & permissions" as const, heading: "Commands" as const, section: "synthetic", key: "enabled", defaultValue: true, value: true, label: "Synthetic switch", description: "A switch" }
  const inForce: PanelSettings = {
    ...nordSettings,
    providerSettings: [{ ...creditCap, value: 20 }],
    moduleSettings: [{ ...numberList, value: [3] }, { ...toggle, value: false }],
  }

  test("a provider setting", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, inForce, inForce)
    await fixture.actions.applySetting({ kind: "set-provider-setting", profileId: "default", setting: { ...creditCap, value: 10 }, value: 30 })
    assert.deepEqual(fixture.mutations, [{
      type: "config.mutate", target: { kind: "profile", profileId: "default" },
      setting: { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap", expected: { kind: "value", value: 20 }, desired: 30 },
    }])
    const switched = settingsActionsFixture({ kind: "committed", revision: 3 }, { ...inForce, profileId: "other" }, { ...inForce, profileId: "other" })
    await switched.actions.applySetting({ kind: "set-provider-setting", profileId: "default", setting: { ...creditCap, value: 10 }, value: 30 })
    assert.deepEqual(switched.mutations, [{
      type: "config.mutate", target: { kind: "profile", profileId: "default" },
      setting: { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap", expected: { kind: "value", value: 10 }, desired: 30 },
    }], "a field disposed by a profile switch still writes the profile it showed")
  })

  test("a module number list", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, inForce, inForce)
    await fixture.actions.applySetting({ kind: "set-module-number-list", setting: numberList, value: [4] })
    assert.deepEqual(fixture.mutations, [{ type: "config.mutate", setting: { id: "module", section: "synthetic", key: "steps", expected: { kind: "value", value: [3] }, desired: [4] } }])

    const original = { ...numberList, scope: "profile", profileId: "default" } as const
    const other = { ...inForce, profileId: "other", moduleSettings: [{ ...original, profileId: "other", value: [3] }] }
    const switched = settingsActionsFixture({ kind: "committed", revision: 3 }, other, other)
    await switched.actions.applySetting({ kind: "set-module-number-list", setting: original, value: [] })
    assert.deepEqual(switched.mutations, [{
      type: "config.mutate", target: { kind: "profile", profileId: "default" },
      setting: { id: "module", section: "synthetic", key: "steps", expected: { kind: "value", value: [1, 2] }, desired: [] },
    }])
  })

  test("a module switch, which writes nothing when the value in force is already the choice", async () => {
    const fixture = settingsActionsFixture({ kind: "committed", revision: 2 }, inForce, inForce)
    await fixture.actions.applySetting({ kind: "set-module-setting", setting: toggle, on: false })
    assert.deepEqual(fixture.mutations, [])
    await fixture.actions.applySetting({ kind: "set-module-setting", setting: { ...toggle, value: false }, on: true })
    assert.deepEqual(fixture.mutations, [{ type: "config.mutate", setting: { id: "module", section: "synthetic", key: "enabled", expected: { kind: "value", value: false }, desired: true } }])
  })
})

test("a header edit writes the list that it makes of the readings in force, and an edit that changes nothing writes nothing", async () => {
  const mutations: FrontendMutation[] = []
  const committed = async () => ({ kind: "committed" as const, revision: 1 })
  const dispatch = recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({ "config.mutate": committed }))
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
  const expected = { kind: "value", value: nordSettings.header }
  for (const action of [
    { kind: "change-header", change: { kind: "move", id: "time", before: "context" } },
    { kind: "change-header", change: { kind: "add", id: "time" } },
    { kind: "set-header-tabs", count: 2 },
    { kind: "set-header-tabs", count: 1 },
  ] as const) assert.deepEqual(await applyInlineSetting(connection, action, nord, undefined), { kind: "applied" })
  assert.deepEqual(mutations, [
    { type: "config.mutate", target: { kind: "project" }, setting: { id: "header", expected, desired: ["time", "context", "from-a-newer-build"] } },
    { type: "config.mutate", target: { kind: "project" }, setting: { id: "headerTabs", expected: { kind: "value", value: 1 }, desired: 2 } },
  ])
})

test("an edit of the built-in instructions keeps an id of a newer build, and one that changes nothing writes nothing", async () => {
  const mutations: FrontendMutation[] = []
  const dispatch = recordedDispatch((mutation) => { mutations.push(mutation) }, runtimeDispatch({ "config.mutate": async () => ({ kind: "committed" as const, revision: 1 }) }))
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch }
  for (const change of [
    { kind: "turn", id: "logging", on: false },
    { kind: "turn", id: "design", on: false },
    { kind: "all-on" },
  ] as const) assert.deepEqual(await applyInlineSetting(connection, { kind: "change-prompt-sections", change }, nord, undefined), { kind: "applied" })
  const written = (desired: readonly string[]) => ({ type: "config.mutate", setting: { id: "disabledPromptSections", expected: { kind: "value", value: nordSettings.disabledPromptSections }, desired } })
  assert.deepEqual(mutations, [written(["design", "from-a-newer-build", "logging"]), written(["from-a-newer-build"])])
})
