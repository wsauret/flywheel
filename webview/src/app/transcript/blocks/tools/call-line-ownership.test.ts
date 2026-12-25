import assert from "node:assert/strict"
import { test } from "node:test"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { mountToolGroup } from "../../render-ownership-loader-fixture.js"

const QUERY = "Query the session's facts"
type RunningEntry = Extract<FrontendToolEntry, { readonly status: "completed" | "pending" | "streaming" | "interrupted" }>
const query = (index: number, extra: Partial<RunningEntry> = {}): FrontendToolEntry => ({
  kind: "tool", id: `query-${index}`, name: "bash", action: "shell_exec", status: "completed", timestamp: 0,
  presentation: { name: "Bash", summary: QUERY, detail: `sqlite3 facts ${index}` }, content: `result_${index}`, ...extra,
})

const childButtons = (mounted: ReturnType<typeof mountToolGroup>) =>
  mounted.elements().filter(node => node.tag === "button" && node.parent?.properties.class === "tool-head" && node !== mounted.header() && node.properties["aria-expanded"] !== undefined)

function toggleChild(mounted: ReturnType<typeof mountToolGroup>, index = 0) {
  const click = childButtons(mounted)[index]?.properties.onClick
  if (typeof click !== "function") throw new TypeError("Missing child disclosure")
  click()
}

// PI-INTERACTION-254
test("repeated calls count up on the button of the first call and open to the single calls", () => {
  const calls = Array.from({ length: 51 }, (_, index) => query(index))
  const mounted = mountToolGroup(calls.slice(0, 1))
  try {
    const button = childButtons(mounted)[0]
    const detail = mounted.details()[0]
    assert.ok(button && detail)
    button.focus()
    mounted.publish({ blocks: calls.slice(0, 2) })
    const count = mounted.elements().find(node => node.properties.class === "line-count")
    assert.ok(count)
    mounted.publish({ blocks: calls.slice(0, 50) })
    assert.deepEqual(childButtons(mounted), [button])
    assert.equal(mounted.details()[0], detail)
    assert.equal(mounted.elements().find(node => node.properties.class === "line-count"), count)
    assert.equal(button.ownerDocument.activeElement, button)
    assert.equal(button.textContent, `▸Bash${QUERY}×50`)
    assert.match(mounted.text(), /Ran 50 commands/)
    toggleChild(mounted)
    assert.equal(button.properties["aria-expanded"], true)
    assert.equal(childButtons(mounted).length, 51)
    assert.equal(childButtons(mounted)[50]?.textContent, `▸Bash${QUERY}`)
    assert.doesNotMatch(mounted.text(), /result_/)
    toggleChild(mounted, 1)
    const first = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(first)
    assert.match(mounted.text(), /sqlite3 facts 0/)
    mounted.publish({ blocks: [...calls.slice(0, 50), query(50, { status: "pending" })] })
    assert.equal(childButtons(mounted).length, 52)
    assert.equal(button.properties["aria-expanded"], true)
    assert.ok(mounted.elements().includes(first), "an opened call stays open while calls join")
    assert.equal(count.textContent, "×51")
    toggleChild(mounted, 1)
    assert.equal(button.properties["aria-expanded"], true, "closing a call leaves its line open")
    toggleChild(mounted)
    assert.deepEqual(childButtons(mounted), [button])
  } finally { mounted.dispose() }
})

test("an opened call keeps its body when its line forms, and a line restores and closes with its group", () => {
  const mounted = mountToolGroup([query(0)])
  try {
    toggleChild(mounted)
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: [query(0), query(1)] })
    assert.ok(mounted.elements().includes(body))
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, true, false])
    toggleChild(mounted, 1)
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, false, false])
    const reloaded = mountToolGroup([query(0), query(1)], mounted.reading())
    try {
      assert.deepEqual(childButtons(reloaded).map(node => node.properties["aria-expanded"]), [true, false, false])
    } finally { reloaded.dispose() }
    mounted.toggle()
    mounted.toggle()
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [false])
  } finally { mounted.dispose() }
})

test("a failure in the middle of a line gets its own row and leaves the calls on both sides counted", () => {
  const calls = [query(0), query(1), query(2, { status: "pending" }), query(3), query(4)]
  const mounted = mountToolGroup(calls)
  try {
    const counts = () => mounted.elements().filter(node => node.properties.class === "line-count").map(node => node.textContent)
    const button = childButtons(mounted)[0]
    assert.deepEqual(counts(), ["×5"])
    assert.equal(mounted.liveMarkers(), 2)
    toggleChild(mounted)
    mounted.publish({ blocks: [query(0), query(1), { ...query(2), status: "error", errorMessage: "No such table" }, query(3), query(4)] })
    assert.deepEqual(counts(), ["×2", "×2"])
    assert.equal(childButtons(mounted)[0], button)
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, false, false, false, true, false, false], "both parts of the opened line stay open")
    assert.match(mounted.text(), /Ran 5 commands \(1 failed\).*×2.*No such table.*×2/)
  } finally { mounted.dispose() }
})

test("a closed line offers the control of the one call that runs, and a jump opens the line of its target", () => {
  const mounted = mountToolGroup([query(0), query(1, { status: "pending" })])
  const controls = () => mounted.elements().filter(node => node.properties.class === "tool-action")
  try {
    mounted.publish({ processStatus: { activeForegroundBashToolCallIds: ["query-1"], processorHeldToolCallIds: [], activeBackgroundCommands: [] } })
    assert.equal(controls().length, 1)
    const detach = controls()[0]?.properties.onClick
    assert.ok(typeof detach === "function")
    detach()
    assert.deepEqual(mounted.detached(), ["query-1"])
    mounted.markBlock("tool:query-1")
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, false, false])
    assert.equal(controls().length, 1)
    assert.equal(controls()[0]?.closest(".tool")?.properties["data-find-block"], "tool:query-1")
  } finally { mounted.dispose() }
})
