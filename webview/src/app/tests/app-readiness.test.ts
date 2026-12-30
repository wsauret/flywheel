import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { commandCatalogs, publishedCommands } from "../../../../tests/helpers/command-catalog.js"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"

const fixture: typeof import("./app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const panelBody = (mounted: Mounted) => mounted.elements().find(node => String(node.properties.class).split(" ").includes("sheet-body") && node.closest(".workspace-panel"))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

for (const { name, catalog, moduleIds } of commandCatalogs()) {
  for (const phone of [false, true]) test(`${name} Commands lists the published tokens and descriptions of every surface it has on ${phone ? "phone" : "desktop"}`, () => {
    // Only the terminal has the Projects view.
    const offered = catalog.builtInCommands.filter(command => command.id !== "projects")
    assert.equal(offered.length, catalog.builtInCommands.length - 1)
    const mounted = fixture.mountAppReadiness({ phone, chat: true, catalog, moduleIds })
    try {
      mounted.command({ type: "openSheet", sheet: "commands" })
      const rows = mounted.elements().filter(node => node.properties.class === "sheet-row-label")
      assert.deepEqual(rows.map(mounted.textOf).sort(), offered.map(command => `/${command.id}`).sort())
      for (const command of offered) {
        const row = rows.find(node => mounted.textOf(node) === `/${command.id}`)?.closest(".sheet-row")
        assert.ok(row)
        assert.equal(mounted.textOf(row), `/${command.id}${command.description}`)
      }
    } finally { mounted.dispose() }
  })
}

function typeCommand(mounted: Mounted, value: string) {
  const editor = mounted.elements().find(node => node.tag === "textarea")
  const input = editor?.properties.onInput
  const send = find(mounted, "composer-send")?.properties.onClick
  assert.ok(editor && typeof input === "function" && typeof send === "function")
  input({ currentTarget: { value, selectionStart: value.length, style: {}, scrollHeight: 20 } })
  return { editor, send }
}

function clickButton(mounted: Mounted, label: string) {
  click(mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === label))
}

function click(node: ReturnType<typeof find>) {
  const action = node?.properties.onClick
  assert.ok(typeof action === "function")
  action()
}

for (const phone of [true, false]) test(`the ${phone ? "phone" : "desktop"} composer answers the terminal's Projects command as an unknown one`, () => {
  const mounted = fixture.mountAppReadiness({ phone, chat: true, ...commandCatalogs()[0] })
  try {
    const { editor, send } = typeCommand(mounted, "/projects")
    const listed = mounted.elements().filter(node => String(node.properties.class).split(" ").includes("panel-row"))
    assert.deepEqual(listed.filter(node => mounted.textOf(node).includes("/projects")), [])
    send()
    assert.equal(editor.properties.value, "/projects")
    assert.ok(mounted.text().includes(UNKNOWN_COMMAND_NOTICE))
  } finally { mounted.dispose() }
})

