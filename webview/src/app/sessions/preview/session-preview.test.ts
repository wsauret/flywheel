import assert from "node:assert/strict"
import { test } from "node:test"
import { readyCatalogRow } from "../../../../../tests/helpers/session-catalog.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"

const { mountPreview }: typeof import("./session-preview-fixture.js") = await buildMemoryHostFixture(new URL("session-preview-fixture.tsx", import.meta.url))

function clickIn(mounted: ReturnType<typeof mountPreview>) {
  return (label: string) => {
    const button = mounted.elements().find((node) => node.properties["aria-label"] === label)
    assert.ok(button, label)
    const action = button.properties.onClick
    if (typeof action !== "function") throw new Error(label)
    action({ stopPropagation() {}, currentTarget: button })
  }
}

test("tab moves leave the canonical list alone and closing a tab closes only at rest", () => {
  const mounted = mountPreview(readyCatalogRow("away", "away"), true)
  const click = clickIn(mounted)
  const order = (key: string) => mounted.elements().flatMap((node) => node.properties[key] ?? [])
  try {
    assert.deepEqual(order("data-place"), ["front", "away"])
    assert.deepEqual(order("data-session"), ["away", "front"])
    click("Move away up")
    assert.deepEqual(order("data-place"), ["away", "front"])
    assert.deepEqual(order("data-session"), ["away", "front"])
    click("Switch to away")
    assert.deepEqual(mounted.selected, ["away"])
    click("Close tab front")
    assert.deepEqual(order("data-place"), ["away"])
    assert.equal(mounted.current(), "away")
    click("Close tab away")
    assert.deepEqual(order("data-place"), [])
    assert.equal(mounted.current(), undefined)
    // The second chat has only a local draft. Closing it at the runtime
    // would remove the chat, so it releases the runner only.
    assert.deepEqual(mounted.writes.filter((mutation) => mutation.type === "session.close"), [{ type: "session.close", sessionId: "front", atRest: true }])
    assert.deepEqual(mounted.writes.filter((mutation) => mutation.type === "session.release").map((mutation) => mutation.sessionId), ["front", "away"])
  } finally { mounted.dispose() }
})

test("a listed preview reads only its chat, keeps its scroll, targets controls and releases its readers", async () => {
  const chat = readyCatalogRow("away", "away")
  const mounted = mountPreview({ ...chat, admittedActions: ["chat.interrupt"] })
  const click = clickIn(mounted)
  try {
    assert.deepEqual(mounted.listeners(), [0, false, false])
    click("Preview away")
    await Bun.sleep(1)
    assert.deepEqual(mounted.selected, [])
    assert.deepEqual(mounted.writes, [])
    assert.equal(mounted.lanes.watching("away"), true)
    assert.deepEqual(mounted.reads, [{ type: "outputWindow", sessionId: "away", request: { range: { anchor: { kind: "tail" }, maxBlocks: 32, maxBytes: 262144 } } }])
    assert.match(mounted.text(), /Last reply in away/)
    assert.match(mounted.text(), /Check \[redacted secret\]/)
    assert.doesNotMatch(mounted.text(), /sk-aaa/)
    assert.match(mounted.text(), /500 tokens/)
    const viewport = () => mounted.elements().find((node) => node.properties.class === "session-preview-output")
    const pane = viewport()
    assert.ok(pane)
    pane.scrollHeight = 300
    pane.clientHeight = 100
    pane.scrollTop = 17
    pane.focus()
    mounted.append(" streamed")
    assert.match(mounted.text(), /Last reply in away streamed/)
    assert.equal(viewport(), pane)
    assert.equal(pane.ownerDocument.activeElement, pane)
    assert.equal(pane.scrollTop, 17)
    click("Interrupt away")
    assert.deepEqual(mounted.writes, [{ type: "chat.interrupt", sessionId: "away" }])
    assert.deepEqual(mounted.selected, [])
    mounted.update({ ...chat, totalTokens: 700, admittedActions: ["chat.resume"] })
    assert.equal(viewport(), pane)
    assert.equal(pane.scrollTop, 17)
    assert.match(mounted.text(), /700 tokens/)
    assert.equal(mounted.reads.length, 1)
    click("Resume and open away")
    assert.deepEqual(mounted.selected, ["away"])
    assert.deepEqual(mounted.writes.at(-1), { type: "chat.resume", sessionId: "away" })
    mounted.setShown(false)
    assert.equal(mounted.lanes.watching("away"), false)
    mounted.append(" hidden")
    assert.doesNotMatch(mounted.text(), /hidden/)
    assert.deepEqual(mounted.listeners(), [0, false, false])
    mounted.lanes.open()
    assert.equal(mounted.reads.length, 1)
  } finally { mounted.dispose() }
})
