import type { RuntimeModulesView } from "../../../../../src/protocol/runtime/module-protocol-types.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"
import { readWorkspaceSettings } from "../../../client/session-settings.js"
import { configView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { PROJECT_DATA_COPY } from "../../../../../src/protocol/client/projects/project-data-copy.js"
import { settingSections } from "../../../../../src/protocol/settings/setting-catalog.js"
import { mixedPanelSettings } from "../../../../test-support/mixed-panel-settings.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("capability-preset-interaction-fixture.ts", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{
    name: "capability-preset-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
      builder.onLoad({ filter: /[\\/]client-context\.ts$/ }, () => ({
        contents: "export function useClient() { return Reflect.get(globalThis, '__flywheelCapabilityPresetTestClient') }", loader: "js",
      }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (!javascript) throw new Error("Preset fixture build produced no JavaScript")
const { mountCapabilityPreset, mountProfileChoices }: typeof import("./capability-preset-interaction-fixture.js") = await importBuiltModule(javascript)

test("a scope search reads the profile name on changes, not on unrelated frames", () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    let reads = 0
    mounted.publishSettings({ profile: { get displayName() { reads++; return "Personal" }, count: 1 } })
    mounted.search("Personal")
    assert.ok(mounted.switchNode("Git AI attribution"))
    reads = 0
    for (let index = 0; index < 10; index++) mounted.publishGitAiAttribution({ kind: "unavailable", reason: "command-not-found" })
    assert.equal(reads, 0)
    mounted.publishSettings({ profile: { displayName: "Work", count: 1 } })
    assert.equal(mounted.switchNode("Git AI attribution"), undefined)
  } finally { mounted.dispose() }
})

test("Settings keeps the catalog order and drops disabled module options, not their switches", async () => {
  const mounted = mountCapabilityPreset("settings")
  const { capabilities } = mixedPanelSettings()
  try {
    for (const enabled of [true, false]) {
      const modules = capabilities.modules.map(module => ({ ...module, effective: enabled }))
      const moduleIds = enabled ? capabilities.moduleIds : []
      const view = { ...capabilities, modules, moduleIds, capabilities: moduleIds }
      const workspace = await readWorkspaceSettings({ query: runtimeQuery({
        moduleSnapshot: async () => ({ snapshotPosition: 1, capabilities: view }),
        configSnapshot: async () => ({ snapshotPosition: 1, config: configView() }),
      }) })
      mounted.publishSettings({ ...workspace, ...workspace.forProfile({ id: "default", displayName: "Default", source: "default", availableProfiles: [] }) })
      const expected = settingSections("browser", modules).flatMap(section => section.entries.map(entry => entry.label))
      assert.deepEqual(mounted.rowLabels(), expected)
    }
  } finally { mounted.dispose() }
})

test("a profile list keeps its field on rename and saves its own draft on a switch", async () => {
  const steps = { control: "config-number-list", scope: "profile", section: "synthetic", key: "steps", min: 1, max: 9, defaultValue: [1], label: "Steps", description: "A list", topic: "Tools & permissions", heading: "Commands" } as const
  const capabilities: RuntimeModulesView = { ...modulesView(), modules: [{
    id: "bash", installed: true, effective: true, dependencies: [], configSettings: [steps],
    setting: { control: "binary", topic: steps.topic, heading: steps.heading, shortcutRank: 190, label: "Bash", description: "Shell" },
  }] }
  const config = configView({ profiles: {
    personal: { roles: {}, providers: {}, gitAiAttribution: false, allowTrainingRoutes: false, moduleSections: { synthetic: { steps: [] } } },
  } })
  const workspace = await readWorkspaceSettings({ query: runtimeQuery({
    moduleSnapshot: async () => ({ snapshotPosition: 1, capabilities }),
    configSnapshot: async () => ({ snapshotPosition: 1, config }),
  }) })
  const mounted = mountCapabilityPreset("settings")
  const show = (id: string, displayName: string) => mounted.publishSettings({
    ...workspace, ...workspace.forProfile({ id, displayName, source: "default", availableProfiles: [] }),
  })
  try {
    show("personal", "Personal")
    mounted.search("Steps Personal")
    const field = mounted.button("Off")
    assert.ok(field)
    mounted.search("Steps")
    mounted.edit("Off", "3", "leave-open")
    show("personal", "Home")
    assert.equal(mounted.button("Off"), field)
    mounted.publishSettings({ moduleSettings: [{ ...steps, profileId: "personal", value: [2] }] })
    assert.equal(mounted.button("2"), field)
    mounted.hold()
    show("other", "Other")
    await mounted.ready()
    const otherField = mounted.button("1")
    assert.ok(otherField)
    mounted.edit("1", "3", "enter")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, ["personal", "other"].map((profileId, index) => ({
      type: "config.mutate", target: { kind: "profile", profileId },
      setting: { id: "module", section: "synthetic", key: "steps", expected: { kind: "value", value: index ? [1] : [] }, desired: [3] },
    })))
    assert.equal(otherField.properties["aria-busy"], true)
    mounted.release()
    mounted.publishSettings({ moduleSettings: [{ ...steps, profileId: "other", value: [3] }] })
    await mounted.ready()
    assert.equal(mounted.button("3"), otherField)
    assert.equal(otherField.properties["aria-busy"], undefined)
    mounted.edit("3", "4", "leave-open")
    mounted.publishSettings({ moduleSettings: [{ ...steps, profileId: "other", value: [2] }] })
    mounted.search("missing")
    await mounted.ready()
    assert.deepEqual(mounted.mutations[2], {
      type: "config.mutate", target: { kind: "profile", profileId: "other" },
      setting: { id: "module", section: "synthetic", key: "steps", expected: { kind: "value", value: [3] }, desired: [4] },
    })
  } finally { mounted.release(); mounted.dispose() }
})