for (const phone of [true, false]) test(`${phone ? "Touch" : "Host"} Commands keeps unsent work separate from command picks`, async () => {
  const connection = fakeRuntimeConnection({ queries: { restartReadiness: () => ({ kind: "ready", serviceStart: "first" }) } })
  const mounted = fixture.mountAppReadiness({ phone, chat: true, connection, ...commandCatalogs()[0] })
  try {
    const editor = mounted.elements().find(node => node.tag === "textarea")
    const input = editor?.properties.onInput
    const attach = mounted.elements().find(node => node.properties.type === "file")?.properties.onChange
    assert.ok(editor && typeof input === "function" && typeof attach === "function")
    const type = (value: string) => input({ currentTarget: { value, selectionStart: value.length, style: {}, scrollHeight: 20 } })
    const open = () => phone ? click(find(mounted, "composer-slash")) : mounted.command({ type: "openCommands" })
    const pick = (token: string) => {
      const search = find(mounted, "sheet-search")?.properties.onInput
      assert.ok(typeof search === "function")
      search({ currentTarget: { value: token } })
      click(mounted.elements().find(node => node.properties.class === "sheet-row-label" && mounted.textOf(node) === token)?.closest(".sheet-row") ?? undefined)
    }

    open()
    assert.equal(editor.properties.value, "/")
    assert.ok(find(mounted, "panel-row"))
    click(find(mounted, "panel-footer"))
    pick("/status")
    assert.equal(editor.properties.value, "/status ")
    assert.deepEqual(mounted.uses, [])

    const text = phone ? "  Keep through phone restart\n " : " \n "
    type(text)
    open()
    assert.equal(editor.properties.value, text)
    click(mounted.elements().find(node => node.properties["aria-label"] === "Close"))
    assert.equal(find(mounted, "sheet-search"), undefined)
    assert.equal(editor.properties.value, text)
    open()
    pick("/status")
    const title = find(mounted, "sheet-title")
    assert.ok(title)
    assert.equal(mounted.textOf(title), "Status")
    click(mounted.elements().find(node => node.properties["aria-label"] === "Close"))
    assert.equal(editor.properties.value, text)

    type("")
    attach({ currentTarget: { files: [new File(["keep"], "draft.txt", { type: "text/plain" })] } })
    open()
    pick("/restart")
    await settle()
    assert.ok(mounted.elements().some(node => node.properties.role === "alertdialog"))
    clickButton(mounted, "Cancel")
    const chip = find(mounted, "attachment-name")
    assert.ok(chip)
    assert.equal(mounted.textOf(chip), "draft.txt")
    assert.equal(editor.properties.value, "")
    open()
    pick("/exit")
    await settle()
    assert.ok(mounted.elements().includes(editor) && mounted.elements().includes(chip))
    assert.equal(editor.properties.value, "")
    assert.deepEqual(mounted.uses, ["status", "restart", "exit"])
    assert.deepEqual(mounted.sent(), [])
  } finally { mounted.dispose() }
})

test("a phone without a provider keeps one restart notice through a fast successor", async () => {
  const listeners = new Set<(state: RuntimeConnection["state"]) => void>()
  const writes: string[] = []
  let serviceStart = "first"
  const connection = fakeRuntimeConnection({
    queries: { restartReadiness: () => ({ kind: "ready", serviceStart }) },
    mutations: { "service.restart": () => ({ ok: true }) },
    onDispatch: mutation => { writes.push(mutation.type) },
  }, {
    onStateChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  const catalog = { revision: 1, builtInCommands: publishedCommands(), offCommands: [] }
  const mounted = fixture.mountAppReadiness({ phone: true, noProvider: true, chat: true, connection, catalog })
  try {
    closeSetup(mounted)
    typeCommand(mounted, "/restart").send()
    await settle()
    assert.equal(mounted.elements().filter(node => node.properties.role === "alertdialog").length, 1)
    assert.deepEqual(mounted.sent(), [])
    assert.deepEqual(mounted.uses, ["restart"])
    assert.equal(writes.length, 0)
    clickButton(mounted, "Restart")
    await settle()
    assert.deepEqual(writes, ["service.restart"])
    assert.match(mounted.text(), /Restarting\./)
    for (const listener of listeners) listener("recovering")
    serviceStart = "second"
    for (const listener of listeners) listener("connected")
    await settle()
    assert.match(mounted.text(), /Flywheel restarted\./)
    assert.doesNotMatch(mounted.text(), /Restarting\./)
  } finally { mounted.dispose() }
})

for (const [command, reason] of [
  ["/restart", "Could not restart: No starter"],
  ["/font typo", "Usage: /font"],
  ["/font reset", "The configuration changed"],
  ["/font install", "Installation refused"],
  ["/report " + "A".repeat(2001), "Report notes must be at most 2000 characters."],
] as const) test(`a refused ${command.slice(0, 16)} keeps the entire typed draft`, async () => {
  const connection = fakeRuntimeConnection({
    queries: { restartReadiness: () => ({ kind: "unavailable", serviceStart: "one", reason: "No starter" }) },
    mutations: {
      "config.mutate": () => ({ kind: "stale", message: "The configuration changed before this update. Try again." }),
      "font.install": () => ({ ok: false, error: "Installation refused" }),
    },
  })
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true, connection, ...commandCatalogs()[0] })
  try {
    const { editor, send } = typeCommand(mounted, command)
    send()
    if (command === "/font install") clickButton(mounted, "Install")
    await settle()
    assert.equal(editor.properties.value, command)
    assert.ok(mounted.text().includes(reason))
    assert.equal(mounted.elements().filter(node => node.tag === "textarea").length, 1)
    assert.deepEqual(mounted.sent(), [])
  } finally { mounted.dispose() }
})

