import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { test } from "node:test"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"
import { loadSemanticRowsFixture } from "../../test-support/rows/semantic-rows-loader-fixture.js"
import type { RemoteHostSnapshot } from "../../host.js"
import type { RuntimeRemoteView } from "../../../../src/protocol/modules/remote.js"
import { mutationTypeExposure } from "../../../../src/protocol/client/host/editor-protocol-coverage.js"
import { actionOwner } from "../../app/tests/action-owner-fixture.js"
import { fakePanelSettings } from "../../app/client-context-fixture.js"
import { createRemoteMutation } from "./mutation.js"
import { pressKey } from "../../test-support/render-ownership-host-fixture.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))],
  target: "bun",
  format: "esm",
  plugins: [{
    name: "solid-ssr",
    setup(builder) {
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("ssr"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (javascript === undefined) throw new Error("SSR build produced no JavaScript entry point")
const { renderMachinesSheet, renderRemoteSheet }: typeof import("./sheet-fixture.js") = await importBuiltModule(javascript)

const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./rows/semantic-rows-fixture.js")>(new URL("rows/semantic-rows-fixture.tsx", import.meta.url))

test("a first project stays selectable when its placement arrives before the open answer", async () => {
  const machine = { runtimeId: "machine", label: "Machine", relay: "https://relay.example", presence: "online" } as const
  const offer = { id: "machine", projectLabel: "New project from repository", version: "1", protocolVersion: 1, state: "live" } as const
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [{ ...machine, placements: [offer] }] }
  const pending = Promise.withResolvers<{ kind: "added"; project: string }>()
  const opened: string[] = []
  const mounted = mountSemanticRows("stage", {}, { snapshot, add: {
    offersOn: () => ({ read: async () => [{ name: "data", kind: "used", id: "entry" }], add: () => pending.promise }),
    async openAddedProject(runtime, project) { opened.push(`${runtime}:${project}`) },
  } })
  try {
    assert.match(mounted.text(), /Add your first project.*A project is a folder/)
    clickButton(mounted.button("Add project"))
    await Bun.sleep(1)
    const row = mounted.button("data")
    clickButton(row)
    mounted.publishSnapshot({ ...snapshot, runtimes: [{ ...machine, placements: [offer, { ...offer, id: "project", projectLabel: "data" }] }] })
    assert.ok(row && mounted.elements().includes(row))
    pending.resolve({ kind: "added", project: "project" })
    await Bun.sleep(1)
    assert.deepEqual(opened, ["machine:project"])
  } finally { mounted.dispose() }
})

test("remote rows keep their nodes and a rename draft through current view updates", async () => {
  const remote: RuntimeRemoteView = { machine: "dev (Box)", relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null,
    devices: [{ id: "phone", label: "Phone", pairedAt: 0, notifies: true, attached: true }],
    projects: [{ placementId: "project", projectRoot: "/repo", displayPath: "/repo", projectLabel: "Project", lastAttachedAt: 0, state: "asleep" }] }
  const initial = { modules: { remote }, settings: fakePanelSettings({ moduleIds: ["remote"] }) }
  const mounted = mountSemanticRows("remote", initial, { connection: { mutations: { "remote.device.rename": () => ({ kind: "committed" }) } } })
  try {
    const rename = mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("Device name:"))
    const device = rename?.parent
    const project = mounted.button("Forget")?.parent
    assert.ok(rename && device && project)
    const forget = mounted.button("Forget")?.properties.onClick
    if (typeof forget === "function") forget()
    assert.deepEqual(mounted.titles, ["Forget Project on dev (Box)?"])
    mounted.settleConfirmation(false)
    assert.equal(mounted.text().match(/Phone/g)?.length, 1)
    const click = rename.properties.onClick
    if (typeof click === "function") click()
    assert.deepEqual(mounted.prompts(), [])
    const input = mounted.elements().find(node => node.properties["aria-label"] === "Device name")
    assert.ok(input)
    input.focus()
    const type = input.properties.onInput
    assert.equal(typeof type, "function")
    if (typeof type === "function") type({ currentTarget: { value: "Unsent name" } })
    mounted.publish({ ...initial, modules: { remote: { ...remote, devices: remote.devices.map(row => ({ ...row, label: "Current phone", attached: false })), projects: remote.projects.map(row => ({ ...row, state: "open" })) } } })
    assert.ok(mounted.elements().includes(device))
    assert.ok(mounted.elements().includes(project))
    assert.equal(mounted.prompts().length, 0)
    assert.ok(mounted.elements().includes(input))
    assert.equal(input.properties.value, "Unsent name")
    assert.equal(input.ownerDocument.activeElement, input)
    assert.match(mounted.text(), /Current phone/)
    assert.match(mounted.text(), /open/)
    assert.ok(!mounted.button("Forget"))
    assert.ok(!mounted.button("Save"))
    const blur = input.properties.onBlur
    assert.equal(typeof blur, "function")
    if (typeof blur === "function") blur()
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    assert.deepEqual(mounted.calls(), [{ type: "remote.device.rename", deviceId: "phone", label: "Unsent name" }])
  } finally { mounted.dispose() }
})

test("the install guide keeps its steps through relay snapshots and shows a changed step in place", () => {
  const steps = [{ glyph: "share", label: "Share" }, { glyph: "add-home", label: "Add to Home Screen" }] as const
  const snapshot = (label: string): RemoteHostSnapshot => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" },
    install: { browser: "Safari", place: "home-screen", canPrompt: false, steps: [{ ...steps[0] }, { ...steps[1], label }] },
    runtimes: [{ runtimeId: "machine", label: "Machine", relay: "", presence: "online", placements: [] }] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {} } })
  const mounted = mountSemanticRows("stage", {}, { snapshot: snapshot("Add to Home Screen") })
  try {
    const tiles = () => mounted.elements().filter(node => ["install-step", "install-tile"].includes(String(node.properties.class)))
    const before = tiles()
    assert.equal(before.length, 4)
    mounted.publishSnapshot(snapshot("Add to Home Screen"))
    assert.deepEqual(tiles(), before, "new nodes would start the tap animation again")
    mounted.publishSnapshot(snapshot("Install"))
    assert.deepEqual(tiles(), before)
    assert.match(mounted.text(), /2Install/)
  } finally {
    mounted.dispose()
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})