test("terminal rendering changes in place using the published expectation", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    mounted.search("Compatible rendering")
    const auto = mounted.button("Auto")
    assert.ok(auto)
    assert.equal(auto.properties["aria-checked"], true)
    mounted.choose("On")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{
      type: "config.mutate", setting: { id: "compatibleRendering", expected: { kind: "value", value: "auto" }, desired: "on" },
    }])
    const workspace = await readWorkspaceSettings({ query: runtimeQuery({
      moduleSnapshot: async () => ({ snapshotPosition: 2, capabilities: modulesView() }),
      configSnapshot: async () => ({ snapshotPosition: 2, config: configView({ theme: "azure", fontTipDismissed: true, compatibleRendering: "on" }) }),
    }) })
    assert.equal(workspace.theme, "azure")
    assert.equal(workspace.fontTipDismissed, true)
    mounted.publishSettings(workspace)
    assert.equal(mounted.button("Auto"), auto)
    assert.equal(mounted.button("On")?.properties["aria-checked"], true)
  } finally { mounted.dispose() }
})

test("Monitor PRs until changes only this project and keeps the selected button in place", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    mounted.search("Monitor PRs until")
    assert.equal(mounted.button("Green")?.properties["aria-checked"], true)
    const merged = mounted.button("Merged")
    mounted.choose("Merged")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{
      type: "config.mutate", target: { kind: "project" }, setting: { id: "monitorPrsUntil", expected: { kind: "value", value: "green" }, desired: "merged" },
    }])
    const workspace = await readWorkspaceSettings({ query: runtimeQuery({
      moduleSnapshot: async () => ({ snapshotPosition: 2, capabilities: modulesView() }),
      configSnapshot: async () => ({ snapshotPosition: 2, config: configView({ monitorPrsUntil: "merged" }) }),
    }) })
    mounted.publishSettings(workspace)
    assert.equal(mounted.button("Merged"), merged)
    assert.equal(merged?.properties["aria-checked"], true)
  } finally { mounted.dispose() }
})