test("a module sheet receives only the argument of this command opening", () => {
  const mounted = fixture.mountAppReadiness({
    moduleIds: ["bug-reports"],
    modules: [{ id: "bug-reports", surfaces: [{ id: "note", sheet: props => props.argument ?? "Blank form" }] }],
  })
  try {
    mounted.capture()("note", undefined, { argument: "Keep My Case" })
    assert.match(mounted.text(), /Keep My Case/)
    mounted.command({ type: "openSurface", surface: "note" })
    assert.match(mounted.text(), /Blank form/)
    assert.doesNotMatch(mounted.text(), /Keep My Case/)
  } finally { mounted.dispose() }
})

test("a theme publication updates the mounted client and System returns it to host colors", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true })
  try {
    const root = find(mounted, "client")
    assert.ok(root)
    mounted.capture()("theme")
    assert.match(mounted.text(), /dracula/)
    mounted.theme("dracula")
    await Bun.sleep(25)
    assert.equal(root.properties["data-theme"], "named")
    assert.match(JSON.stringify(root.properties.style), /--fw-bg/)
    mounted.theme("twilight") // Same background as dracula.
    await Bun.sleep(25)
    mounted.theme("flywheel")
    await Bun.sleep(25)
    mounted.theme("system")
    await Bun.sleep(25)
    assert.deepEqual(mounted.themeBackgrounds, [undefined, "light-dark(#f8f8f2, #282a36)", "#282c35", undefined])
    assert.equal(root.properties["data-theme"], undefined)
    assert.doesNotMatch(JSON.stringify(root.properties.style), /--fw-bg/)
    assert.equal(find(mounted, "client"), root)
  } finally { mounted.dispose() }
})

for (const scenario of ["Theme", "Font", "pending install", "confirmed install", "independent confirmation"]) test(`closing Settings with ${scenario} returns focus and control to the phone composer`, async () => {
  const installs: string[] = []
  const connection = fakeRuntimeConnection({
    queries: {
      fontStatus: () => ({ installed: false, installable: true, message: "Not installed" }),
      restartReadiness: () => ({ kind: "ready", serviceStart: "first" }),
    },
    mutations: { "font.install": () => { installs.push("install"); return { ok: true, message: "Installed" } } },
  })
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true, connection })
  try {
    await settle()
    const content = find(mounted, "client-content")
    const composer = mounted.elements().find(node => node.tag === "textarea")
    assert.ok(content && composer)
    composer.focus()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const focusAndClickButton = (name: string) => {
      const button = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith(name))
      assert.ok(button && typeof button.properties.onClick === "function", name)
      button.focus()
      button.properties.onClick()
    }
    focusAndClickButton("Appearance & notifications")
    focusAndClickButton(scenario === "Theme" ? "Theme" : "Font")
    await settle()
    assert.equal(content.inert, true)
    const close = mounted.elements().filter(node => node.properties["aria-label"] === "Close")
    assert.equal(close.length, 2)
    const dialog = () => mounted.elements().find(node => node.properties.role === "alertdialog")
    if (scenario === "Theme" || scenario === "Font") {
      click(close.at(-1))
    } else {
      if (scenario === "independent confirmation") mounted.capture()("restart")
      else focusAndClickButton("Install Monaspace Argon")
      await settle()
      const question = dialog()
      assert.ok(question)
      if (scenario === "confirmed install") clickButton(mounted, "Install")
      mounted.command({ type: "attendQuestion", sessionId: "chat" })
      if (scenario === "independent confirmation") {
        assert.equal(content.inert, true)
        assert.ok(dialog() === question && question.contains(content.ownerDocument.activeElement))
        focusAndClickButton("Cancel")
      }
      await settle()
      assert.equal(dialog(), undefined)
      assert.deepEqual(installs, scenario === "confirmed install" ? ["install"] : [])
    }
    assert.equal(find(mounted, "sheet"), undefined)
    assert.equal(content.inert, false)
    assert.ok(content.ownerDocument.activeElement === composer)
  } finally { mounted.dispose() }
})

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
    assert.ok(mounted.elements().includes(result))
    click(button("Back to Settings"))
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
    click(button("Back to Settings"))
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
    const panelScroller = panelBody(mounted)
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
      if (setup === "none") closeSetup(mounted)
      assert.equal(find(mounted, "rail"), rail)
      assert.equal(find(mounted, "rail-resizer"), resizer)
      assert.equal(find(mounted, "workspace-panel"), panel)
      assert.equal(panelBody(mounted), panelScroller)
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
    const onClick = button.properties.onClick
    if (typeof onClick === "function") onClick({})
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

