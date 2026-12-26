import assert from "node:assert/strict"
import { test } from "node:test"

import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"

const { mountHeaderEditor }: typeof import("./header-editor-fixture.js") = await buildMemoryHostFixture(new URL("header-editor-fixture.tsx", import.meta.url))

test("the editor lists what shows and what does not, each with its reading or the reason that it does not show", () => {
  const ui = mountHeaderEditor(["money-spent", "context", "time"])
  try {
    ui.leaveOut(["context"])
    const lines = ui.lines() ?? []
    assert.deepEqual(lines.slice(0, 4), ["Shown, left to right", "Money spent: $0.50", "Context: no room at this width", "Time: no work yet"])
    assert.equal(lines[4], "Not shown")
    for (const line of ["Subscription value: ~$0.75", "Token speed: not measured yet", "Branch: beside the session title, when there is room"]) assert.ok(lines.indexOf(line) > 4, line)
    ui.leaveOut([])
    assert.equal(ui.lines()?.[2], "Context: 4%")
    assert.match(ui.text(), /TerminalTabs always shown/)
  } finally { ui.dispose() }
})

test("the editor names the project that it changes beside its title", () => {
  const ui = mountHeaderEditor()
  try {
    assert.equal(ui.title(), "Headertidewater")
    assert.deepEqual(ui.titleMark(), ["tidewater"])
  } finally { ui.dispose() }
})

test("a switch saves at once, shows the saved value, and keeps its row and focus between the groups", () => {
  const ui = mountHeaderEditor(["money-spent", "context"])
  try {
    const row = ui.row("Money spent")
    const toggle = ui.toggle("Money spent")
    toggle?.focus()
    ui.fire(toggle, "onClick")
    assert.deepEqual(ui.writes, [{ kind: "change-header", change: { kind: "remove", id: "money-spent" } }])
    assert.equal(toggle?.properties["aria-checked"], true, "the switch waits for the saved value")
    ui.publish(["context"])
    assert.equal(ui.row("Money spent"), row)
    assert.equal(toggle?.properties["aria-checked"], false)
    assert.equal(toggle?.ownerDocument.activeElement, toggle)
    ui.fire(toggle, "onClick")
    assert.deepEqual(ui.writes.at(-1), { kind: "change-header", change: { kind: "add", id: "money-spent" } })
  } finally { ui.dispose() }
})

test("a reading moves by touch and by arrow keys, and quick keys build on each other", async () => {
  const ui = mountHeaderEditor(["context", "money-spent", "time"])
  try {
    ui.drag("Time", 1, () => {
      assert.deepEqual(ui.orders(), { Time: 0, Context: 1, "Money spent": 2 }, "a drag places only the readings that show")
    })
    assert.deepEqual(ui.writes, [{ kind: "change-header", change: { kind: "move", id: "time", before: "context" } }])
    assert.deepEqual(ui.lines()?.slice(1, 4).map((line) => line.split(":")[0]), ["Time", "Context", "Money spent"])
    await ui.settle()
    ui.publish(["time", "context", "money-spent"])
    const handle = ui.handle("Time")
    assert.equal(handle?.properties["aria-label"], "Move Time, 1 of 3")
    ui.fire(handle, "onKeyDown", { key: "ArrowUp" })
    assert.equal(ui.writes.length, 1, "the first reading cannot move up")
    ui.fire(handle, "onKeyDown", { key: "ArrowDown" })
    ui.fire(handle, "onKeyDown", { key: "ArrowDown" })
    ui.fire(handle, "onKeyDown", { key: "ArrowDown" })
    assert.deepEqual(ui.writes.slice(1), [
      { kind: "change-header", change: { kind: "move", id: "time", before: "money-spent" } },
      { kind: "change-header", change: { kind: "move", id: "time", before: null } },
    ])
    ui.publish(["context", "time", "money-spent"])
    assert.equal(ui.handle("Time")?.properties["aria-label"], "Move Time, 3 of 3", "the first saved step does not undo the second")
    await ui.settle()
    assert.equal(ui.handle("Time")?.properties["aria-label"], "Move Time, 3 of 3", "nor when the second is saved and has not painted")
    ui.publish(["context", "money-spent", "time"])
    assert.equal(ui.handle("Time"), handle)
  } finally { ui.dispose() }
})

test("the header shows a move in the editor before its save lands, and both return when it is refused", async () => {
  const saved = Promise.withResolvers<{ kind: "notice"; severity: "warning"; message: string }>()
  const ui = mountHeaderEditor(["money-spent", "subscription-value"], { withHeader: true, saved: saved.promise })
  try {
    assert.deepEqual(ui.headerTexts(), ["$0.50", "~$0.75"])
    ui.fire(ui.handle("Subscription value"), "onKeyDown", { key: "ArrowUp" })
    assert.deepEqual(ui.headerTexts(), ["~$0.75", "$0.50"])
    assert.deepEqual(ui.lines()?.slice(1, 3), ["Subscription value: ~$0.75", "Money spent: $0.50"])
    saved.resolve({ kind: "notice", severity: "warning", message: "Refused" })
    await ui.settle()
    assert.deepEqual(ui.headerTexts(), ["$0.50", "~$0.75"])
    assert.deepEqual(ui.lines()?.slice(1, 3), ["Money spent: $0.50", "Subscription value: ~$0.75"])
  } finally { ui.dispose() }
})

