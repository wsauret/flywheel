import assert from "node:assert/strict"
import { test } from "node:test"
import { EMPTY_REMOTE_VIEW } from "../../../../../src/protocol/modules/remote.js"
import { settingCatalogRows } from "../../../../../tests/helpers/setting-catalog-rows.js"
import { countStateRequests } from "../../../../../tests/helpers/state-requests.js"
import { fakeClientHost } from "../../client-context-fixture.js"
import { remoteSettings } from "../../../modules/remote/menu.js"
import { loadStabilityFixture } from "../../../modules/workflows/stability-fixture-loader.js"
import { authView, provider } from "../../../test-support/session-connection-fixture.js"
import { nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"

const fixture = await loadStabilityFixture()

test("Settings opens by task, returns to the chosen topic and searches all topics by command or scope", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", { ids: ["subscription-usage"], views: {} })
  try {
    await mounted.ready()
    const [quick, all] = mounted.outline()
    assert.deepEqual(quick, ["Quick access", "Usage", "Authentication", "Available models"])
    assert.equal(all?.[0], "All settings")
    const auth = mounted.row("Authentication")
    assert.ok(auth)
    for (const label of ["Usage", "Authentication", "Available models"]) {
      assert.equal(mounted.rowMarks().get(label), "Default")
      mounted.open(label)
    }
    assert.deepEqual(mounted.surfaces, ["usage"])
    assert.deepEqual(mounted.sheets, ["providers", "provider-models"])
    assert.deepEqual(mounted.writes(), [])
    await mounted.renameProfile("Renamed")
    mounted.disable("subscription-usage")
    assert.equal(mounted.row("Authentication"), auth)
    assert.equal(mounted.rowMarks().get("Authentication"), "Renamed")
    assert.deepEqual(mounted.outline()[0], ["Quick access", "Authentication", "Available models"])
    const topics = mounted.rowLabels()
    assert.ok(topics.includes("Accounts & models"))
    assert.equal(mounted.title(), "Settings")
    mounted.open("Accounts & models")
    assert.equal(mounted.title(), "Accounts & models")
    assert.deepEqual(mounted.outline(), [
      ["Sign-in and models", "Authentication", "Models", "Available models"],
      ["Profiles", "Manage profiles", "Active profile", "Profile for this project"],
      ["Providers", "GitHub Copilot"],
    ])
    mounted.search("model")
    assert.equal(mounted.title(), "Settings")
    assert.equal(mounted.heading("Sign-in and models"), undefined)
    mounted.search("")
    assert.equal(mounted.title(), "Accounts & models")
    mounted.open("Back")
    mounted.open("Usage & costs")
    assert.deepEqual(mounted.rowLabels(), ["Copilot limit"])
    assert.equal(mounted.heading(""), undefined, "a short topic has no heading")
    mounted.open("Back")
    mounted.open("Accounts & models")
    mounted.open("Back")
    assert.deepEqual(mounted.rowLabels(), topics)
    assert.equal(mounted.row("Accounts & models")?.properties.focused, true)
    mounted.search("/Login")
    assert.deepEqual(mounted.rowLabels(), ["Authentication"])
    assert.equal(mounted.heading("Quick access"), undefined)
    assert.match(textContent(mounted.row("Authentication")!), /Accounts & models/)
    mounted.search("model")
    assert.equal(mounted.heading("Accounts & models"), undefined)
    for (const name of ["Models", "Available models"]) assert.match(textContent(mounted.row(name)!), /Accounts & models/)
    mounted.search("offered models")
    mounted.open("Available models")
    assert.deepEqual(mounted.sheets, ["providers", "provider-models", "provider-models"])
    mounted.search("tidewater")
    assert.deepEqual(mounted.rowLabels(), ["Header", "Auto-delete unused sessions", "Profile for this project", "Monitor PRs until"])
    mounted.search("no such setting")
    assert.match(mounted.text(), /No settings match/)
  } finally { mounted.dispose() }
})

