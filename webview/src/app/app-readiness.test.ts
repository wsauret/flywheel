import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../test-support/import-built-module.js"
import { loadSolidFixture } from "../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("app-readiness-fixture.tsx", import.meta.url))],
  target: "bun", conditions: ["browser"],
  plugins: [{
    name: "app-readiness-memory",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find(candidate => candidate.kind === "entry-point")
if (!output) throw new Error("App fixture build produced no JavaScript")
const fixture: typeof import("./app-readiness-fixture.js") = await importBuiltModule(output)
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

test("Back from an account destination retains the Settings result, query and scroll owner", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true })
  try {
    await settle()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const search = find(mounted, "sheet-search")
    const body = find(mounted, "sheet-body")
    assert.ok(search && body)
    const change = search.properties.onInput
    assert.ok(typeof change === "function")
    change({ currentTarget: { value: "/Auth" } })
    const button = (label: string) => mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith(label))
    const result = button("Authentication")
    const open = result?.properties.onClick
    assert.ok(result && typeof open === "function")
    body.scrollTop = 53
    open()
    const back = button("Back to Settings")?.properties.onClick
    assert.ok(typeof back === "function")
    assert.ok(mounted.elements().includes(result))
    back()
    assert.equal(button("Back to Settings"), undefined)
    assert.ok(button("Authentication") === result)
    assert.ok(find(mounted, "sheet-search") === search)
    assert.equal(search.properties.value, "/Auth")
    assert.equal(body.scrollTop, 53)
  } finally { mounted.dispose() }
})

test("Back from docked Status restores the same Settings result and scroll position", async () => {
  const mounted = fixture.mountAppReadiness()
  try {
    await settle()
    mounted.layout()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const search = find(mounted, "sheet-search")
    const body = find(mounted, "sheet-body")
    const change = search?.properties.onInput
    assert.ok(search && body && typeof change === "function")
    const scroll = body.properties.onScroll
    assert.ok(typeof scroll === "function")
    body.scrollTop = 15
    scroll()
    change({ currentTarget: { value: "status" } })
    const button = (label: string) => mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith(label))
    const result = button("Status")
    const open = result?.properties.onClick
    assert.ok(result && typeof open === "function")
    body.scrollTop = 40
    scroll()
    open()
    assert.ok(find(mounted, "workspace-panel"))
    assert.ok(mounted.elements().includes(result))
    const back = button("Back to Settings")?.properties.onClick
    assert.ok(typeof back === "function")
    back()
    assert.equal(find(mounted, "workspace-panel"), undefined)
    assert.ok(button("Status") === result)
    assert.equal(search.properties.value, "status")
    assert.equal(body.scrollTop, 40)
    change({ currentTarget: { value: "" } })
    assert.equal(body.scrollTop, 15)
  } finally { mounted.dispose() }
})

test("App keeps the wide navigation and selected workspace through expiry of the last provider", async () => {
  const mounted = fixture.mountAppReadiness()
  try {
    await settle()
    mounted.layout()
    mounted.command({ type: "openSheet", sheet: "status" })
    await settle()
    const rail = find(mounted, "rail")
    const resizer = find(mounted, "rail-resizer")
    const panel = find(mounted, "workspace-panel")
    const panelScroller = find(mounted, "workspace-panel-body")
    const search = mounted.elements().find(node => node.tag === "input" && node.properties.type === "search")
    const scroller = find(mounted, "rail-list")
    const row = find(mounted, "session-row")
    assert.ok(rail && resizer && panel && panelScroller && search && scroller && row)
    // The local page has no machine to choose, so its rail names none.
    assert.equal(find(mounted, "rail-place"), undefined)
    search.focus()
    const input = search.properties.onInput
    if (typeof input === "function") input({ currentTarget: { value: "Chat" } })
    scroller.scrollTop = 91
    panelScroller.scrollTop = 127
    for (const setup of ["none", "usable"] as const) {
      mounted.publish(setup)
      await settle()
      assert.equal(find(mounted, "rail"), rail)
      assert.equal(find(mounted, "rail-resizer"), resizer)
      assert.equal(find(mounted, "workspace-panel"), panel)
      assert.equal(find(mounted, "workspace-panel-body"), panelScroller)
      assert.equal(panelScroller.scrollTop, 127)
      assert.ok(mounted.elements().includes(search))
      assert.equal(search.properties.value, "Chat")
      assert.equal(find(mounted, "session-row"), row)
      assert.equal(search.ownerDocument.activeElement, search)
      assert.equal(find(mounted, "rail-list"), scroller)
      assert.equal(scroller.scrollTop, 91)
    }
  } finally { mounted.dispose() }
})