test("a mouse drag moves a reading in the header while the editor is open, and saves once", async () => {
  const ui = mountHeaderEditor(["context", "money-spent", "time"], { withHeader: true, newChat: true })
  try {
    const readings = ui.headerNodes()
    const mouse = ui.scrim("mouse")
    mouse.down(250); mouse.move(120); mouse.move(10)
    assert.deepEqual(ui.headerOrders(), [1, 2, 0], "the header previews the drop, also of a placeholder")
    assert.deepEqual(ui.writes, [])
    mouse.up(10)
    assert.deepEqual(ui.writes, [{ kind: "change-header", change: { kind: "move", id: "time", before: "context" } }])
    assert.equal(ui.isOpen(), true, "the end of a drag does not close the editor")
    assert.deepEqual(ui.headerTexts(), ["00s", "0%", "$0.00"])
    assert.deepEqual(ui.lines()?.slice(1, 4).map((line) => line.split(":")[0]), ["Time", "Context", "Money spent"])
    assert.ok(ui.headerNodes()?.every((node) => readings?.includes(node)))
    await ui.settle()
    const outside = ui.scrim("mouse")
    outside.down(50); outside.move(280, 300); outside.up(280, 300)
    assert.equal(ui.writes.length, 2)
    assert.equal(ui.isOpen(), true, "nor does a drag that ends beside the header")
  } finally { ui.dispose() }
})

test("a press on the header's readings does nothing while the editor is open, and one beside them closes it", () => {
  const ui = mountHeaderEditor(["context", "money-spent"], { withHeader: true })
  try {
    const text = ui.text()
    for (const type of ["mouse", "touch"]) {
      const pointer = ui.scrim(type)
      for (const at of [50, 150, 210]) {
        assert.equal(pointer.down(at), true, "the focus stays in the editor")
        pointer.up(at)
        assert.equal(ui.isOpen(), true, `${type} at ${at}`)
      }
    }
    const finger = ui.scrim("touch")
    finger.down(150); finger.move(10)
    assert.deepEqual(ui.headerOrders(), [undefined, undefined], "a finger does not drag here")
    finger.up(10)
    assert.equal(ui.text(), text)
    assert.deepEqual(ui.writes, [])
    const mouse = ui.scrim("mouse")
    assert.equal(mouse.down(150, 200), false)
    mouse.up(150, 200)
    assert.equal(ui.isOpen(), false)
  } finally { ui.dispose() }
})

test("an editor that closes during a drag in the header drops the drag", () => {
  const ui = mountHeaderEditor(["context", "money-spent"], { withHeader: true })
  try {
    const mouse = ui.scrim("mouse")
    mouse.down(150); mouse.move(10)
    assert.deepEqual(ui.headerOrders(), [1, 0])
    ui.close()
    assert.deepEqual(ui.headerOrders(), [undefined, undefined])
    ui.open()
    const next = ui.scrim("mouse")
    next.down(150); next.move(10); next.up(10)
    assert.deepEqual(ui.writes, [{ kind: "change-header", change: { kind: "move", id: "money-spent", before: "context" } }])
  } finally { ui.dispose() }
})

test("the header previews every chosen reading of a new chat only while the editor is open", () => {
  const ui = mountHeaderEditor(undefined, { withHeader: true, newChat: true })
  try {
    const all = ["0%", "$0.00", "~$0.00", "00s", "… tok/s"]
    assert.deepEqual(ui.headerTexts(), all)
    assert.deepEqual(ui.placeholders(), all)
    assert.equal(ui.headerNodes()?.[0]?.properties["aria-label"], "Context: nothing in context yet")
    const [, spent] = ui.headerNodes() ?? []
    ui.publish(["money-spent", "time"])
    assert.deepEqual(ui.headerTexts(), ["$0.00", "00s"])
    ui.publish(["money-spent", "time", "context"])
    assert.deepEqual(ui.headerTexts(), ["$0.00", "00s", "0%"])
    assert.equal(ui.headerNodes()?.[0], spent, "a change keeps the control of a reading that stays")
    ui.open()
    assert.deepEqual(ui.headerTexts(), ["$0.00", "00s", "0%"], "a new editor in place of the open one keeps the preview")
    ui.close()
    assert.deepEqual(ui.headerTexts(), [])
  } finally { ui.dispose() }
})

test("the tab count takes whole numbers only, and Reset restores the readings and the count", async () => {
  const ui = mountHeaderEditor()
  try {
    ui.fire(ui.tabs(), "onClick")
    await ui.settle()
    const input = ui.tabsInput()
    ui.fire(input, "onInput", { currentTarget: { value: "1.5" } })
    assert.match(ui.text(), /Enter a whole number, 0 or more\./)
    ui.fire(input, "onInput", { currentTarget: { value: "0" } })
    ui.fire(input, "onKeyDown", { key: "Enter" })
    await ui.settle()
    ui.fire(ui.button("Reset to default"), "onClick")
    assert.deepEqual(ui.writes, [
      { kind: "set-header-tabs", count: 0 },
      { kind: "change-header", change: { kind: "reset" } },
      { kind: "set-header-tabs", count: 1 },
    ])
  } finally { ui.dispose() }
})
