import assert from "node:assert/strict"
import { test } from "node:test"
import { loadSemanticRowsFixture } from "../../../test-support/rows/semantic-rows-loader-fixture.js"
import type { RemoteHostSnapshot } from "../../../host.js"
import type { RuntimeRemoteView } from "../../../../../src/protocol/modules/remote.js"
import { fakePanelSettings } from "../../../app/client-context-fixture.js"

const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))

type ElementNode = ReturnType<ReturnType<typeof mountSemanticRows>["elements"]>[number]

function clickButton(node?: ElementNode) {
  const click = node?.properties.onClick
  assert.ok(typeof click === "function")
  click({ target: node, currentTarget: node })
}

test("a pairing that another client opens hides the lists with their open field, saves nothing, and gives all of it back", async () => {
  const remote: RuntimeRemoteView = { machine: "dev (Box)", relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null,
    devices: [{ id: "phone", label: "Phone", pairedAt: 0, notifies: true, attached: true }],
    projects: [{ placementId: "project", projectRoot: "/repo", displayPath: "/repo", projectLabel: "Project", lastAttachedAt: 0, state: "asleep" }] }
  const publication = (changes: Partial<RuntimeRemoteView> = {}) => ({ modules: { remote: { ...remote, ...changes } }, settings: fakePanelSettings({ moduleIds: ["remote"] }) })
  const mounted = mountSemanticRows("remote", publication())
  const hidden = (node: ElementNode) => node.closest("[hidden]") !== null
  try {
    const forget = mounted.button("Forget")
    clickButton(mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("Device name:")))
    await mounted.settle()
    const input = mounted.elements().find(node => node.properties["aria-label"] === "Device name")
    const body = mounted.elements().find(node => String(node.properties.class).includes("sheet-body"))
    assert.ok(forget && input && body && typeof input.properties.onInput === "function" && typeof body.properties.onScroll === "function")
    input.focus()
    input.properties.onInput({ currentTarget: { value: "Wes" } })
    body.scrollTop = 120
    body.properties.onScroll()
    mounted.publish(publication({ pairing: { windowId: "window", code: "https://remote.example/#p=code", expiresAt: Date.now() + 60_000 } }))
    await mounted.settle()
    assert.match(mounted.text(), /https:\/\/remote\.example/)
    assert.deepEqual(mounted.calls(), [], "a half-typed name is not saved because another client pairs")
    assert.ok(input.isConnected && hidden(input) && hidden(forget), "only the code shows")
    // A browser blurs a field that it hides.
    if (typeof input.properties.onBlur === "function") input.properties.onBlur({ currentTarget: input })
    const focus = input.ownerDocument.activeElement
    assert.ok(focus && !hidden(focus), "the keys stay in the sheet")
    assert.notEqual(focus.tag, "button", "a key that was meant for the field runs no action")
    mounted.publish(publication())
    await mounted.settle()
    assert.ok(mounted.elements().includes(input) && !hidden(input))
    assert.equal(input.properties.value, "Wes")
    assert.equal(input.ownerDocument.activeElement, input)
    assert.equal(body.scrollTop, 120)
    assert.equal(mounted.button("Forget"), forget)
    assert.deepEqual(mounted.calls(), [])
  } finally { mounted.dispose() }
})

test("a relay problem comes and goes outside the rows of the Remote sheet", async () => {
  const remote: RuntimeRemoteView = { machine: "dev (Box)", relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null, projects: [],
    devices: [{ id: "phone", label: "Phone", pairedAt: 0, notifies: true, attached: true }] }
  const publication = (lastError: string | null) => ({ modules: { remote: { ...remote, lastError } }, settings: fakePanelSettings({ moduleIds: ["remote"] }) })
  const mounted = mountSemanticRows("remote", publication(null))
  try {
    const row = mounted.button("Unpair")
    const problem = () => mounted.elements().find(node => node.properties.class === "sheet-problem")
    mounted.publish(publication("The relay does not answer."))
    assert.match(problem()?.textContent ?? "", /The relay does not answer\./)
    assert.equal(problem()?.closest(".sheet-body"), null, "it takes no room above or between the rows")
    assert.equal(mounted.button("Unpair"), row)
    mounted.publish(publication(null))
    assert.equal(problem(), undefined)
  } finally { mounted.dispose() }
})