function closeSetup(mounted: Mounted) {
  const sheet = find(mounted, "sheet")
  assert.ok(sheet && mounted.textOf(sheet).includes("Authentication"))
  click(mounted.elements().find(node => node.properties["aria-label"] === "Close" && sheet.contains(node)))
}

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
    closeSetup(mounted)
    const onClick = send.properties.onClick
    if (typeof onClick === "function") onClick()
    closeSetup(mounted)
    const keydown = editor.properties.onKeyDown
    if (typeof keydown === "function") keydown({ key: "Enter", preventDefault() {}, isComposing: false })
    assert.equal(editor.properties.value, "Keep this draft")
    assert.deepEqual(mounted.sent(), [])
    assert.equal(find(mounted, "sheet"), undefined, "Return edits the phone draft without attempting to send it")
    mounted.publish("usable")
    await settle()
    assert.notEqual(send.properties["aria-disabled"], true)
    if (typeof onClick === "function") onClick()
    await settle()
    assert.deepEqual(mounted.sent(), ["Keep this draft"])
    assert.equal(editor.properties.value, "")
    mounted.presence("dormant")
    mounted.health({ kind: "faulted", since: 1 })
    if (typeof input === "function") input({ currentTarget: { value: "Next", selectionStart: 4, style: {}, scrollHeight: 20 } })
    if (typeof onClick === "function") onClick()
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

test("a local service fault keeps the notice and command mounted until recovery", async () => {
  const mounted = fixture.mountAppReadiness({ chat: true })
  try {
    mounted.health({ kind: "faulted", since: 1 })
    await settle()
    const notice = find(mounted, "runtime-fault")
    const command = mounted.elements().find(node => node.tag === "code" && mounted.textOf(node) === "flywheel kill")
    assert.ok(notice && command && notice.contains(command))
    mounted.health({ kind: "faulted", since: 1 })
    await settle()
    assert.equal(find(mounted, "runtime-fault"), notice)
    assert.ok(notice.contains(command))
    mounted.health({ kind: "healthy" })
    await settle()
    assert.equal(find(mounted, "runtime-fault"), undefined)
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
    const advisory = find(mounted, "pane-advisory")
    const toolbar = find(mounted, "toolbar-chat")
    assert.ok(advisory && toolbar)
    assert.ok(advisory.parent === resident)
    assert.ok(mounted.elements().indexOf(toolbar) < mounted.elements().indexOf(advisory))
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

test("Provider setup opens once per load over an open project and explains the first visit on this device", async () => {
  const storage = new Map<string, string>()
  for (const first of [true, false]) {
    const mounted = fixture.mountAppReadiness({ cold: true, noProvider: true, chat: true, storage })
    try {
      await settle()
      mounted.layout()
      assert.match(mounted.text(), /Opening this project/)
      assert.equal(find(mounted, "sheet"), undefined)
      mounted.publish("none", "/workspace")
      await settle()
      mounted.layout()
      const transcript = find(mounted, "transcript-slot")
      const sheet = find(mounted, "sheet")
      assert.ok(transcript && sheet && find(mounted, "rail"))
      assert.match(mounted.textOf(sheet), /Authentication/)
      assert.equal(mounted.textOf(sheet).includes("Flywheel needs a model provider"), first)
      mounted.publish("none")
      await settle()
      assert.equal(find(mounted, "sheet"), sheet)
      closeSetup(mounted)
      for (const setup of ["none", "usable", "none"] as const) {
        mounted.publish(setup)
        await settle()
        assert.equal(find(mounted, "sheet"), undefined)
        assert.equal(find(mounted, "pane-advisory"), undefined)
        assert.equal(find(mounted, "pane-takeover"), undefined)
        assert.equal(find(mounted, "transcript-slot"), transcript)
      }
    } finally { mounted.dispose() }
  }
})

test("App opens the asking chat from a question notice over its full-size workflow card, and Back returns to the card", async () => {
  const card = { flywheelScreen: "chat", flywheelSession: "chat", flywheelDepth: 2, flywheelPlace: { kind: "card", workflowId: "run", chatSessionId: "chat" } }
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