test("Settings shows every catalog row, by its catalog name and in catalog order", async () => {
  const host = fakeClientHost({ capabilities: { remote: {
    deviceId: "phone",
    snapshot: () => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [] }),
    onChange: () => () => {}, pair: async () => {}, setLabel: async () => {}, select() {}, forget: async () => {},
    createProject: async (runtimeId) => ({ runtimeId, placementId: "created" }),
  } } })
  const menu = countStateRequests({ settings: remoteSettings })
  const mounted = fixture.mountModuleSheetIdentity("settings", { ids: ["remote"], views: { remote: EMPTY_REMOTE_VIEW } }, {
    host, modules: [{ id: "remote", menu: menu.reader }],
  })
  try {
    await mounted.ready()
    const catalog: readonly string[] = settingCatalogRows("browser").map((row) => row.label)
    const topics = mounted.outline().find(([name]) => name === "All settings")?.slice(1)
    mounted.search("/")
    const shown = mounted.rowLabels()
    assert.deepEqual(shown.filter((label) => catalog.includes(label)), catalog)
    assert.deepEqual(mounted.outline(), [
      ["Appearance & notifications", "Header", "Theme", "Compatible rendering", "Diff colors", "Font", "Reduce motion", "Session list preview", "Session list side", "Show build", "Show thinking", "Write syntax theme"],
      ["Sessions & storage", "Sessions", "Auto compact at", "Auto-delete unused sessions", "Idle compaction", "Project data"],
      ["Accounts & models", "Authentication", "Manage profiles", "Models", "Available models", "Active profile", "Profile for this project", "GitHub Copilot"],
      ["Usage & costs", "Copilot limit"],
      ["Agents & workflows", "Built-in instructions", "Monitor PRs until", "Subagents", "Workflow mode"],
      ["Tools & permissions", "Allow persistent processes", "Bash", "Restrict Bash writes", "Steps", "Web search", "Web search provider", "Exa web search"],
      ["Privacy & reporting", "Allow training routes", "Git AI attribution"],
      ["Remote devices", "Machines", "Remote access pairing", "Enable remote access"],
      ["Status & updates", "Status", "Automatic updates"],
      ["Presets & reset", "Capabilities preset", "Reset to defaults"],
    ])
    assert.deepEqual(topics, mounted.outline().map(section => section[0]))
    // One provider has an account switch and a limit belonging to the selected profile.
    for (const profile of ["Default", "Renamed"]) {
      await mounted.renameProfile(profile)
      const marks = mounted.rowMarks()
      const expected = { account: undefined, project: "tidewater", profile, chat: "New sessions" } as const
      for (const row of settingCatalogRows("browser")) assert.equal(marks.get(row.label), expected[row.scope], row.label)
      assert.equal(marks.get("Copilot limit"), profile)
      for (const label of ["GitHub Copilot", "Bash", "Steps"]) assert.equal(marks.get(label), undefined, label)
    }
    mounted.open("Manage profiles")
    assert.deepEqual(mounted.sheets, ["profiles"])
    mounted.open("Machines")
    mounted.open("Remote access pairing")
    assert.deepEqual(mounted.surfaces, ["runtimes", "remote"])
    assert.ok(menu.take().length > 0)
    for (let frame = 0; frame < 10; frame++) mounted.publishTranscript()
    assert.equal(menu.take().length, 0)
    const copilot = mounted.toggle("GitHub Copilot")
    assert.ok(copilot)
    for (const label of ["GitHub Copilot", "Exa web search"]) {
      assert.equal(mounted.toggle(label)?.properties["aria-label"], `${label}: Not connected`)
      assert.ok(mounted.text().includes(`${label}Not connected`))
    }
    assert.doesNotMatch(mounted.text(), /Serve models|Search with Exa/)
    const account = { instanceId: "one", identity: "One", accountCorrelationId: "opaque", source: "oauth", expired: false, displayLabel: "One" } as const
    const auth = authView([provider({ providerId: "copilot", displayName: "GitHub Copilot", kind: "subscription", source: "oauth", loginMethod: "device-code", accounts: [account] })])
    mounted.publishAuth(auth)
    assert.equal(copilot.properties["aria-label"], "GitHub Copilot: Connected")
    assert.match(mounted.text(), /GitHub CopilotConnected/)
    mounted.publishAuth({ ...auth, exhaustedAccountIds: [account.accountCorrelationId] })
    assert.equal(copilot.properties["aria-label"], "GitHub Copilot: Usage exhausted")
    const status = nodes(copilot.parent!.parent!).find(node => node.properties.class === "sheet-row-detail")
    assert.equal(status?.properties["data-tone"], "warning")
    mounted.disable("provider-github-copilot")
    assert.equal(mounted.toggle("GitHub Copilot"), copilot)
    assert.equal(copilot.properties["aria-label"], "GitHub Copilot")
    assert.match(mounted.text(), /GitHub CopilotServe models/)
    assert.ok(!mounted.rowLabels().includes("Copilot limit"))
    assert.ok(mounted.rowLabels().includes("GitHub Copilot"))
    mounted.disable("bash")
    assert.ok(!mounted.rowLabels().includes("Steps"))
    mounted.disable("remote")
    assert.ok(!mounted.rowLabels().includes("Machines"))
    assert.ok(!mounted.rowLabels().includes("Remote access pairing"))
    assert.ok(mounted.rowLabels().includes("Enable remote access"))
    for (const [query, label] of [["dark", "Theme"], ["/FONT", "Font"], ["/statusline", "Header"], ["borders", "Compatible rendering"]] as const) {
      mounted.search(query)
      assert.equal(mounted.rowLabels()[0], label)
    }
  } finally {
    mounted.dispose()
  }
})