test("Unpair and Forget keep the keyboard in the sheet when their row leaves", async () => {
  const device = (id: string) => ({ id, label: id, pairedAt: 0, notifies: true, attached: true })
  const project = (placementId: string) => ({ placementId, projectRoot: "/repo", displayPath: "/repo", projectLabel: placementId, lastAttachedAt: 0, state: "asleep" as const })
  const remote: RuntimeRemoteView = { machine: "dev (Box)", relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null,
    devices: [device("phone"), device("tablet")], projects: [project("store"), project("site")] }
  const publication = (changes: Partial<RuntimeRemoteView> = {}) => ({ modules: { remote: { ...remote, ...changes } }, settings: fakePanelSettings({ moduleIds: ["remote"] }) })
  const mounted = mountSemanticRows("remote", publication())
  try {
    const buttons = (label: string) => mounted.elements().filter(node => node.tag === "button" && node.textContent === label)
    for (const [label, change] of [["Unpair", { devices: [device("tablet")] }], ["Forget", { devices: [device("tablet")], projects: [project("site")] }]] as const) {
      const [leaving, neighbour] = buttons(label)
      assert.ok(leaving && neighbour)
      leaving.focus()
      mounted.publish(publication(change))
      await mounted.settle()
      assert.ok(!leaving.isConnected)
      assert.equal(leaving.ownerDocument.activeElement, neighbour)
      const asked = mounted.titles.length
      pressKey(neighbour, "Enter")
      await mounted.settle()
      assert.equal(mounted.titles.length, asked, "the first key names no new target")
      pressKey(neighbour, "Enter")
      assert.equal(mounted.titles.length, asked + 1)
    }
  } finally { mounted.dispose() }
})

