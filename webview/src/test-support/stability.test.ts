import { currentHeld } from "../../../tests/helpers/current-held.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { loadSemanticRows } from "./rows/semantic-rows-loader-fixture.js"
import { loadStabilityFixture } from "../modules/workflows/stability-fixture-loader.js"
import { fakePanelSettings } from "../app/client-context-fixture.js"
import { textContent } from "./render-ownership-host-fixture.js"
import { authView } from "./session-connection-fixture.js"
import { EMPTY_REMOTE_VIEW } from "../../../src/protocol/modules/remote.js"

const fixture = await loadStabilityFixture()
const semantic = await loadSemanticRows()

for (const inline of [true, false]) {
  test(`an agent of the ${inline ? "inline" : "full-size"} card that starts, or runs again, keeps its model until its session answers`, async () => {
    const mounted = fixture.mountWorkflowIdentity(inline)
    /** The models that the phase and its agents name, in no order, because the inline card lists a running agent first. */
    const models = () => [mounted.row(), ...mounted.cells()].flatMap(node => /(?:worker|pending)-model (?:low|high)/.exec(textContent(node!)) ?? []).toSorted()
    try {
      await mounted.attempt()
      const waiting = models()
      assert.deepEqual(waiting, ["pending-model low", "worker-model high"])
      const labels = mounted.modelNodes()
      await mounted.attempt("late")
      assert.deepEqual(models(), waiting, "a start must not blank the model")
      await mounted.answerRoles("late")
      const started = models()
      assert.deepEqual(started, ["worker-model high"])
      await mounted.attempt("later")
      assert.deepEqual(models(), started, "a new attempt must not blank the model")
      await mounted.answerRoles("later")
      assert.deepEqual(models(), started)
      assert.ok(labels.every(node => mounted.modelNodes().includes(node)))
    } finally { mounted.dispose() }
  })

  test(`the ${inline ? "inline" : "full-size"} card keeps its nodes through model edits, refresh and ${inline ? "attention reordering" : "completion"}`, async () => {
    const mounted = fixture.mountWorkflowIdentity(inline)
    try {
      assert.match(mounted.text(), /worker-model high/)
      assert.doesNotMatch(mounted.text(), /wrong-chat/)
      const headings = mounted.headings()
      assert.deepEqual(headings.map(textContent), ["find"])
      assert.equal(headings[0]?.tag, "div")
      const labels = mounted.modelNodes()
      assert.ok(labels.length > 0)
      const phase = mounted.row()
      const cells = mounted.cells()
      assert.ok(phase)
      assert.equal(phase.properties["data-section"], "find")
      assert.equal(cells.length, 2)
      assert.match(textContent(phase), /worker-model highcloud/)
      assert.doesNotMatch(textContent(cells[0]!), /cloud/)
      mounted.mixPlacement()
      assert.doesNotMatch(textContent(phase), /cloud/)
      assert.match(textContent(cells[0]!), /cloud/)
      assert.doesNotMatch(textContent(cells[1]!), /cloud/)
      assert.doesNotMatch(textContent(cells[0]!), /worker-model/)
      mounted.changeModel()
      assert.doesNotMatch(textContent(phase), /worker-model/)
      assert.match(textContent(cells[0]!), /worker-model medium/)
      assert.match(textContent(cells[1]!), /worker-model high/)
      assert.ok(labels.every(node => mounted.modelNodes().includes(node)))
      await mounted.refresh()
      assert.ok(labels.every(node => mounted.modelNodes().includes(node)))
      assert.equal(mounted.headings()[0], headings[0])
      assert.equal(mounted.row(), phase)
      assert.equal(mounted.cells()[0], cells[0])
      if (inline) {
        const [first, second] = cells
        assert.ok(first && second)
        first.focus()
        await mounted.attention("leaf-2")
        assert.equal(mounted.cells()[0], second)
        assert.equal(mounted.cells()[1], first)
        assert.equal(first.ownerDocument.activeElement, first)
        assert.match(String(second.properties.class), /state-failed/)
        await mounted.attention("leaf")
        assert.equal(mounted.cells()[0], first)
        assert.equal(mounted.cells()[1], second)
        assert.equal(first.ownerDocument.activeElement, first)
        assert.match(String(first.properties.class), /state-failed/)
      } else {
        await mounted.completeCell()
        assert.equal(mounted.cells()[0], cells[0])
        assert.match(String(cells[0]?.properties.class), /^workflow-card-agent state-done/)
      }
    } finally { mounted.dispose() }
  })
}