test("project data moves to the Flywheel folder only after its question, with Cancel focused, and back at once", async () => {
  const mounted = mountCapabilityPreset("settings")
  const { places, confirmation } = PROJECT_DATA_COPY
  try {
    mounted.search("Project data")
    assert.equal(mounted.button(places["project-folder"])?.properties["aria-checked"], true)
    mounted.choose(places["flywheel-folder"])
    assert.equal(mounted.confirmations.length, 1)
    assert.equal(mounted.confirmations[0]?.title, confirmation.title)
    assert.equal(mounted.confirmations[0]?.detail, confirmation.detail)
    mounted.answerDefault()
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])

    mounted.choose(places["flywheel-folder"])
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{
      type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: "project-folder" }, desired: "flywheel-folder" },
    }])

    mounted.publishSettings({ projectData: "flywheel-folder" })
    mounted.choose(places["project-folder"])
    await mounted.ready()
    assert.equal(mounted.confirmations.length, 2)
    assert.deepEqual(mounted.mutations.at(-1), {
      type: "config.mutate", setting: { id: "projectData", expected: { kind: "value", value: "flywheel-folder" }, desired: "project-folder" },
    })
  } finally { mounted.dispose() }
})

test("Reset waits for all policies before confirmation and before writing", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    mounted.setUpdateReady(false)
    mounted.reset()
    assert.equal(mounted.confirmations.length, 0)
    assert.match(mounted.reports.at(-1) ?? "", /policies/i)
    mounted.setUpdateReady(true)
    mounted.reset()
    mounted.setUpdateReady(false)
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    assert.equal(mounted.reports.length, 2)
    assert.match(mounted.reports.at(-1) ?? "", /policies/i)
  } finally { mounted.dispose() }
})

test("Reset defaults to Cancel and applies only to the confirmed profile", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    mounted.reset()
    assert.match(String(mounted.confirmations[0]?.detail), /Default profile/)
    assert.match(String(mounted.confirmations[0]?.detail), /Full/)
    mounted.answerDefault()
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    mounted.reset()
    mounted.publishSettings({ profileId: "work", profile: { displayName: "Work", count: 2 } }, false)
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    assert.match(mounted.reports.at(-1) ?? "", /profile changed/i)
    mounted.reset()
    mounted.publishSettings({ profileId: "work", profile: { displayName: "Work", count: 2 } })
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    assert.match(mounted.reports.at(-1) ?? "", /profile changed/i)
    mounted.reset()
    assert.match(String(mounted.confirmations.at(-1)?.detail), /Work profile/)
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations[0], { type: "config.reset", profileId: "work" })
    assert.equal(mounted.mutations.length, 4)
  } finally { mounted.dispose() }
})

test("long choices open without writing, preserve focus on refresh, and pick an exact value", () => {
  const mounted = mountProfileChoices()
  try {
    const trigger = mounted.trigger()
    assert.ok(trigger, "the profile choices need a disclosure")
    assert.equal(trigger.properties["aria-expanded"], false)
    const open = trigger.properties.onClick
    assert.ok(typeof open === "function")
    open()
    const work = mounted.option("work")
    assert.ok(work)
    work.focus()
    mounted.publish("bench")
    assert.equal(mounted.trigger(), trigger)
    assert.equal(trigger.properties["aria-expanded"], true)
    assert.equal(mounted.option("work"), work)
    assert.equal(work.properties.focused, true)
    assert.ok(mounted.option("Current bench"))
    assert.deepEqual(mounted.writes, [])
    const choose = work.properties.onClick
    assert.ok(typeof choose === "function")
    choose()
    assert.deepEqual(mounted.writes, ["work"])
    assert.equal(trigger.properties["aria-expanded"], false)
    assert.equal(trigger.properties.focused, true)
  } finally { mounted.dispose() }
})

