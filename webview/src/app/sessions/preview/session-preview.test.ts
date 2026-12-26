import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import { readyCatalogRow } from "../../../../../tests/helpers/session-catalog.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"

const { mountPreview }: typeof import("./session-preview-fixture.js") = await buildMemoryHostFixture(new URL("session-preview-fixture.tsx", import.meta.url))

function clickIn(mounted: ReturnType<typeof mountPreview>) {
  return (label: string) => {
    const button = mounted.elements().find((node) => node.properties["aria-label"] === label && (!mounted.sheet() || mounted.sheet()?.contains(node)))
    assert.ok(button, label)
    const action = button.properties.onClick
    if (typeof action !== "function") throw new TypeError(label)
    action({ stopPropagation() {}, currentTarget: button })
  }
}

test("tab moves leave the canonical list alone and closing a tab closes only at rest", () => {
  // The pane shows a child of another chat, opened from a card of this one.
  const mounted = mountPreview(readyCatalogRow("away", "away"), true, false, { sessionId: "child", rootSessionId: "source", chatSessionId: "away" })
  const click = clickIn(mounted)
  const order = (key: string) => mounted.elements().flatMap((node) => node.properties[key] ?? [])
  try {
    assert.deepEqual(order("data-place"), ["front", "away"])
    assert.deepEqual(mounted.elements().filter((node) => node.properties["aria-current"] === true).map((node) => node.properties["aria-label"]), ["Switch to away"])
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
    const sheet = mounted.sheet()
    assert.ok(sheet)
    assert.match(sheet.textContent, /awayAbout away/)
    assert.match(sheet.textContent, /Unread.*Rename.*Close.*Delete/)
    await Bun.sleep(1)
    assert.deepEqual(mounted.selected, [])
    assert.deepEqual(mounted.writes, [])
    assert.equal(mounted.lanes.watching("away"), true)
    assert.deepEqual(mounted.reads, [{ type: "outputWindow", sessionId: "away", request: { range: { anchor: { kind: "tail" }, maxBlocks: 32, maxBytes: 262144 } } }])
    assert.match(mounted.text(), /Last reply in away/)
    assert.match(mounted.text(), /Check \[redacted secret\]/)
    assert.doesNotMatch(mounted.text(), /sk-aaa/)
    assert.match(mounted.text(), /500 tokens/)
    const viewport = () => mounted.elements().find((node) => node.properties["aria-label"] === "Latest steps")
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
    mounted.update({ ...chat, totalTokens: 700, totalsUpdating: true, admittedActions: ["chat.resume"] })
    assert.match(mounted.text(), /700 tokens · 12% contexttotals updating/)
    const mark = mounted.elements().find((node) => node.tag === "span" && node.textContent === "totals updating")
    assert.deepEqual(mark?.properties.style, { visibility: "visible" })
    assert.equal(viewport(), pane)
    mounted.update({ ...chat, totalTokens: 900, admittedActions: ["chat.resume"] })
    assert.match(mounted.text(), /900 tokens/)
    assert.deepEqual(mark?.properties.style, { visibility: "hidden" }, "the mark keeps its room, so the steps below stay in place")
    assert.ok(mark && mounted.elements().includes(mark))
    assert.equal(mounted.reads.length, 1)
    click("Resume and open away")
    assert.deepEqual(mounted.selected, ["away"])
    assert.deepEqual(mounted.writes.at(-1), { type: "chat.resume", sessionId: "away" })
    assert.equal(mounted.sheet(), undefined)
    mounted.setShown(false)
    assert.equal(mounted.lanes.watching("away"), false)
    mounted.append(" hidden")
    assert.doesNotMatch(mounted.text(), /hidden/)
    assert.deepEqual(mounted.listeners(), [0, false, false])
    mounted.lanes.open()
    assert.equal(mounted.reads.length, 1)
  } finally { mounted.dispose() }
})