test("the repository form survives a machine that leaves, waits to clone, and keeps its place while a project is created", async () => {
  const placement = (id: string, projectLabel: string) => ({ id, projectLabel, version: "1", protocolVersion: 1, state: "live" as const })
  const machine = { runtimeId: "machine", label: "Machine", relay: "", presence: "online" } as const
  const all = [placement("machine", "New project from repository"), placement("alpha", "Alpha")]
  const snapshot = (placements: typeof all, extra: Partial<RemoteHostSnapshot> = {}): RemoteHostSnapshot => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [{ ...machine, placements, presence: placements.length ? "online" : "offline" }], ...extra })
  for (const surface of ["stage", "machines"] as const) {
    const mounted = mountSemanticRows(surface, {}, { snapshot: snapshot(all) })
    try {
      clickButton(mounted.button("New project from repository"))
      const input = mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("Repository to clone"))
      const form = mounted.elements().find(node => node.properties.class === "new-project-form")
      assert.ok(input && form && typeof input.properties.onInput === "function" && typeof form.properties.onSubmit === "function")
      input.properties.onInput({ currentTarget: { value: "owner/typed-repo" } })
      mounted.calls().splice(0)
      for (const left of [[], [all[1]!]]) {
        mounted.publishSnapshot(snapshot(left))
        assert.ok(input.isConnected && form.isConnected, surface)
        assert.equal(input.properties.value, "owner/typed-repo")
        assert.equal(mounted.button("Clone")?.properties["aria-disabled"], true)
        form.properties.onSubmit({ preventDefault() {} })
        await mounted.settle()
        assert.deepEqual(mounted.calls().filter(call => Array.isArray(call) && call[0] === "create"), [])
      }
      mounted.publishSnapshot(snapshot(all))
      assert.equal(mounted.button("Clone")?.properties["aria-disabled"], undefined)
      form.properties.onSubmit({ preventDefault() {} })
      await mounted.settle()
      assert.deepEqual(mounted.calls().filter(call => Array.isArray(call) && call[0] === "create"), [["create", "machine", "owner/typed-repo"]])
      const before = form.parentNode!.children.indexOf(form)
      mounted.publishSnapshot(snapshot(all, { creation: { runtimeId: "machine", repository: "owner/typed-repo", status: "cloning" } }))
      const creating = mounted.elements().find(node => String(node.properties.class).includes("creating"))
      assert.ok(creating)
      assert.equal(form.parentNode!.children.indexOf(form), before, "the row of the new project comes under the form")
      clickButton(mounted.button("Cancel"))
      mounted.publishSnapshot(snapshot([]))
      assert.equal(mounted.button("New project from repository"), undefined, "a machine that is away offers no new form")
    } finally { mounted.dispose() }
  }
})

test("a machine that unpairs this device says so in the row it already has, without wake advice", () => {
  const snapshot = (presence: "offline" | "unpaired"): RemoteHostSnapshot => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [{ runtimeId: "machine", label: "Machine", relay: "", presence, placements: [] }] })
  const mounted = mountSemanticRows("machines", {}, { snapshot: snapshot("offline") })
  try {
    const note = mounted.elements().find(node => node.properties.class === "runtime-note")
    assert.ok(note)
    assert.match(mounted.text(), /asleep.*Wake the machine/)
    mounted.publishSnapshot(snapshot("unpaired"))
    assert.ok(mounted.elements().includes(note))
    assert.match(mounted.text(), /This machine unpaired this device\. Pair again from the machine\./)
    assert.doesNotMatch(mounted.text(), /asleep|Wake the machine/)
  } finally { mounted.dispose() }
})

test("another project is chosen once this project's input is saved, and the attached one at once", async () => {
  const placements = ["here", "first", "second"].map(id => ({ id, projectLabel: id, state: "live", version: "1", protocolVersion: 1 }) as const)
  const snapshot: RemoteHostSnapshot = { deviceLabel: "Phone", selected: { runtimeId: "machine", placementId: "here" }, pairing: { status: "idle" }, runtimes: [{ runtimeId: "machine", label: "Machine", relay: "", presence: "online", placements }] }
  const leaving: { commit: () => void; cancelled: AbortSignal | undefined; done: () => void }[] = []
  const mounted = mountSemanticRows("machines", { modules: {} }, { snapshot, leaveProject: (commit, cancelled) => new Promise(done => { leaving.push({ commit, cancelled, done }) }) })
  const busy = () => placements.map(({ id }) => mounted.button(id)?.properties["aria-busy"] === true)
  try {
    mounted.calls().splice(0)
    clickButton(mounted.button("here"))
    await mounted.settle()
    assert.deepEqual(mounted.calls().splice(0), [snapshot.selected])
    clickButton(mounted.button("first"))
    await mounted.settle()
    assert.deepEqual(busy(), [false, true, false])
    clickButton(mounted.button("second"))
    await mounted.settle()
    assert.deepEqual(leaving.map(({ cancelled }) => cancelled?.aborted), [true, false])
    leaving[0]!.done()
    await mounted.settle()
    assert.deepEqual([mounted.calls(), busy()], [[], [false, false, true]])
    leaving[1]!.commit()
    leaving[1]!.done()
    await mounted.settle()
    assert.deepEqual([mounted.calls(), busy()], [[{ runtimeId: "machine", placementId: "second" }], [false, false, false]])
  } finally { mounted.dispose() }
})