test("capabilities turns a provider module on with one mutation and no confirmation", async () => {
  const mounted = mountCapabilityPreset("capabilities")
  const id = "provider-claude-agent-sdk"
  const label = "Anthropic Subscription"
  try {
    mounted.publish({
      capabilities: [], moduleIds: [], descriptorIdentity: "provider-off", warnings: [],
      requireWorkflowConfirmation: true, workflowsMode: "off",
      persistentProcesses: { persisted: false, effective: false, forcedByCli: false },
      modules: [{
        id, installed: true, effective: false, dependencies: [],
        setting: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label, description: "Serve Claude models through the Claude login" },
      }],
    })
    mounted.toggle(label)
    await mounted.ready()
    assert.equal(mounted.confirmations.length, 0)
    assert.deepEqual(mounted.mutations, [{ type: "settings.set_module", moduleId: id, expected: false, enabled: true }])
  } finally { mounted.dispose() }
})

test("settings turns a module with a turn-on warning on only after the shared confirm, with Cancel focused, and off at once", async () => {
  const mounted = mountCapabilityPreset("settings")
  const id = "provider-google-antigravity"
  const label = "Google Antigravity"
  const turnOnWarning = "Use only an account you can afford to lose."
  const view = (on: boolean, descriptorIdentity: string): RuntimeModulesView => ({
    capabilities: [], moduleIds: on ? [id] : [], descriptorIdentity, warnings: [],
    requireWorkflowConfirmation: true, workflowsMode: "off",
    persistentProcesses: { persisted: false, effective: false, forcedByCli: false },
    modules: [{ id, installed: true, effective: on, dependencies: [], setting: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label, description: "Gemini", turnOnWarning } }],
  })
  try {
    mounted.publish(view(false, "off"))
    mounted.toggle(label)
    await mounted.ready()
    assert.equal(mounted.confirmations.length, 1)
    assert.equal(mounted.confirmations[0]?.detail, turnOnWarning)
    assert.equal(mounted.confirmations[0]?.destructive, true)
    assert.deepEqual(mounted.mutations, [])
    mounted.answerDefault()
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])

    mounted.toggle(label)
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{ type: "settings.set_module", moduleId: id, expected: false, enabled: true }])

    // Turning it off asks nothing.
    mounted.publish(view(true, "on"))
    mounted.toggle(label)
    await mounted.ready()
    assert.equal(mounted.confirmations.length, 2)
    assert.throws(() => { mounted.answer(true) }, /No confirmation to answer/)
    assert.deepEqual(mounted.mutations.at(-1), { type: "settings.set_module", moduleId: id, expected: true, enabled: false })
  } finally { mounted.dispose() }
})

test("capabilities cancels Minimal, then submits the captured expectation once despite a newer snapshot", async () => {
  const mounted = mountCapabilityPreset("capabilities")
  try {
    await mounted.ready()
    assert.equal(mounted.mutations.length, 0)
    assert.ok(mounted.checkedChoices().includes("Custom"))
    mounted.choose("Minimal")
    await mounted.ready()
    assert.equal(mounted.mutations.length, 0)
    assert.equal(mounted.confirmations.length, 1)
    assert.match(mounted.confirmations[0]?.detail ?? "", /all model providers.*credentials are kept/i)
    mounted.answerDefault()
    await mounted.ready()
    assert.equal(mounted.mutations.length, 0)

    mounted.choose("Minimal")
    await mounted.ready()
    const queries = mounted.queries()
    mounted.replace()
    mounted.refuse()
    mounted.answer(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{
      type: "settings.set_modules", preset: "minimal",
      expected: { moduleIds: mounted.initialModuleIds, requireWorkflowConfirmation: false, descriptorIdentity: "before" },
    }])
    // Neither sheet reads on its own: the newer selection arrives as the
    // session's module patch.
    assert.equal(mounted.queries(), queries)
    assert.deepEqual(mounted.reports, ["selection changed"])
  } finally { mounted.dispose() }
})