test("intro module actions retain their node and focus while visible counts update", () => {
  const initial = { modules: { papercuts: { undisposedCount: 25 } }, settings: fakePanelSettings({ moduleIds: ["papercuts"] }) }
  const mounted = semantic.mountSemanticRows("intro", initial)
  try {
    const action = mounted.button("/papercuts")
    assert.ok(action)
    action.focus()
    mounted.publish(structuredClone(initial))
    assert.equal(mounted.button("/papercuts"), action)
    mounted.publish({ ...initial, modules: { papercuts: { undisposedCount: 30 } } })
    assert.equal(mounted.button("/papercuts"), action)
    assert.equal(action.ownerDocument.activeElement, action)
    assert.match(mounted.text(), /30 logged/)
    mounted.publish({ ...initial, projectRoot: "/scratch/example", branch: "feature", panelSettings: currentHeld(fakePanelSettings({ profile: { displayName: "Personal", count: 2 } })) })
    assert.equal(mounted.button("/papercuts"), action)
    assert.doesNotMatch(mounted.text(), /example|feature/)
    assert.match(mounted.text(), /Personal/)
    const profile = mounted.button("/profile")
    assert.ok(profile)
    const click = profile.properties.onClick
    if (typeof click === "function") click()
    assert.deepEqual(mounted.calls(), [["profiles", { kind: "pick-profile" }]])
  } finally { mounted.dispose() }
})

test("provider setup retains its focused button and reads the latest provider detail", () => {
  const initial = { providers: [{ id: "copilot", displayName: "Copilot", connected: false, expired: false, source: "unconfigured" as const, loginMethod: "device-code" as const }] }
  const mounted = semantic.mountSemanticRows("providers", initial)
  try {
    const button = mounted.button("Copilot")
    assert.ok(button)
    button.focus()
    mounted.publish(structuredClone(initial))
    assert.equal(mounted.button("Copilot"), button)
    mounted.publish({ providers: [{ ...initial.providers[0]!, displayName: "Current provider", source: "invalid" }] })
    assert.equal(mounted.button("Current provider"), button)
    assert.equal(button.ownerDocument.activeElement, button)
    assert.match(mounted.text(), /Needs attention.*credential rejected/)
    mounted.publish({ providers: [{ ...initial.providers[0]!, source: "oauth", expired: true }] })
    assert.match(mounted.text(), /Expired.*sign in again/)
    assert.equal(mounted.button("Copilot"), button)
    const click = button.properties.onClick
    if (typeof click === "function") click()
    assert.deepEqual(mounted.calls(), [["providers", { kind: "connect-provider", providerId: "copilot" }]])
  } finally { mounted.dispose() }
})

