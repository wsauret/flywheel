import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"
import { EMPTY_REMOTE_VIEW } from "../../../../src/protocol/modules/remote.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("composer-status-fixture.ts", import.meta.url))],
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
const { renderComposerStatus }: typeof import("./composer-status-fixture.js") = await importBuiltModule(javascript)

test("the same status line announces a background failure and clears on recovery", async () => {
  const fixture: typeof import("../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
  const agent = { kind: "agent", workflowId: "run", chatSessionId: "chat", origin: "chat", target: { agentNodeId: "a", follow: true } }
  const historyState = { flywheelScreen: "chat", flywheelSession: "chat", flywheelDepth: 2, flywheelPlace: agent }
  const mounted = fixture.mountAppReadiness({ chat: true, moduleIds: ["workflows"], historyState, notices: [{ scope: "session", severity: "warning", title: "Session notice", message: "Check settings" }] })
  const read = mounted.backgroundRead()
  try {
    const line = () => mounted.elements().find(node => node.tag === "p" && node.properties.role === "status")
    const initial = line()
    assert.ok(initial)
    assert.equal(mounted.textOf(initial), "")
    const dismiss = mounted.elements().find(node => node.properties["aria-label"] === "Dismiss Session notice")
    assert.ok(dismiss)
    const elements = mounted.elements()
    const header = elements.find(node => node.properties.class === "workflow-agent-chrome")
    const surface = elements.find(node => node.properties.class === "workflow-agent-sessionless")
    assert.ok(header && surface)
    assert.ok(elements.indexOf(dismiss) < elements.indexOf(initial))
    assert.ok(elements.indexOf(header) < elements.indexOf(initial))
    assert.ok(elements.indexOf(initial) < elements.indexOf(surface))
    read.failed(new Error("offline"))
    assert.equal(line(), initial)
    assert.match(mounted.textOf(initial), /Some views could not load/)
    read.succeeded()
    assert.equal(line(), initial)
    assert.equal(mounted.textOf(initial), "")
  } finally { read.dispose(); mounted.dispose() }
})

describe("composer status", () => {
  test("web headers omit active Persistent and remote module readings", () => {
    const html = renderComposerStatus(["persistent-mode", "remote"], { kind: "healthy" }, {
      "persistent-mode": "on",
      remote: { ...EMPTY_REMOTE_VIEW, attachedClients: 1, devices: [{ id: "phone", label: "Phone", pairedAt: 1, notifies: false, attached: true }] },
    })
    assert.doesNotMatch(html, /data-module-status="(?:persistent-mode|remote)"|Persistent:|1 remote/)
  })
  test("several failed background reads show one plain notice and successful reads show none", () => {
    const html = renderComposerStatus([], { kind: "healthy" }, undefined, 3)
    assert.equal(html.match(/Some views could not load\. Flywheel keeps trying\./g)?.length, 1)
    assert.equal(html.match(/role="status"/g)?.length, 1)
    assert.match(renderComposerStatus([], { kind: "healthy" }), /role="status"[^>]*><\/p>/)
  })
  test("a process Flywheel is restarting shows one warning with its cause and no reset", () => {
    const html = renderComposerStatus([], { kind: "restarting", since: 1, cause: "stopped by signal SIGKILL" })
    assert.match(html, /runtime-fault-warning[^>]*>Flywheel(&#39;|')s process for this project stopped again\. Last cause: stopped by signal SIGKILL\./)
    assert.match(html, /Flywheel starts it again\. Open sessions continue when it starts\./)
    assert.doesNotMatch(html, /flywheel kill|runtime-fault-fault/)
  })
  test("a failed recovery shows one fault with its cause and the reset", () => {
    const html = renderComposerStatus([], { kind: "recovery_failed", cause: "some commands it started did not stop" })
    assert.match(html, /runtime-fault-fault[^>]*>Flywheel could not restore this project(&#39;|')s sessions after its process stopped\. Cause: some commands it started did not stop\./)
    assert.match(html, /flywheel kill/)
  })
  test("the fault notice is a status paragraph of its own, not a toolbar chip", () => {
    const html = renderComposerStatus([])
    assert.match(html, /<p[^>]+class="runtime-fault runtime-fault-fault"[^>]*role="status"/)
    assert.match(html, /runtime-fault-fault[^>]*>Flywheel stopped answering\./)
    assert.match(html, /Flywheel is reconnecting\. If this message stays, run <code>flywheel kill<\/code> in a terminal, then open the project again\./)
    assert.doesNotMatch(html, /class="connection connection-fault"/)
  })
  // The machine list says asleep while the relay reports the machine
  // offline, so the notice says the same thing, names the machine, and asks
  // for no command this page could not run on the machine.
  test("a page that reaches its machine through the relay names that machine, and says it is asleep while the relay reports it offline", () => {
    const offline = renderComposerStatus([], undefined, undefined, 0, { machine: "box", offline: true })
    assert.match(offline, /runtime-fault-fault[^>]*>box is asleep or offline\.<span class="runtime-remedy">Wake it, or open Flywheel on it\. Flywheel connects by itself after that\./)
    assert.doesNotMatch(offline, /stopped answering|flywheel kill/)
    const online = renderComposerStatus([], undefined, undefined, 0, { machine: "box", offline: false })
    assert.match(online, /runtime-fault-fault[^>]*>Flywheel on box does not answer\./)
    assert.doesNotMatch(online, /stopped answering|flywheel kill/)
  })
})