test("settings applies an explicit Full choice without confirmation", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    await mounted.ready()
    const full = mounted.button("Full")
    assert.ok(full)
    full.focus()
    mounted.publishSettings({ capabilityPreset: "full" })
    assert.equal(mounted.button("Full"), full)
    assert.equal(full.properties["aria-checked"], true)
    mounted.publishSettings({ capabilityPreset: "custom" })
    assert.equal(mounted.button("Full"), full)
    mounted.choose("Full")
    await mounted.ready()
    assert.equal(mounted.confirmations.length, 0)
    assert.deepEqual(mounted.mutations, [{
      type: "settings.set_modules", preset: "full",
      expected: { moduleIds: mounted.initialModuleIds, requireWorkflowConfirmation: false, descriptorIdentity: "before" },
    }])
  } finally { mounted.dispose() }
})

test("settings writes the workflow mode through the settings path, marks only the chosen option, and orders a second write after it", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    await mounted.ready()
    mounted.search("Workflow mode")
    mounted.hold()
    mounted.choose("On")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{ type: "settings.set_workflow_mode", expected: "off", mode: "on" }])
    assert.deepEqual(mounted.busyChoices(), ["On"])
    // The command panel cycles the same setting while the write runs. It
    // waits for that write rather than racing it with a stale expectation.
    mounted.cycleWorkflowMode()
    await mounted.ready()
    assert.equal(mounted.mutations.length, 1)
    mounted.release()
    await mounted.ready()
    mounted.release()
    await mounted.ready()
    assert.equal(mounted.mutations.length, 2)
    assert.deepEqual(mounted.busyChoices(), [])
  } finally { mounted.dispose() }
})

test("capabilities writes a choice back to the shown workflow mode while a write to another one runs", async () => {
  const mounted = mountCapabilityPreset("capabilities")
  try {
    await mounted.ready()
    mounted.hold()
    mounted.choose("On")
    // The row still shows Off, because the write of On has not landed. A
    // tap on Off is the person's latest choice, not a tap on the value in
    // force, so it runs after the write of On.
    mounted.choose("Off")
    await mounted.ready()
    assert.equal(mounted.mutations.length, 1)
    mounted.release()
    await mounted.ready()
    mounted.release()
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [
      { type: "settings.set_workflow_mode", expected: "off", mode: "on" },
      { type: "settings.set_workflow_mode", expected: "on", mode: "off" },
    ])
  } finally { mounted.dispose() }
})

test("automatic chat deletion accepts the displayed singular days and Off through the settings field", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    await mounted.ready()
    mounted.edit("Off", "1 day", "enter")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{
      type: "config.mutate",
      target: { kind: "project" },
      setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 0 }, desired: 1 },
    }])
    mounted.publishSettings({ autoDeleteSessionDays: 1 })
    assert.ok(mounted.button("1 day"))
    mounted.edit("1 day", "Off", "enter")
    await mounted.ready()
    assert.deepEqual(mounted.mutations.at(-1), {
      type: "config.mutate",
      target: { kind: "project" },
      setting: { id: "autoDeleteSessionDays", expected: { kind: "value", value: 1 }, desired: 0 },
    })
  } finally { mounted.dispose() }
})

test("Escape and Enter commit once despite blur, and only a typed reversal queues behind the pending write", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    await mounted.ready()
    mounted.edit("50,000", "70,000", "escape")
    await mounted.ready()
    assert.equal(mounted.mutations.length, 1)
    mounted.publishSettings({ compactionThreshold: 70_000 })
    mounted.hold()
    mounted.edit("70,000", "60,000", "enter")
    await mounted.ready()
    mounted.edit("70,000", undefined, "blur")
    mounted.edit("70,000", "70,000", "enter")
    await mounted.ready()
    assert.equal(mounted.mutations.length, 2)
    mounted.release()
    await mounted.ready()
    const thresholds = mounted.mutations.map((mutation) => mutation.type === "config.mutate" ? [mutation.setting.expected, mutation.setting.desired] : mutation.type)
    assert.deepEqual(thresholds, [
      [{ kind: "value", value: 50_000 }, 70_000],
      [{ kind: "value", value: 70_000 }, 60_000],
      [{ kind: "value", value: 60_000 }, 70_000],
    ])
  } finally { mounted.release(); mounted.dispose() }
})