test("Commands keeps built-in rows in menu order, shows only the matching alias and filters the updated catalog", () => {
  const builtInCommands = [
    { id: "fork", title: "Fork session", description: "Fork", aliases: [] },
    { id: "available", title: "Available models", description: "Choose models", aliases: [], opens: "provider-models" },
    { id: "auth", title: "Authentication", description: "Sign in", aliases: ["login"], opens: "settings", target: { kind: "place" as const, place: "authentication" as const }, menu: { group: "top" as const, rank: 50 } },
    { id: "new", title: "New session", description: "Start a session", aliases: [], opens: "new-chat", menu: { group: "chat" as const, rank: 100 } },
    { id: "shortcuts", title: "Keyboard shortcuts", description: "Chords", aliases: [], opens: "keyboard-shortcuts", menu: { group: "top" as const, rank: 200 } },
    { id: "status", title: "Status", description: "Status", aliases: [], opens: "status", menu: { group: "top" as const, rank: 100 } },
  ]
  const initial = { builtInCommands }
  const mounted = semantic.mountSemanticRows("commands", initial)
  try {
    const text = mounted.text()
    const sections = ["Common", "Session", "More"].map((title) => text.indexOf(title))
    assert.ok(sections.every((index, at) => index >= 0 && index > (sections[at - 1] ?? -1)), text)
    const order = ["/status", "/shortcuts", "/new", "/fork"].map((name) => text.indexOf(name))
    assert.deepEqual(order, order.toSorted((a, b) => a - b))
    assert.ok(order.every((index) => index >= 0), text)
    assert.doesNotMatch(text, /uses|Authentication|\/login/)
    assert.match(text, /\/authSign in/)
    const field = () => mounted.elements().find(node => node.properties["aria-label"] === "Search commands")
    const input = field()
    const button = mounted.button("/available")
    assert.ok(input && button)
    button.focus()
    mounted.publish(structuredClone(initial))
    assert.equal(mounted.button("/available"), button)
    mounted.publish({ ...initial, builtInCommands: builtInCommands.map(command => command.id === "available" ? { ...command, description: "Current description" } : command) })
    assert.equal(mounted.button("/available"), button)
    assert.equal(field(), input)
    assert.match(mounted.text(), /Current description/)
    const click = button.properties.onClick
    assert.ok(typeof click === "function")
    click()
    assert.deepEqual(mounted.calls(), ["/available "])
    const search = input.properties.onInput
    assert.ok(typeof search === "function")
    for (const [value, token] of [
      ["/LoGin", "/auth"], ["credentials", "/auth"], ["Available models", "/available"], ["/AVAILABLE", "/available"],
    ] as const) {
      search({ currentTarget: { value } })
      assert.ok(mounted.button(token), value)
      assert.equal(mounted.text().includes("also /login"), value === "/LoGin")
      assert.equal(mounted.button("/fork"), undefined)
    }
  } finally { mounted.dispose() }
})

test("profile rename and deletion keep the focused profile and selected successor across updates", async () => {
  const status = { snapshotPosition: 1, auth: { ...authView([]), profile: { id: "one", displayName: "One", source: "default" as const, availableProfiles: [{ id: "one", displayName: "One" }, { id: "two", displayName: "Two" }] } } }
  const frame = (authStatus: typeof status) => ({ authStatus: currentHeld(authStatus) })
  const mounted = semantic.mountSemanticRows("profiles", frame(status), { queries: { authProfileDeletionPreview: ({ id }) => ({ kind: "choose", source: { id, displayName: "Two" }, candidates: [{ id: "one", displayName: "One" }, { id: "three", displayName: "Successor" }] }) }, mutations: { "auth.profile.rename": ({ id, displayName }) => ({ id, displayName }), "auth.profile.delete": ({ id }) => ({ id }) } })
  try {
    const row = mounted.button("Two")
    assert.ok(row)
    row.focus()
    const next = structuredClone(status)
    next.auth.profile.availableProfiles[1]!.displayName = "Renamed"
    mounted.publish(frame(next))
    assert.equal(mounted.button("Renamed"), row)
    assert.equal(row.ownerDocument.activeElement, row)
    const click = row.properties.onClick
    if (typeof click === "function") click()
    await Promise.resolve()
    const input = mounted.elements().find(node => node.tag === "input" && node.properties["aria-label"] === "Profile name")
    assert.ok(input)
    const type = input.properties.onInput
    const blur = input.properties.onBlur
    if (typeof type === "function") type({ currentTarget: { value: "Updated" } })
    if (typeof blur === "function") blur()
    assert.deepEqual(mounted.calls(), [{ type: "auth.profile.rename", scope: { kind: "defaults" }, id: "two", displayName: "Updated" }])
    const deleteMode = mounted.button("Delete a profile")?.properties.onClick
    assert.equal(typeof deleteMode, "function")
    if (typeof deleteMode === "function") deleteMode()
    const deleting = mounted.button("Renamed")
    assert.ok(deleting)
    deleting.focus()
    const latest = structuredClone(next)
    latest.auth.profile.availableProfiles[1]!.displayName = "Latest name"
    mounted.publish(frame(latest))
    assert.equal(mounted.button("Latest name"), deleting)
    assert.equal(deleting.ownerDocument.activeElement, deleting)
    const remove = deleting.properties.onClick
    assert.equal(typeof remove, "function")
    if (typeof remove === "function") remove()
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    const successor = mounted.elements().find(node => node.tag === "select")
    const option = mounted.elements().find(node => node.tag === "option" && node.properties.value === "three")
    assert.ok(successor && option)
    successor.focus()
    const choose = successor.properties.onChange
    assert.equal(typeof choose, "function")
    if (typeof choose === "function") choose({ currentTarget: { value: "three" } })
    mounted.publish(frame(structuredClone(latest)))
    assert.ok(mounted.elements().includes(option))
    assert.ok(mounted.elements().includes(successor))
    assert.equal(successor.properties.value, "three")
    assert.equal(successor.ownerDocument.activeElement, successor)
    const confirm = mounted.button("Delete")?.properties.onClick
    assert.equal(typeof confirm, "function")
    if (typeof confirm === "function") confirm()
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    assert.deepEqual(mounted.calls().at(-1), { type: "auth.profile.delete", scope: { kind: "defaults" }, id: "two", successorId: "three" })
    assert.ok(mounted.button("New profile"))
  } finally { mounted.dispose() }
})