test("the repository form takes the keyboard from the button that opened it, and Cancel gives it back", async () => {
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [{ runtimeId: "machine", label: "Machine", relay: "", presence: "online", placements: [["machine", "New project from repository"], ["alpha", "Alpha"]].map(([id = "", projectLabel = ""]) => ({ id, projectLabel, version: "1", protocolVersion: 1, state: "live" as const })) }] }
  for (const surface of ["stage", "machines"] as const) {
    const mounted = mountSemanticRows(surface, {}, { snapshot })
    const press = async (button = mounted.button("New project from repository")!) => {
      button.focus()
      pressKey(button, "Enter")
      await mounted.settle()
      return button.ownerDocument.activeElement
    }
    try {
      mounted.calls().splice(0)
      const field = await press()
      assert.ok(field && "unconfirmed" in field.dataset, surface)
      assert.equal(field.properties["aria-label"], "Repository to clone on Machine", surface)
      field.dispatch("input")
      assert.ok(!("unconfirmed" in field.dataset), "Enter after typing is the person's own")
      assert.equal(await press(mounted.button("Cancel")), mounted.button("New project from repository"), surface)
      assert.deepEqual(mounted.calls(), [], "no key selected a project")
    } finally { mounted.dispose() }
  }
})

test("Pair keeps the keyboard when a finished pairing clears the link", async () => {
  const mounted = mountSemanticRows("machines", {}, { pair: async code => { mounted.calls().push(code) } })
  try {
    const pair = mounted.button("Pair")
    const field = mounted.elements().find(node => node.properties["aria-label"] === "Pairing link")
    const submit = mounted.elements().find(node => node.properties.class === "pair-form")?.properties.onSubmit
    assert.ok(pair && field && typeof field.properties.onInput === "function" && typeof submit === "function")
    field.properties.onInput({ currentTarget: { value: "link" } })
    assert.equal(pair.properties["aria-disabled"], undefined)
    for (let press = 0; press < 2; press++) {
      submit({ preventDefault() {} })
      await mounted.settle()
      assert.deepEqual([field.properties.value, pair.properties["aria-disabled"], pair.properties.disabled], ["", true, undefined], "a browser drops the focus of a disabled button")
    }
    assert.deepEqual(mounted.calls(), ["link"], "an empty link pairs nothing")
  } finally { mounted.dispose() }
})

type ElementNode = ReturnType<ReturnType<typeof mountSemanticRows>["elements"]>[number]

function clickButton(node?: ElementNode) {
  const click = node?.properties.onClick
  assert.ok(typeof click === "function")
  click({ target: node, currentTarget: node })
}