test("A relay host's wide rail names the project and machine and opens the machines from there", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, wide: true })
  try {
    await settle()
    mounted.layout()
    await settle()
    const place = find(mounted, "rail-place")
    assert.ok(find(mounted, "rail") && place)
    const button = mounted.elements().find(node => node.tag === "button" && String(node.properties.class) === "toolbar-sessions")
    assert.ok(button)
    assert.equal(mounted.textOf(button), "ProjectMachine")
    assert.doesNotMatch(mounted.text(), /1 project open/)
    const click = button.properties.onClick
    if (typeof click === "function") click({})
    await settle()
    assert.match(mounted.text(), /Machine1 project open/)
  } finally { mounted.dispose() }
})

test("A relay host's wide header leads from a child chat back to its parent", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, wide: true, child: true, sessionCount: 2 })
  try {
    await settle()
    mounted.layout()
    await settle()
    const back = mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === "Back to Chat")
    assert.ok(back, "the wide header offers the way back to the parent")
  } finally { mounted.dispose() }
})

test("App keeps the phone list, screen transform, filter and focus through offline, dormant and live presence", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, sessionCount: 30 })
  try {
    await settle()
    mounted.layout()
    const screen = find(mounted, "screen-sessions")
    const search = mounted.elements().find(node => node.tag === "input" && node.properties.type === "search")
    const scroller = find(mounted, "rail-list")
    const client = find(mounted, "client")
    const row = find(mounted, "session-row")
    const install = find(mounted, "install-guide")
    const heading = find(mounted, "toolbar-heading")
    assert.ok(screen && search && scroller && client && row && install && heading)
    const identity = mounted.textOf(heading)
    assert.equal(identity, "ProjectMachine")
    search.focus()
    const input = search.properties.onInput
    if (typeof input === "function") input({ currentTarget: { value: "Chat" } })
    scroller.scrollTop = 73
    const transform = client.properties.style
    for (const presence of ["offline", "dormant", "live"] as const) {
      mounted.presence(presence)
      await settle()
      assert.equal(find(mounted, "screen-sessions"), screen)
      assert.equal(find(mounted, "rail-list"), scroller)
      assert.ok(mounted.elements().includes(search))
      assert.equal(search.properties.value, "Chat")
      assert.equal(find(mounted, "session-row"), row)
      assert.equal(search.ownerDocument.activeElement, search)
      assert.equal(scroller.scrollTop, 73)
      assert.equal(find(mounted, "install-guide"), install)
      assert.equal(find(mounted, "toolbar-heading"), heading)
      assert.equal(mounted.textOf(heading), identity)
      assert.deepEqual(client.properties.style, transform)
    }
    // The project turned open after it was not: the connection hears once
    // that its runtime appeared, so a fault from the asleep time ends.
    assert.equal(mounted.appearances(), 1)
  } finally { mounted.dispose() }
})

test("The phone can submit to a loaded chat without presence, but holds the draft without a provider", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true })
  try {
    await settle()
    mounted.layout()
    const editor = mounted.elements().find(node => node.tag === "textarea")
    const resident = find(mounted, "pane-resident")
    const send = find(mounted, "composer-send")
    assert.ok(editor && resident && send)
    const input = editor.properties.onInput
    assert.equal(typeof input, "function")
    if (typeof input === "function") input({ currentTarget: { value: "Keep this draft", selectionStart: 15, style: {}, scrollHeight: 20 } })
    assert.equal(editor.properties.value, "Keep this draft")
    assert.equal(find(mounted, "pane")?.properties.inert, false)
    editor.focus()
    mounted.presence("offline")
    await settle()
    assert.ok(mounted.elements().includes(editor))
    assert.equal(resident.properties.inert, false)
    assert.equal(find(mounted, "pane")?.properties.inert, false)
    assert.equal(editor.ownerDocument.activeElement, editor)
    assert.equal(find(mounted, "composer-send"), send)
    assert.notEqual(send.properties["aria-disabled"], true)
    assert.equal(editor.properties.value, "Keep this draft")
    mounted.publish("none")
    await settle()
    assert.equal(send.properties["aria-disabled"], true)
    const click = send.properties.onClick
    if (typeof click === "function") click()
    const keydown = editor.properties.onKeyDown
    if (typeof keydown === "function") keydown({ key: "Enter", preventDefault() {}, isComposing: false })
    assert.equal(editor.properties.value, "Keep this draft")
    assert.deepEqual(mounted.sent(), [])
    mounted.publish("usable")
    await settle()
    assert.notEqual(send.properties["aria-disabled"], true)
    if (typeof click === "function") click()
    await settle()
    assert.deepEqual(mounted.sent(), ["Keep this draft"])
    assert.equal(editor.properties.value, "")
    mounted.presence("dormant")
    mounted.health({ kind: "faulted", since: 1 })
    if (typeof input === "function") input({ currentTarget: { value: "Next", selectionStart: 4, style: {}, scrollHeight: 20 } })
    if (typeof keydown === "function") keydown({ key: "Enter", preventDefault() {}, isComposing: false })
    await settle()
    assert.deepEqual(mounted.sent(), ["Keep this draft", "Next"])
    assert.equal(editor.properties.value, "")
    mounted.presence("live")
    mounted.health({ kind: "healthy" })
    await settle()
    assert.equal(find(mounted, "composer-send"), send)
    assert.equal(editor.ownerDocument.activeElement, editor)
    assert.deepEqual(mounted.sent(), ["Keep this draft", "Next"])
  } finally { mounted.dispose() }
})