test("the pointer tray watches detail only while open and swaps Interrupt for admitted Resume without reading output", () => {
  const chat = readyCatalogRow("away", "away")
  const mounted = mountPreview({ ...chat, admittedActions: ["chat.interrupt"] })
  const click = clickIn(mounted)
  try {
    const row = mounted.row()
    assert.equal(mounted.elements().find(node => node.properties["aria-label"] === "Preview away")?.parent?.properties.class, "session-row-actions")
    const enter = row.properties.onPointerEnter
    const leave = row.properties.onPointerLeave
    assert.ok(typeof enter === "function" && typeof leave === "function")
    enter({ pointerType: "mouse" })
    click("Interrupt away")
    assert.deepEqual(mounted.writes, [{ type: "chat.interrupt", sessionId: "away" }])
    mounted.update({ ...chat, admittedActions: [] })
    assert.doesNotMatch(row.textContent, /Resume|Interrupt/)
    mounted.update({ ...chat, admittedActions: ["chat.resume"] })
    assert.match(row.textContent, /ResumePreview/)
    click("Resume and open away")
    assert.deepEqual(mounted.writes.at(-1), { type: "chat.resume", sessionId: "away" })
    assert.deepEqual(mounted.selected, ["away"])
    assert.deepEqual(mounted.reads, [])
    leave()
    assert.deepEqual(mounted.listeners(), [0, false, false])
  } finally { mounted.dispose() }
})

test("a hold yields to swipes and scrolling, consumes its release, and opens the same sheet as right click", () => {
  jest.useFakeTimers()
  const mounted = mountPreview(readyCatalogRow("away", "away"))
  try {
    for (const [x, y] of [[-30, 0], [0, 40]] as const) {
      mounted.gesture("touchstart")
      mounted.gesture("touchmove", x, y)
      jest.advanceTimersByTime(600)
      assert.equal(mounted.sheet(), undefined)
      mounted.gesture("touchend")
    }
    mounted.gesture("touchstart")
    jest.advanceTimersByTime(500)
    assert.ok(mounted.sheet())
    assert.equal(mounted.gesture("touchend"), true)
    assert.deepEqual(mounted.selected, [])
    clickIn(mounted)("Close")
    assert.equal(mounted.gesture("contextmenu"), true)
    assert.ok(mounted.sheet())
    clickIn(mounted)("Open chat away")
    assert.deepEqual(mounted.selected, ["away"])
    assert.equal(mounted.sheet(), undefined)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("a preview returns to the same filtered Sessions sheet until Open chat exits both", () => {
  const media = globalThis.matchMedia
  Reflect.set(globalThis, "matchMedia", () => ({ matches: false }))
  const mounted = mountPreview(readyCatalogRow("away", "away"), false, true)
  try {
    const origin = mounted.sheet()
    const search = mounted.elements().find(node => node.properties["aria-label"] === "Search chats")
    const input = search?.properties.onInput
    assert.ok(typeof input === "function")
    input({ currentTarget: { value: "away" } })
    mounted.gesture("contextmenu")
    assert.notEqual(mounted.sheet(), origin)
    assert.ok(mounted.row().isConnected)
    clickIn(mounted)("Close")
    assert.equal(mounted.sheet(), origin)
    assert.equal(search?.properties.value, "away")
    mounted.gesture("contextmenu")
    clickIn(mounted)("Open chat away")
    assert.equal(mounted.sheet(), undefined)
    assert.deepEqual(mounted.selected, ["away"])
  } finally {
    mounted.dispose()
    if (media) Reflect.set(globalThis, "matchMedia", media)
    else Reflect.deleteProperty(globalThis, "matchMedia")
  }
})

test("a swiped tray waits for Resume evidence and its preview marks just that chat unread", () => {
  const chat = readyCatalogRow("away", "away")
  const mounted = mountPreview({ ...chat, admittedActions: [] })
  try {
    mounted.gesture("touchstart")
    mounted.gesture("touchmove", -210)
    mounted.gesture("touchend")
    assert.deepEqual(mounted.listeners(), [0, true, true])
    assert.doesNotMatch(mounted.row().textContent, /Resume/)
    mounted.update({ ...chat, admittedActions: ["chat.resume"] })
    assert.match(mounted.row().textContent, /Resume/)
    clickIn(mounted)("Preview away")
    clickIn(mounted)("Mark away unread")
    assert.deepEqual(mounted.marked, ["away"])
    assert.equal(mounted.sheet(), undefined)
    assert.deepEqual(mounted.listeners(), [0, false, false])
  } finally { mounted.dispose() }
})