test("QuestionPanel draft ownership follows toolUseId", async () => {
  const mounted = fixture.mountQuestionOwnership()
  try {
    mounted.type("draft")
    assert.equal(mounted.answerDisabled(), false)
    await mounted.refresh()
    assert.equal(mounted.answerDisabled(), false)
    await mounted.replace("question-b")
    assert.equal(mounted.answerDisabled(), true)
  } finally {
    mounted.dispose()
  }
})

test("module counts keep DOM identity across equal client publishes and update in place", async () => {
  const mounted = fixture.mountCountIdentity("development")
  try {
    const before = mounted.row()
    assert.ok(before)
    await mounted.refresh()
    assert.equal(mounted.row(), before)
    await mounted.refresh(4)
    assert.equal(mounted.row(), before)
    assert.equal(textContent(before), "4 Benches")
    before.click()
    assert.deepEqual(mounted.opened, ["bench-board"])
  } finally {
    mounted.dispose()
  }
})

/** Remote contributes a Settings row and MCP a status row. */
const sheetModules = { ids: ["remote", "mcp"] as const, views: { mcp: { servers: [], claudeAiConnectors: false }, remote: EMPTY_REMOTE_VIEW } }

test("provider numeric drafts belong to a profile and survive that profile's reread", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", sheetModules)
  try {
    mounted.open("Usage & costs")
    mounted.editProvider()
    await mounted.ready()
    const input = mounted.providerInput()
    assert.ok(input)
    const type = input.properties.onInput
    if (typeof type === "function") type({ currentTarget: { value: "125" } })
    await mounted.refresh()
    mounted.providerValue(200)
    assert.equal(mounted.providerInput(), input)
    assert.equal(input.properties.value, "125")
    assert.equal(input.properties.focused, true)
    const cancel = input.properties.onKeyDown
    if (typeof cancel === "function") cancel({ key: "Escape", preventDefault() {}, stopPropagation() {} })
    assert.deepEqual(mounted.writes(), [{ kind: "set-provider-setting", profileId: "default", setting: { providerId: "copilot", key: "limit", label: "Copilot limit", description: "Usage limit", min: 0, max: 1000, off: 0, value: 200 }, value: 125 }])
    await mounted.ready()
    mounted.editProvider()
    const oldInput = mounted.providerInput()
    assert.ok(oldInput)
    const change = oldInput.properties.onInput
    if (typeof change === "function") change({ currentTarget: { value: "300" } })
    mounted.providerValue(400, "other")
    assert.equal(mounted.providerInput(), undefined)
    const blur = oldInput.properties.onBlur
    if (typeof blur === "function") blur()
    assert.equal(mounted.writes().length, 2, "leaving the profile commits its pending edit once")
    const left = mounted.writes()[1]
    assert.ok(left?.kind === "set-provider-setting")
    assert.equal(left.profileId, "default")
    assert.equal(left.setting.value, 200, "the draft must use the old profile's expectation")
  } finally { mounted.dispose() }
})