// A short freeze of the machine, such as a suspended runtime, makes the relay
// report it offline for a few seconds while the lane is still within its
// fault window. The chat stays as it was and the machine list stays away;
// the list comes beside the fault notice only once the connection says
// that the runtime does not answer.
test("App shows a known project's machine list only with the connection's fault, never for a presence report alone", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true })
  try {
    await settle()
    mounted.layout()
    const resident = find(mounted, "pane-resident")
    assert.ok(resident)
    mounted.presence("offline")
    await settle()
    assert.equal(find(mounted, "pane-advisory"), undefined)
    assert.doesNotMatch(mounted.text(), /Choose a project/)
    mounted.health({ kind: "faulted", since: 1 })
    await settle()
    assert.ok(find(mounted, "pane-advisory"))
    assert.match(mounted.text(), /Choose a project/)
    mounted.presence("live")
    mounted.health({ kind: "healthy" })
    await settle()
    assert.equal(find(mounted, "pane-advisory"), undefined)
    assert.equal(find(mounted, "pane-resident"), resident)
  } finally { mounted.dispose() }
})

// A reload or a reopened tab hands its waiting messages to the new page,
// which shows their chat with them queued while it attaches, however long
// the connection stays down, instead of the cold loading screen. Sending
// stays held until the project answers.
test("App shows the chat of restored waiting messages before the project's first snapshot, with sending held", async () => {
  const mounted = fixture.mountAppReadiness({ cold: true, chat: true, waiting: ["Still on its way"] })
  try {
    await settle()
    mounted.layout()
    assert.ok(find(mounted, "pane-resident"))
    assert.match(mounted.text(), /Still on its way/)
    assert.match(mounted.text(), /Queued/)
    assert.doesNotMatch(mounted.text(), /Opening this project/)
    assert.equal(find(mounted, "composer-send")?.properties["aria-disabled"], true)
  } finally { mounted.dispose() }
})

test("App keeps cold loading without a project but mounts navigation for a known project without a provider", async () => {
  for (const cold of [true, false]) {
    const mounted = fixture.mountAppReadiness({ cold, noProvider: true })
    try {
      await settle()
      mounted.layout()
      assert.equal(find(mounted, "rail") !== undefined, !cold)
      assert.equal(find(mounted, "pane-resident") !== undefined, !cold)
      assert.match(mounted.text(), cold ? /Opening this project/ : /Connect a model provider/)
    } finally { mounted.dispose() }
  }
})

test("App opens the asking chat from a question notice over its full-size workflow card, and Back returns to the card", async () => {
  const card = { flywheelScreen: "chat", flywheelSession: "chat", flywheelPlace: { kind: "card", workflowId: "run", chatSessionId: "chat" } }
  const mounted = fixture.mountAppReadiness({ chat: true, moduleIds: ["workflows"], historyState: card })
  /** Whether the card covers the chat: its screen shows and the transcript hides. */
  const covered = () => {
    const classList = find(mounted, "transcript-slot")?.properties.classList
    const hidden = classList instanceof Object && "hidden-for-workflow" in classList && classList["hidden-for-workflow"] === true
    assert.equal(find(mounted, "workflow-card-screen") !== undefined, hidden)
    return hidden
  }
  try {
    await settle()
    mounted.layout()
    assert.equal(covered(), true, "the card covers the chat's conversation")
    mounted.openNotice("chat")
    await settle()
    assert.equal(covered(), false, "the notice shows the conversation that asks")
    globalThis.history.back()
    await settle()
    assert.equal(covered(), true, "Back returns to the card")
  } finally { mounted.dispose() }
})