test("capabilities repaints a change another client made without a read of its own, and states a selection error once", async () => {
  const mounted = mountCapabilityPreset("capabilities")
  try {
    await mounted.ready()
    const view = (skills: boolean, error?: string): RuntimeModulesView => ({
      capabilities: skills ? ["bash", "skills"] : ["bash"], moduleIds: skills ? ["bash", "skills"] : ["bash"], descriptorIdentity: "patched",
      modules: [
        { id: "workflows", installed: true, effective: false, dependencies: ["skills"], setting: { control: "workflow-mode", topic: "Agents & workflows", heading: "Delegation", label: "Workflows", description: "Run workflows" } },
        { id: "bash", installed: true, effective: true, dependencies: [], setting: { control: "binary", topic: "Tools & permissions", heading: "Commands", shortcutRank: 190, label: "Bash", description: "Run shell commands" } },
        { id: "skills", installed: true, effective: skills, dependencies: [], setting: { control: "binary", topic: "Agents & workflows", heading: "Memory and skills", shortcutRank: 160, label: "Skills", description: "Use skills" } },
      ],
      warnings: error === undefined ? [] : [error], requireWorkflowConfirmation: false, workflowsMode: "ask",
      persistentProcesses: { persisted: false, effective: false, forcedByCli: false },
      ...(error === undefined ? {} : { error }),
    })
    const queries = mounted.queries()
    mounted.publish(view(true))
    assert.deepEqual(mounted.headings(), ["Agents & workflows", "Tools & permissions", "Presets & reset"])
    const topic = mounted.heading("Agents & workflows")
    const toggle = mounted.switchNode("Skills")
    assert.deepEqual(mounted.switches(), [{ label: "Skills", on: true, disabled: false }, { label: "Bash", on: true, disabled: false }])
    const mode = mounted.button("Ask first")
    assert.ok(mode)
    mounted.publish(view(false))
    assert.equal(mounted.button("Ask first"), mode)
    assert.equal(mode.properties.disabled, true)
    assert.deepEqual(mounted.problems(), ["Enable Skills first"])
    mounted.cycleWorkflowMode()
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    assert.match(mounted.reports.at(-1) ?? "", /Enable Skills first/)
    assert.equal(mounted.heading("Agents & workflows"), topic)
    assert.equal(mounted.switchNode("Skills"), toggle)
    assert.deepEqual(mounted.switches(), [{ label: "Skills", on: false, disabled: false }, { label: "Bash", on: true, disabled: false }])
    mounted.publish(view(true, "disabled_modules names an unknown module: bogus"))
    assert.deepEqual(mounted.problems(), ["disabled_modules names an unknown module: bogus"])
    assert.equal(mode.properties.disabled, true)
    assert.notEqual(mounted.button("Full")?.properties.disabled, true)
    assert.ok(mounted.switches().every((entry) => entry.disabled))
    assert.equal(mounted.queries(), queries)
  } finally { mounted.dispose() }
})

test("settings states what a switch cannot show: an adjusted value and an attribution that cannot record", async () => {
  const mounted = mountCapabilityPreset("settings")
  try {
    await mounted.ready()
    assert.deepEqual(mounted.problems(), [])
    mounted.publishSettings({ problems: [{ settingId: "idleCompaction", message: "Flywheel adjusted this value to one it accepts." }] })
    assert.deepEqual(mounted.problems(), ["Flywheel adjusted this value to one it accepts."])
    mounted.publishSettings({ problems: [], gitAiAttribution: true })
    mounted.publishGitAiAttribution({ kind: "unavailable", reason: "command-not-found" })
    assert.deepEqual(mounted.problems(), ["Git AI attribution is unavailable because git-ai is not installed"])
    mounted.publishSettings({ gitAiAttribution: false })
    assert.deepEqual(mounted.problems(), [])
  } finally { mounted.dispose() }
})