test("machine and placement actions retain their nodes while labels and presence change", async () => {
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [{ runtimeId: "machine", label: "Machine", relay: "", presence: "online", stopTracking: true, placements: [{ id: "project", projectLabel: "Project", state: "live", version: "0.0.1", protocolVersion: 1 }] }] }
  const mounted = mountSemanticRows("machines", { modules: {} }, { snapshot })
  try {
    const project = mounted.button("Project")
    const machine = mounted.elements().find(node => node.properties.class === "runtime")
    assert.ok(project && machine)
    const target = { runtimeId: "machine", placementId: "project" }
    assert.deepEqual(mounted.calls().pop(), [target, "refresh"])
    assert.ok(!mounted.button("Release"))
    const trigger = mounted.button("⋯")
    assert.ok(trigger)
    assert.equal(trigger.properties["aria-label"], "Actions for Project on Machine")
    clickButton(trigger)
    const release = mounted.button("Release…")
    const stop = mounted.button("Stop tracking…")
    assert.ok(release && stop)
    mounted.publishSnapshot(structuredClone(snapshot))
    assert.equal(mounted.button("Release…"), release)
    assert.equal(mounted.button("Stop tracking…"), stop)
    assert.equal(trigger.ownerDocument.activeElement, release)
    const key = mounted.elements().find(node => node.properties.role === "menu")?.properties.onKeyDown
    assert.ok(typeof key === "function")
    const press = (value: string) => key({ key: value, preventDefault() {}, stopPropagation() {} })
    press("ArrowDown")
    assert.equal(trigger.ownerDocument.activeElement, stop)
    press("Escape")
    assert.equal(trigger.ownerDocument.activeElement, trigger)
    assert.ok(!mounted.button("Release"))
    clickButton(trigger)
    clickButton(mounted.elements().find(node => node.properties.class === "placement-backdrop"))
    assert.ok(!mounted.button("Release"))
    assert.deepEqual(mounted.calls(), [])
    clickButton(trigger)
    clickButton(mounted.button("Release…"))
    mounted.settleConfirmation(false)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [])
    clickButton(trigger)
    clickButton(mounted.button("Release…"))
    mounted.settleConfirmation(true)
    await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), [target, "request"])
    clickButton(trigger)
    assert.equal(trigger.ownerDocument.activeElement, mounted.button("Release…"))
    mounted.publishSnapshot({ ...snapshot, controls: [{ selection: target, status: "waiting" }] })
    assert.equal(mounted.button("⋯"), trigger)
    assert.ok(!mounted.button("Cancel release"))
    assert.equal(trigger.ownerDocument.activeElement, trigger)
    clickButton(trigger)
    assert.match(mounted.text(), /Waiting for work/)
    const cancel = mounted.button("Cancel release")
    const menu = cancel?.parent
    assert.ok(cancel && menu?.parent)
    menu.parent.properties.rectHeight = 540
    const machineSnapshot = snapshot.runtimes[0]!
    const current = machineSnapshot.placements[0]!
    const earlier = { ...current, id: "earlier", projectLabel: "long-project-".repeat(10) }
    const later = { ...current, id: "later", projectLabel: "Later" }
    const reorder = (placements: typeof machineSnapshot.placements, top: number) => {
      trigger.properties.rectTop = top
      mounted.publishSnapshot({ ...snapshot, controls: [{ selection: target, status: "waiting" }], runtimes: [{ ...machineSnapshot, placements }] })
      assert.equal(mounted.button("Cancel release"), cancel)
      assert.equal(trigger.ownerDocument.activeElement, cancel)
      assert.ok("top" in menu.style)
      return Number(String(menu.style.top).replace(/px$/, ""))
    }
    const previous = reorder([earlier, current, later], 196)
    assert.deepEqual(mounted.calls().splice(0), [earlier, later].map(({ id }) => [{ ...target, placementId: id }, "refresh"]))
    const dormant = { ...earlier, state: "dormant" } as const
    const sameIndex = reorder([later, current, dormant], 150)
    assert.equal(previous - sameIndex, 46)
    assert.equal(sameIndex - reorder([current, dormant], 100), 50)
    clickButton(cancel)
    await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), [target, "cancel"])
    mounted.publishSnapshot({ ...snapshot, controls: [{ selection: target, status: "failed", message: "The machine stopped answering." }] })
    clickButton(trigger)
    assert.match(mounted.text(), /stopped answering/)
    clickButton(mounted.button("Check status"))
    await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), [target, "status"])
    mounted.publishSnapshot({ ...snapshot, controls: [{ selection: target, status: "retry", message: "Could not release." }] })
    clickButton(trigger)
    assert.ok(mounted.button("Retry release"))
    clickButton(trigger)
    project.focus()
    mounted.publishSnapshot(structuredClone(snapshot))
    assert.equal(mounted.button("Project"), project)
    mounted.publishSnapshot({ ...snapshot, runtimes: snapshot.runtimes.map(runtime => ({ ...runtime, presence: "watching", label: "Current machine", placements: runtime.placements.map(placement => ({ ...placement, state: "dormant", projectLabel: "Current project" })) })) })
    assert.equal(mounted.button("Current project"), project)
    assert.ok(mounted.elements().includes(machine))
    assert.match(mounted.text(), /Current machine/)
    assert.match(mounted.text(), /checking/)
    assert.match(mounted.text(), /Asleep\. Open to start\./)
    assert.ok(!mounted.button("Check status"))
    assert.ok(!mounted.button("Release"))
    assert.equal(mounted.button("⋯"), trigger)
    clickButton(trigger)
    assert.ok(!mounted.button("Release"))
    clickButton(mounted.button("Stop tracking…"))
    assert.equal(mounted.titles.at(-1), "Stop tracking Current project on Current machine?")
    mounted.settleConfirmation(true)
    await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), [target, "stopTracking"])
    const click = project.properties.onClick
    if (typeof click === "function") click()
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [[target, "open"], target])
    const forget = mounted.elements().find(node => node.properties["aria-label"] === "Forget Current machine")?.properties.onClick
    assert.equal(typeof forget, "function")
    if (typeof forget === "function") forget()
    mounted.settleConfirmation(true)
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    assert.deepEqual(mounted.calls().at(-1), "machine")
    mounted.publishSnapshot({ ...snapshot, runtimes: [] })
    assert.ok(!mounted.elements().includes(machine))
    assert.ok(!mounted.elements().includes(project))
  } finally { mounted.dispose() }
})