test("invalid Enter keeps the draft to fix, while leaving restores the saved value with a reason", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", sheetModules)
  try {
    mounted.open("Usage & costs")
    for (const finish of ["Escape", "blur", "Tab"] as const) {
      mounted.editProvider()
      await mounted.ready()
      const input = mounted.providerInput()
      assert.ok(input)
      const type = input.properties.onInput
      const handler = input.properties[finish === "blur" ? "onBlur" : "onKeyDown"]
      assert.equal(typeof type, "function")
      assert.equal(typeof handler, "function")
      if (typeof type === "function") type({ currentTarget: { value: "-1" } })
      const key = input.properties.onKeyDown
      if (typeof key === "function") key({ key: "Enter", preventDefault() {}, stopPropagation() {} })
      assert.equal(mounted.providerInput(), input)
      assert.equal(input.properties.value, "-1")
      assert.equal(input.properties["aria-invalid"], true)
      assert.match(mounted.text(), /whole number/)
      if (typeof handler === "function") handler({ key: finish, preventDefault() {}, stopPropagation() {} })
      if (finish === "Tab") {
        const blur = input.properties.onBlur
        if (typeof blur === "function") blur()
      }
      assert.equal(mounted.providerInput(), undefined)
      assert.deepEqual(mounted.writes(), [])
      assert.match(mounted.text(), /whole number/)
      assert.match(String(mounted.providerField()?.properties["aria-label"]), /100/)
    }
    mounted.editProvider()
    await mounted.ready()
    const changed = mounted.providerInput()?.properties.onInput
    if (typeof changed === "function") changed({ currentTarget: { value: "250" } })
  } finally { mounted.dispose() }
  assert.equal(mounted.writes().length, 1)
})

test("module status rows keep DOM identity across equal client publishes", async () => {
  const mounted = fixture.mountModuleSheetIdentity("status", sheetModules)
  try {
    await mounted.ready()
    const row = mounted.row("MCP servers")
    assert.ok(row)
    await mounted.refresh()
    assert.equal(mounted.row("MCP servers"), row)
  } finally {
    mounted.dispose()
  }
})

test("workflow header publications do not read or poll a second transcript", async () => {
  const mounted = fixture.mountWorkflowAgent()
  try {
    await mounted.ready()
    assert.equal(mounted.queries(), 0)
    assert.match(mounted.text(), /Map Run/)
    await mounted.publish()
    assert.equal(mounted.queries(), 0)
    assert.equal(mounted.refreshes(), 0)
    assert.equal(mounted.clocks(), 1)
    assert.match(mounted.text(), /Map Run/)
    await mounted.step()
    assert.equal(mounted.refreshes(), 0)
    await mounted.runRefreshes()
    assert.equal(mounted.queries(), 0)
    assert.match(mounted.text(), /Map Run/)
  } finally {
    mounted.dispose()
  }
})

test("the pane mounts lazily once and keeps its resident state through takeover", async () => {
  const mounted = fixture.mountPersistentPane()
  try {
    assert.equal(mounted.mounts(), 0)
    assert.equal(mounted.resident(), undefined)

    await mounted.activate()
    const resident = mounted.resident()
    assert.ok(resident)
    assert.equal(mounted.mounts(), 1)
    mounted.edit()
    assert.match(mounted.text(), /draft-1/)

    await mounted.takeOver()
    assert.equal(mounted.resident(), resident)
    assert.equal(mounted.inert(), true)
    assert.match(mounted.text(), /draft-1/)
    assert.equal(mounted.mounts(), 1)

    await mounted.activate()
    assert.equal(mounted.resident(), resident)
    assert.match(mounted.text(), /draft-1/)
    assert.equal(mounted.mounts(), 1)
  } finally {
    mounted.dispose()
  }
})

test("session notices keep DOM identity across equal frame replacements", async () => {
  const mounted = fixture.mountNoticeIdentity()
  try {
    const before = mounted.row()
    assert.ok(before)
    await mounted.refresh()
    assert.equal(mounted.row(), before)
  } finally {
    mounted.dispose()
  }
})