test("module settings keep their topic, menu row, and typed draft across fresh client publishes", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", { ids: ["remote"], views: { remote: EMPTY_REMOTE_VIEW } })
  try {
    await mounted.ready()
    mounted.search("/")
    const group = mounted.group()
    const menu = mounted.row("Remote access pairing")
    assert.ok(group)
    assert.ok(menu)
    const models = mounted.row("Models")
    assert.ok(models)
    models.focus()
    for (const model of ["model-one", "model-two"]) {
      mounted.publishModel(model)
      assert.ok(mounted.row("Models") === models)
      assert.equal(models.properties.focused, true)
      assert.ok(mounted.text().includes(model))
    }
    await mounted.edit()
    const input = mounted.input()
    assert.ok(input)
    await mounted.refresh()
    assert.equal(mounted.group(), group)
    assert.equal(mounted.row("Remote access pairing"), menu)
    assert.equal(mounted.input(), input)
    assert.equal(input.properties.value, "1, 3, ")
    await mounted.changeValue()
    assert.equal(mounted.input(), input)
    assert.equal(input.properties.value, "1, 3, ")
    mounted.cancelEdit()
    assert.equal(mounted.field()?.properties["aria-label"], "Steps: 2, 4. Tap to change.")
  } finally {
    mounted.dispose()
  }
})

test("a configuration warning marks its visible topic until the problem clears", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", { ids: [], views: {} })
  try {
    await mounted.ready()
    mounted.publishProblems([{ settingId: "showThinking", message: "Invalid thinking setting" }])
    assert.match(mounted.text(), /Check settings/)
    mounted.publishProblems([])
    assert.doesNotMatch(mounted.text(), /Check settings/)
    mounted.search("/")
    const heading = mounted.heading("Appearance & notifications")
    assert.ok(heading)
    mounted.publishProblems([{ settingId: "showThinking", message: "Invalid thinking setting" }])
    assert.match(mounted.text(), /Invalid thinking setting/)
    assert.match(String(heading.properties.class), /tone-warn/)
    assert.equal(mounted.heading("Tools & permissions")?.properties.class, "sheet-section")
    mounted.publishProblems([])
    assert.equal(mounted.heading("Appearance & notifications"), heading)
    assert.equal(heading.properties.class, "sheet-section")
  } finally { mounted.dispose() }
})