test("stop tracking confirms once, rejects stale choices and keeps the operation through waiting and retry", async () => {
  const selection = { runtimeId: "one", placementId: "project" }
  const runtime = { runtimeId: "one", label: "dev (Box)", relay: "", presence: "online", stopTracking: true, placements: [{ id: "project", projectLabel: "Project", state: "live", version: "1", protocolVersion: 1 }] } as const
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [runtime] }
  const mounted = mountSemanticRows("machines", { modules: {} }, { snapshot })
  try {
    mounted.calls().pop()
    const choose = (label: string) => {
      clickButton(mounted.button("⋯"))
      const option = mounted.button(label)
      clickButton(option)
      return option
    }
    const stale = choose("Stop tracking…")
    clickButton(stale)
    assert.deepEqual(mounted.titles, ["Stop tracking Project on dev (Box)?"])
    mounted.publishSnapshot({ ...snapshot, runtimes: [{ ...runtime, placements: [] }] })
    mounted.settleConfirmation(true)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [])
    mounted.publishSnapshot(snapshot)
    mounted.calls().pop()
    choose("Stop tracking…")
    mounted.settleConfirmation(false)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [])
    choose("Stop tracking…")
    mounted.settleConfirmation(true)
    await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), [selection, "stopTracking"])
    const control = { selection, stopTracking: true } as const
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...control, status: "request" }] })
    assert.match(mounted.text(), /Requesting stop tracking/)
    assert.equal(mounted.button("Project")?.properties["aria-disabled"], true)
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...control, status: "waiting" }] })
    assert.match(mounted.text(), /Waiting for work/)
    choose("Cancel stop tracking")
    assert.deepEqual(mounted.calls().pop(), [selection, "cancel"])
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...control, status: "retry", message: "Try again." }] })
    clickButton(mounted.button("⋯"))
    assert.ok(!mounted.button("Release"))
    clickButton(mounted.button("Retry stop tracking"))
    mounted.settleConfirmation(true)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [[selection, "stopTracking"]])
  } finally { mounted.dispose() }
})

test("Machines discovers released projects on cold mount and refreshes both lanes only when presence changes", () => {
  const source = { runtimeId: "one", label: "Box", relay: "", presence: "online", placements: [{ id: "project", projectLabel: "Project", state: "dormant", version: "1", protocolVersion: 1 }] } as const
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [source] }
  const refreshed: string[] = []
  const mounted = mountSemanticRows("machines", { modules: {} }, { snapshot, transfers: { refreshTransfers: async id => { refreshed.push(id) } } })
  try {
    assert.deepEqual(refreshed.splice(0), ["one"])
    const paired = { ...snapshot, runtimes: [source, { ...source, runtimeId: "two", placements: [] }] }
    mounted.publishSnapshot(paired)
    assert.deepEqual(refreshed.splice(0), ["one", "two"])
    mounted.publishSnapshot({ ...structuredClone(paired), controls: [{ selection: { runtimeId: "one", placementId: "project" }, status: "released" }] })
    assert.deepEqual(refreshed, [])
    mounted.publishSnapshot({ ...paired, runtimes: [source, { ...source, runtimeId: "two" }] })
    assert.deepEqual(refreshed.splice(0), ["one", "two"])
    mounted.publishSnapshot({ ...paired, runtimes: [source, { ...source, runtimeId: "two", presence: "offline" }] })
    assert.deepEqual(refreshed, ["one", "two"])
  } finally { mounted.dispose() }
})

test("a released project offers the confirmed lane and selects only a successful destination", async () => {
  const selection = { runtimeId: "one", placementId: "project" }
  const opened = { runtimeId: "two", placementId: "other" }
  const source = { runtimeId: "one", label: "Box", relay: "", presence: "online", placements: [{ id: "project", projectLabel: "Project", state: "dormant", version: "1", protocolVersion: 1 }] } as const
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [source, { ...source, runtimeId: "two", placements: [] }], controls: [{ selection, status: "released" }] }
  let pending = Promise.withResolvers<typeof opened>()
  const remote: RuntimeRemoteView = { relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null, devices: [], projects: [] }
  const mounted = mountSemanticRows("machines", { modules: { remote } }, { snapshot, transfers: { openInOtherLane: target => { assert.deepEqual(target, selection); return pending.promise } } })
  try {
    const row = mounted.button("Project")
    assert.ok(row)
    assert.ok(!mounted.button("Open in"))
    const destination = { runtimeId: "two", lane: "dev" } as const
    const released = { selection, status: "released", destination } as const
    mounted.publishSnapshot({ ...snapshot, selected: selection, controls: [released] })
    clickButton(mounted.button("⋯"))
    clickButton(mounted.button("Stop tracking…"))
    mounted.settleConfirmation(true)
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    assert.deepEqual(mounted.calls().pop(), { type: "remote.project.forget", placementId: "project" })
    const transfer = mounted.button("Open in Dev")
    assert.ok(transfer)
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...released, status: "openFailed", message: "Could not open" }] })
    assert.equal(mounted.button("Open in Dev"), transfer)
    assert.match(mounted.text(), /Could not open/)
    const click = transfer.properties.onClick
    assert.equal(typeof click, "function")
    if (typeof click === "function") click()
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...released, status: "open" }] })
    assert.equal(mounted.button("Open in Dev"), transfer)
    assert.equal(transfer.properties["aria-busy"], true)
    assert.equal(transfer.properties["aria-disabled"], true)
    assert.equal(row.properties["aria-disabled"], true)
    if (typeof click === "function") click()
    assert.notEqual(transfer.properties.disabled, true, "a held control keeps its focus")
    pending.reject(new Error("The machine stopped answering."))
    await Promise.resolve()
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...released, message: "The machine stopped answering." }] })
    assert.match(mounted.text(), /stopped answering/)
    assert.equal(mounted.button("Project"), row)
    assert.equal(mounted.button("Open in Dev"), transfer)
    assert.equal(transfer.properties["aria-disabled"], undefined)
    assert.deepEqual(mounted.calls(), [])
    pending = Promise.withResolvers<typeof opened>()
    if (typeof click === "function") click()
    pending.resolve(opened)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [opened])
    mounted.publishSnapshot({ ...snapshot, controls: [{ ...released, destination: { ...destination, lane: "installed" } }] })
    assert.ok(mounted.button("Open in Installed"))
    mounted.publishSnapshot(snapshot)
    assert.ok(!mounted.button("Open in"))
    mounted.publishSnapshot({ ...snapshot, selected: selection, controls: [released] })
    pending = Promise.withResolvers<typeof opened>()
    clickButton(mounted.button("Open in Dev"))
    const other = { ...source, runtimeId: "two", placements: [{ ...source.placements[0], id: "another", state: "live", projectLabel: "Another" }] } as const
    mounted.publishSnapshot({ ...snapshot, runtimes: [source, other], controls: [{ ...released, status: "open" }] })
    assert.deepEqual(mounted.calls().pop(), [{ runtimeId: "two", placementId: "another" }, "refresh"])
    clickButton(mounted.button("⋯"))
    pending.resolve(opened)
    await Promise.resolve()
    assert.deepEqual(mounted.calls(), [opened], "a late open cannot replace the project menu")
  } finally { mounted.dispose() }
})

test("the phone name commits once when finished or closed and returns to the saved name after a failed write", async () => {
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [] }
  for (const finish of ["Enter", "Escape", "blur", "close"] as const) {
    const pending = Promise.withResolvers<void>()
    const mounted = mountSemanticRows("machines", { modules: {} }, { snapshot, setLabel: () => pending.promise })
    let disposed = false
    try {
      const edit = mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("This device's name:"))
      assert.ok(edit)
      const open = edit.properties.onClick
      if (typeof open === "function") open()
      for (let turn = 0; turn < 2; turn++) await Promise.resolve()
      const input = mounted.elements().find(node => node.properties["aria-label"] === "This device's name")
      assert.ok(input)
      const change = input.properties.onInput
      if (typeof change === "function") change({ currentTarget: { value: "New phone" } })
      assert.deepEqual(mounted.calls(), [])
      if (finish === "close") { mounted.dispose(); disposed = true }
      else {
        const handler = input.properties[finish === "blur" ? "onBlur" : "onKeyDown"]
        if (typeof handler === "function") handler({ key: finish, preventDefault() {}, stopPropagation() {} })
        assert.equal(input.ownerDocument.activeElement, input)
        assert.equal(input.properties["aria-disabled"], true)
        assert.equal(input.properties.value, "New phone")
        assert.ok(!mounted.button("Save"))
      }
      assert.deepEqual(mounted.calls(), ["New phone"])
      pending.reject(new Error("Storage unavailable"))
      for (let turn = 0; turn < 12; turn++) await Promise.resolve()
      assert.match(mounted.reports().at(-1)!.message, /Storage unavailable/)
      if (!disposed) assert.match(String(edit.properties["aria-label"]), /Phone/)
    } finally { if (!disposed) mounted.dispose() }
  }
})

const base = {
  machine: "Box", relayUrl: "", connection: "off", devices: [], attachedClients: 0, pairing: null,
  lastError: null, pushPublicKey: null, projects: [], processInitiation: "off",
} as const

test("source builds omit process initiation", () => {
  const { processInitiation: _capability, ...source } = base
  assert.doesNotMatch(renderRemoteSheet(source), /Process initiation/)
})

test("the editor offers device and project management while a restricted host stays read-only", () => {
  const remote: RuntimeRemoteView = { ...base,
    devices: [{ id: "phone", label: "Phone", pairedAt: 0, notifies: false, attached: false }],
    projects: [{ placementId: "project", projectRoot: "/repo", displayPath: "/repo", projectLabel: "Project", lastAttachedAt: 0, state: "asleep" }],
  }
  const editor = (type: Parameters<typeof mutationTypeExposure>[0]) => mutationTypeExposure(type) !== "omitted"
  const controls = renderRemoteSheet(remote, editor)
  const restricted = renderRemoteSheet(remote, false)
  for (const action of ["Pair a device", "Device name", "Unpair", "Turn on", "Forget"]) {
    assert.ok(controls.includes(action), action)
    assert.ok(!restricted.includes(action), action)
  }
  const pairing = { ...remote, pairing: { windowId: "w", code: "https://remote.flywl.sh/#p=1.abc", expiresAt: Date.now() + 60_000 } }
  const pairingSheet = renderRemoteSheet(pairing, editor)
  assert.match(pairingSheet, /Cancel pairing/)
  assert.match(pairingSheet, /If Flywheel is on your phone(&#39;|')s Home Screen, open it, open Machines, and tap Scan a code\./)
  assert.doesNotMatch(renderRemoteSheet(pairing, false), /Cancel pairing/)
})

test("installed status failure offers Repair", () => {
  const html = renderRemoteSheet({ ...base, processInitiation: "unavailable" })
  assert.match(html, /Process initiation/)
  assert.match(html, />Repair</)
})

const LINGER_NOTICE = "Flywheel stops when you log out, because lingering is off for wes. To keep Flywheel running after you log out, run `sudo loginctl enable-linger wes` on this machine."

test("an account whose lingering is off reads the logout notice as a warning under Process initiation, whether or not this host can change it", () => {
  for (const mutable of [true, false]) {
    assert.ok(renderRemoteSheet({ ...base, processInitiation: "on", lingerOffFor: "wes" }, mutable).includes(`<span class="remote-notice warn">${LINGER_NOTICE}</span>`))
    const running = renderRemoteSheet({ ...base, processInitiation: "on" }, mutable)
    assert.doesNotMatch(running, /lingering/)
    if (mutable) assert.match(running, />Turn off</)
  }
})

test("the phone's Machines sheet reads the logout notice as a warning under the attached machine's Process initiation", () => {
  assert.ok(renderMachinesSheet({ ...base, processInitiation: "on", lingerOffFor: "wes" }).includes(`<p class="runtime-note warn">${LINGER_NOTICE}</p>`))
  assert.doesNotMatch(renderMachinesSheet({ ...base, processInitiation: "on" }), /lingering/)
})

test("read-only unavailable status gives command and report-bug guidance", () => {
  const html = renderRemoteSheet({ ...base, processInitiation: "unavailable" }, false)
  assert.doesNotMatch(html, />Repair</)
  assert.match(html, /flywheel serve install/)
  assert.match(html, /report a bug/)
  assert.match(html, /tone-warn/)
})

test("repair dispatches once while it works, shows working on its own control only, and preserves rejected guidance", async () => {
  const deferred = Promise.withResolvers<{ readonly kind: "rejected"; readonly message: string }>()
  const dispatched: unknown[] = []
  const reports: string[] = []
  const operation = createRemoteMutation({
    dispatch: async (mutation) => { dispatched.push(mutation); return mutation.type === "remote.process_initiation.set" ? deferred.promise : { kind: "committed" } },
    report: (_severity, message) => reports.push(message),
    actions: actionOwner(),
  }, () => true, () => true)
  const first = operation.mutate({ type: "remote.process_initiation.set", enabled: true }, true)
  void operation.mutate({ type: "remote.process_initiation.set", enabled: true }, true)
  assert.equal(operation.working("remote.process_initiation.set"), true)
  assert.equal(dispatched.length, 1)
  // Another device's control is its own action: it runs at once, and the
  // repair's control is the only one that reads working for the repair.
  await operation.mutate({ type: "remote.device.revoke", deviceId: "phone" })
  assert.equal(dispatched.length, 2)
  assert.equal(operation.working("remote.device.revoke", "phone"), false)
  assert.equal(operation.working("remote.device.revoke", "tablet"), false)
  deferred.resolve({ kind: "rejected", message: "launch agent was denied" })
  await first
  assert.equal(operation.working("remote.process_initiation.set"), false)
  assert.deepEqual(reports, ["launch agent was denied. Run `flywheel serve install` on this machine. If that command also fails, report a bug."])
})

test("thrown repair preserves the concrete error and guidance", async () => {
  const reports: string[] = []
  const operation = createRemoteMutation({
    dispatch: async () => { throw new Error("service manager is unavailable") },
    report: (_severity, message) => reports.push(message),
    actions: actionOwner(),
  }, () => true, () => true)
  await operation.mutate({ type: "remote.process_initiation.set", enabled: true }, true)
  assert.deepEqual(reports, ["service manager is unavailable. Run `flywheel serve install` on this machine. If that command also fails, report a bug."])
})

test("a second new name for a device runs after the rename in flight instead of joining it, and the same name joins", async () => {
  const gates: (() => void)[] = []
  const dispatched: string[] = []
  const operation = createRemoteMutation({
    dispatch: async (mutation) => {
      if (mutation.type === "remote.device.rename") dispatched.push(mutation.label)
      await new Promise<void>((resolve) => { gates.push(resolve) })
      return { kind: "committed" }
    },
    report: () => {},
    actions: actionOwner(),
  }, () => true, () => true)
  const first = operation.mutate({ type: "remote.device.rename", deviceId: "phone", label: "Pocket" })
  const second = operation.mutate({ type: "remote.device.rename", deviceId: "phone", label: "Desk" })
  const repeat = operation.mutate({ type: "remote.device.rename", deviceId: "phone", label: "Desk" })
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
  assert.deepEqual(dispatched, ["Pocket"])
  assert.equal(operation.working("remote.device.rename", "phone"), true)
  gates.shift()?.()
  await first
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
  assert.deepEqual(dispatched, ["Pocket", "Desk"])
  gates.shift()?.()
  await Promise.all([second, repeat])
  assert.deepEqual(dispatched, ["Pocket", "Desk"])
  assert.equal(operation.working("remote.device.rename", "phone"), false)
})

test("the phone's Machines sheet offers a new project from a repository on a machine that announces the offer, and never lists the offer as a project", () => {
  const offer = { id: "machine", projectLabel: "New project from repository", version: "1.0.0", protocolVersion: 1, state: "live" } as const
  const project = { id: "project", projectLabel: "project", version: "1.0.0", protocolVersion: 1, state: "live" } as const
  const machine = { runtimeId: "machine", label: "Machine", relay: "https://relay.example", presence: "online" } as const
  const offered = renderMachinesSheet(base, { runtimes: [{ ...machine, placements: [offer, project] }] })
  assert.match(offered, /<button class="ghost-text new-project-open">New project from repository<\/button>/)
  assert.doesNotMatch(offered, /<span class="placement-name">New project from repository<\/span>/)
  assert.match(offered, /1 project open/)
  assert.doesNotMatch(renderMachinesSheet(base), /New project from repository/)
  const failed = renderMachinesSheet(base, {
    runtimes: [{ ...machine, placements: [offer] }],
    creation: { runtimeId: "machine", repository: "owner/private", status: "failed", message: "The machine could not read owner/private." },
  })
  assert.match(failed, /awake, nothing open/)
  assert.match(failed, /<span class="placement-name">owner\/private<\/span>/)
  assert.match(failed, /The machine could not read owner\/private\./)
})
