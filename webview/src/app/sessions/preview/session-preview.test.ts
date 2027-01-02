import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import { catalogRow, readyCatalogRow } from "../../../../../tests/helpers/session-catalog.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { tap } from "../../../test-support/render-ownership-host-fixture.js"

const { mountPreview }: typeof import("./session-preview-fixture.js") = await buildMemoryHostFixture(new URL("session-preview-fixture.tsx", import.meta.url))

/** The memory host has no media queries. A touch pointer leaves the search unfocused. */
function touchPointer(): Disposable {
  const media = globalThis.matchMedia
  Reflect.set(globalThis, "matchMedia", () => ({ matches: false }))
  return { [Symbol.dispose]() {
    if (media) Reflect.set(globalThis, "matchMedia", media)
    else Reflect.deleteProperty(globalThis, "matchMedia")
  } }
}

function clickIn(mounted: ReturnType<typeof mountPreview>) {
  return (label: string) => {
    const button = mounted.elements().find((node) => node.properties["aria-label"] === label && (!mounted.sheet() || mounted.sheet()?.contains(node)))
    assert.ok(button, label)
    const action = button.properties.onClick
    if (typeof action !== "function") throw new TypeError(label)
    action({ stopPropagation() {}, currentTarget: button })
  }
}

test("a listed preview reads only its chat, keeps its scroll, targets controls and releases its readers", async () => {
  const chat = readyCatalogRow("away", "away")
  const mounted = mountPreview({ ...chat, admittedActions: ["chat.interrupt"] })
  const click = clickIn(mounted)
  try {
    assert.deepEqual(mounted.listeners(), [0, false, false])
    click("Preview away")
    const sheet = mounted.sheet()
    assert.ok(sheet)
    assert.match(sheet.textContent, /^away/)
    assert.doesNotMatch(sheet.textContent, /Tab away/)
    await Bun.sleep(1)
    assert.deepEqual(mounted.selected, [])
    assert.deepEqual(mounted.writes, [])
    assert.equal(mounted.lanes.watching("away"), true)
    assert.deepEqual(mounted.reads, [{ type: "outputWindow", sessionId: "away", request: { range: { anchor: { kind: "tail" }, maxBlocks: 32, maxBytes: 262144 } } }])
    assert.match(mounted.text(), /Last reply in away/)
    assert.match(mounted.text(), /Check \[redacted secret\]/)
    assert.doesNotMatch(mounted.text(), /sk-aaa/)
    assert.match(mounted.text(), /500 tokens/)
    assert.match(sheet.textContent, /Mark unread.*Rename.*Close.*Delete/)
    const viewport = () => mounted.elements().find((node) => node.properties["aria-label"] === "Latest steps")
    const pane = viewport()
    assert.ok(pane)
    pane.scrollHeight = 300
    pane.clientHeight = 100
    pane.scrollTop = 17
    pane.focus()
    const reply = pane.children.find(node => node.textContent.includes("Last reply in away"))
    assert.ok(reply)
    const body = reply.children[0]
    assert.ok(body)
    mounted.append(" streamed **result** `src/a.ts` <script>alert(1)</script>")
    assert.equal(reply.children[0], body)
    assert.match(reply.textContent, /Last reply in away streamed <strong>result<\/strong> <a [^>]*data-file="src\/a.ts"[^>]*><code>a.ts<\/code><\/a> &lt;script&gt;/)
    assert.equal(viewport(), pane)
    assert.equal(pane.ownerDocument.activeElement, pane)
    assert.equal(pane.scrollTop, 17)
    click("Interrupt away")
    assert.deepEqual(mounted.writes, [{ type: "chat.interrupt", sessionId: "away" }])
    assert.deepEqual(mounted.selected, [])
    mounted.update({ ...chat, durationMs: 0, totalTokens: 0, totalCost: 0, totalBilledCost: 0, contextPercent: 0.4 })
    assert.doesNotMatch(mounted.text(), /0ms|0 tokens|0% of window|\$0\.00/)
    mounted.update({ ...chat, totalTokens: 700, admittedActions: ["chat.resume"] })
    assert.equal(viewport(), pane)
    assert.equal(pane.scrollTop, 17)
    assert.match(mounted.text(), /700 tokens/)
    mounted.update({ ...chat, totalTokens: 700, totalsUpdating: true, admittedActions: ["chat.resume"] })
    assert.match(mounted.text(), /700 tokens · 12% of windowtotals updating/)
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

test("a preview keeps the steps on screen while new ones arrive, and follows again from its end", async () => {
  const step = (index: number) => ({ kind: "text" as const, id: `s${index}`, content: `step ${index}.`, timestamp: index })
  const mounted = mountPreview(readyCatalogRow("away", "away"), false, undefined, true, Array.from({ length: 32 }, (_, index) => step(index)))
  try {
    clickIn(mounted)("Preview away")
    await Bun.sleep(1)
    const pane = mounted.elements().find((node) => node.properties["aria-label"] === "Latest steps")!
    const steps = () => pane.children.filter(node => String(node.properties.class).includes("peek-step"))
    assert.equal(steps().length, 32)
    Object.assign(pane, { scrollHeight: 640, clientHeight: 100, scrollTop: 120 })
    Object.assign(pane.properties, { rectTop: 0, rectHeight: 100 })
    for (const [index, node] of steps().entries()) Object.assign(node.properties, { rectTop: index * 20 - 120, rectHeight: 20 })
    const read = steps()[6]!
    for (let index = 32; index < 50; index += 1) mounted.step(step(index))
    assert.ok(steps().includes(read), "a step that the person reads must stay")
    assert.equal(pane.scrollTop, 120)
    assert.doesNotMatch(pane.textContent, /step 49\./)
    pane.scrollTop = 540
    const scroll = pane.properties.onScroll
    assert.ok(typeof scroll === "function")
    scroll()
    await Bun.sleep(1)
    assert.match(pane.textContent, /step 49\./)
    mounted.step(step(50))
    assert.match(pane.textContent, /step 50\./)
  } finally { mounted.dispose() }
})

test("a preview says once why its first read failed, and Retry shows the steps", async () => {
  jest.useFakeTimers()
  const mounted = mountPreview(readyCatalogRow("away", "away"))
  const pane = () => mounted.elements().find((node) => node.properties["aria-label"] === "Latest steps")!
  const settle = async () => {
    for (let turn = 0; turn < 100; turn += 1) {
      jest.advanceTimersByTime(1_000)
      await Promise.resolve()
    }
  }
  try {
    mounted.failReads("the read timed out")
    clickIn(mounted)("Preview away")
    assert.equal(pane().textContent, "Reading…")
    await settle()
    assert.equal(pane().textContent, "Could not read this session: the read timed out Retry")
    mounted.failReads(undefined)
    const retry = mounted.elements().find((node) => node.tag === "button" && node.textContent === "Retry")
    assert.ok(retry)
    retry.click()
    await settle()
    assert.match(pane().textContent, /Last reply in away/)
    assert.doesNotMatch(pane().textContent, /Could not read/)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("a preview keeps its steps and the reader's place through a failed reread and an equal answer", async () => {
  jest.useFakeTimers()
  const mounted = mountPreview(readyCatalogRow("away", "away"), false, undefined, true, Array.from({ length: 5 }, (_, index) => ({ kind: "text", id: `s${index}`, content: `step ${index}.`, timestamp: index })))
  const settle = async () => {
    for (let turn = 0; turn < 100; turn += 1) {
      jest.advanceTimersByTime(1_000)
      await Promise.resolve()
    }
  }
  try {
    clickIn(mounted)("Preview away")
    await settle()
    const pane = mounted.elements().find((node) => node.properties["aria-label"] === "Latest steps")!
    const steps = () => pane.children.filter(node => String(node.properties.class).includes("peek-step"))
    const shown = steps()
    const bodies = shown.map((node) => node.children[0])
    assert.equal(shown.length, 5)
    Object.assign(pane, { scrollHeight: 500, clientHeight: 100, scrollTop: 120 })
    Object.assign(pane.properties, { rectTop: 0, rectHeight: 100 })
    for (const [index, node] of shown.entries()) Object.assign(node.properties, { rectTop: index * 100 - 120, rectHeight: 100 })
    const kept = (when: string) => {
      const now = steps()
      assert.equal(now.length, 5, when)
      assert.ok(now.every((node, index) => node === shown[index] && node.children[0] === bodies[index]), `${when} must keep the step nodes`)
      assert.equal(pane.scrollTop, 120, when)
    }
    mounted.failReads("the read timed out")
    mounted.lanes.end()
    mounted.lanes.open()
    await settle()
    kept("a failed reread")
    assert.match(mounted.sheet()!.textContent, /Not updated: the read timed out/)
    mounted.failReads(undefined)
    const reads = mounted.reads.length
    const retry = mounted.elements().find((node) => node.tag === "button" && node.textContent === "Retry")
    assert.ok(retry)
    retry.click()
    kept("a running reread")
    await settle()
    assert.equal(mounted.reads.length, reads + 1)
    assert.doesNotMatch(mounted.sheet()!.textContent, /Not updated|Updating…/)
    kept("an equal answer")
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("a preview reads its first totals in the stats line and keeps them while they are read again", async () => {
  const mounted = mountPreview(catalogRow("away", "away"))
  try {
    clickIn(mounted)("Preview away")
    await Bun.sleep(1)
    const stats = mounted.elements().find((node) => node.properties.class === "peek-stats")
    assert.ok(stats)
    assert.equal(stats.textContent, "Reading…")
    assert.equal(stats.children.find((node) => node.textContent === "Reading…")?.properties["aria-busy"], "true")
    mounted.update(readyCatalogRow("away", "away"))
    assert.match(stats.textContent, /500 tokens · 12% of window/)
    assert.doesNotMatch(stats.textContent, /Reading/)
    const line = stats.children.find((node) => node.textContent.includes("500 tokens"))
    mounted.update(catalogRow("away", "away"))
    assert.match(stats.textContent, /500 tokens/)
    assert.match(mounted.sheet()!.textContent, /Updating…/)
    mounted.update(readyCatalogRow("away", "away", { totalTokens: 900 }))
    assert.match(stats.textContent, /900 tokens/)
    assert.equal(stats.children.find((node) => node.textContent.includes("900 tokens")), line, "new totals change the words of the same node")
    assert.ok(mounted.elements().includes(stats))
    assert.doesNotMatch(mounted.sheet()!.textContent, /Updating…/)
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
  const mounted = mountPreview(readyCatalogRow("away", "away", { diffStats: { added: 5, modified: 1, removed: 7 } }))
  try {
    assert.doesNotMatch(mounted.row().textContent, /\+5|~1|-7/)
    for (const [x, y] of [[-30, 0], [0, 40]] as const) {
      mounted.gesture("touchstart")
      mounted.gesture("touchmove", x, y)
      jest.advanceTimersByTime(600)
      assert.equal(mounted.sheet(), undefined)
      mounted.gesture("touchend")
    }
    mounted.gesture("touchstart")
    jest.advanceTimersByTime(500)
    assert.match(mounted.sheet()?.textContent ?? "", /\+5~1-7/)
    assert.equal(mounted.gesture("touchend"), true)
    assert.deepEqual(mounted.selected, [])
    clickIn(mounted)("Close")
    assert.equal(mounted.gesture("contextmenu"), true)
    assert.ok(mounted.sheet())
    clickIn(mounted)("Open session away")
    assert.deepEqual(mounted.selected, ["away"])
    assert.equal(mounted.sheet(), undefined)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("a preview returns to the same filtered Sessions sheet until Open session exits both", () => {
  using _pointer = touchPointer()
  const mounted = mountPreview(readyCatalogRow("away", "away"), true)
  try {
    const origin = mounted.sheet()
    assert.deepEqual(mounted.elements().filter(node => node.properties.class === "session-group-label").map(node => node.textContent), ["Recent"], "each session is listed once, with no group of open ones")
    const search = mounted.elements().find(node => node.properties["aria-label"] === "Search sessions")
    const input = search?.properties.onInput
    assert.ok(typeof input === "function")
    input({ currentTarget: { value: "tab away" } })
    mounted.gesture("contextmenu")
    assert.notEqual(mounted.sheet(), origin)
    assert.ok(mounted.row().isConnected)
    clickIn(mounted)("Close")
    assert.equal(mounted.sheet(), origin)
    assert.equal(search?.properties.value, "tab away")
    mounted.gesture("contextmenu")
    clickIn(mounted)("Open session away")
    assert.equal(mounted.sheet(), undefined)
    assert.deepEqual(mounted.selected, ["away"])
  } finally { mounted.dispose() }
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

test("foreign run requests use the destination and block repeat taps until a failed open clears", async () => {
  const mounted = mountPreview(readyCatalogRow("away", "away"), false, "rail", false)
  const click = clickIn(mounted)
  try {
    assert.match(mounted.text(), /Reading…/)
    assert.doesNotMatch(mounted.text(), /Loading/)
    assert.doesNotMatch(mounted.text(), /No sessions yet/)
    const chat = feedChat("front", { title: "Elsewhere", working: true, control: "interrupt" })
    mounted.setProjects([feedProject("remote", [chat])])
    const row = mounted.elements().find(node => node.properties.role === "option")
    const enter = row?.properties.onPointerEnter
    assert.ok(row && typeof enter === "function")
    enter({ pointerType: "mouse" })
    mounted.failNextOpen()
    click("Interrupt Elsewhere")
    row.click()
    assert.match(mounted.text(), /Opening remote/)
    assert.deepEqual(mounted.opened, [["remote", { kind: "session", sessionId: "front", action: "interrupt" }]])
    await Promise.resolve()
    assert.doesNotMatch(mounted.text(), /Opening remote/)
    assert.match(mounted.reports.join(" "), /Try again/)
    click("Preview Elsewhere")
    const sheet = mounted.sheet()
    assert.ok(sheet)
    assert.match(sheet.textContent, /Interrupt/)
    mounted.setProjects([feedProject("remote", [{ ...chat, working: false, control: undefined }])])
    assert.doesNotMatch(mounted.text(), /Resume|Interrupt/)
    // The turn is cut, and an agent that it started works on.
    mounted.setProjects([feedProject("remote", [{ ...chat, working: true, control: "resume" }])])
    assert.doesNotMatch(mounted.text(), /Interrupt/)
    assert.ok(mounted.sheet() === sheet && mounted.elements().includes(row))
    assert.match(sheet.textContent, /Resume/)
    assert.match(row.textContent, /Resume/)
    click("Resume and open Elsewhere")
    assert.match(sheet.textContent, /Opening remote/)
    assert.deepEqual(mounted.opened.at(-1), ["remote", { kind: "session", sessionId: "front", action: "resume" }])
    assert.deepEqual(mounted.listeners(), [0, false, false])
    assert.deepEqual(mounted.writes, [])
    assert.deepEqual(mounted.selected, [])
    assert.deepEqual(mounted.reads, [])
  } finally { mounted.dispose() }
})

for (const surface of ["rail", "screen", "sheet"] as const) {
  test(`${surface} keeps its rows, their focus and an open tray when the account feed names the projects`, async () => {
    using _pointer = touchPointer()
    const mounted = mountPreview(readyCatalogRow("away", "away"), surface === "sheet", surface)
    try {
      const rows = () => mounted.elements().filter(node => node.properties.role === "option")
      const reveal = () => mounted.row().properties.style
      const before = rows()
      assert.deepEqual(before.map(node => node.dataset.session), ["away", "front"])
      const preview = mounted.elements().find(node => node.properties["aria-label"] === "Preview away")
      assert.ok(preview)
      preview.focus()
      mounted.gesture("touchstart")
      mounted.gesture("touchmove", -330)
      mounted.gesture("touchend")
      const open = reveal()
      assert.deepEqual(open, { "--session-reveal": "320px" })
      const other = feedProject("remote", [feedChat("elsewhere", { title: "Elsewhere" })])
      // The feed names every project before it has listed the chats of one.
      mounted.setProjects([feedProject("local", [], { state: { kind: "open" }, attended: true, chats: { kind: "reading" } }), other])
      await mounted.settle()
      assert.deepEqual(rows().map(node => node.dataset.session), ["away", "front", "elsewhere"])
      assert.ok(before.every(node => rows().includes(node)), "the attached project's rows stand until the feed has listed them")
      assert.match(mounted.text(), /Recent.*away.*front.*remote.*Elsewhere/, "a heading waits, because it would move the open tray")
      assert.equal(preview.ownerDocument.activeElement, preview)
      assert.deepEqual(reveal(), open)
      assert.doesNotMatch(mounted.text(), /Reading…/)
      const chats = [feedChat("away", { title: "Renamed away", lastActiveAt: 9 }), feedChat("front")]
      mounted.setProjects([feedProject("local", chats, { state: { kind: "open" }, attended: true }), other])
      await mounted.settle()
      assert.match(mounted.text(), /Recent.*Renamed away.*remote.*Elsewhere/)
      assert.ok(before.every(node => rows().includes(node)), "a listed chat patches its row")
      assert.equal(preview.ownerDocument.activeElement, preview)
      assert.deepEqual(reveal(), open)
      mounted.setProjects([feedProject("local", chats.map(chat => ({ ...chat })), { state: { kind: "open" }, attended: true }), other])
      await mounted.settle()
      assert.ok(before.every(node => rows().includes(node)), "an equal list rebuilds nothing")
      mounted.gesture("touchstart")
      mounted.gesture("touchmove", 330)
      mounted.gesture("touchend")
      assert.match(mounted.text(), /local.*Renamed away.*front.*remote.*Elsewhere/)
      assert.ok(before.every(node => rows().includes(node)), "the rows keep their nodes as the list files them again")
    } finally { mounted.dispose() }
  })

  test(`${surface} keeps project identity across row moves, preview, actions and scope changes`, async () => {
    using _pointer = touchPointer()
    const mounted = mountPreview(readyCatalogRow("away", "away"), surface === "sheet", surface)
    try {
      const chat = feedChat("front", { title: "Here" })
      const local = feedProject("local", [chat], { state: { kind: "open" }, attended: true })
      const empty = feedProject("unused", [], { state: { kind: "failed", error: "/private/path" } })
      const other = { ...chat, title: "Elsewhere", diffStats: { added: 14, modified: 1, removed: 0 } }
      const rest = Array.from({ length: 6 }, (_, index) => ({ ...chat, id: `s${index}`, title: `History ${index}` }))
      const remote = feedProject("remote", [{ ...other, working: true, step: "Checking updates" }, ...rest], { colorSlot: 0 })
      mounted.setProjects([empty, local, remote])
      assert.match(mounted.text(), /Studio.*3 projects/)
      assert.match(mounted.text(), /unusedUnavailable/)
      assert.doesNotMatch(mounted.text(), /private\/path/)
      // An asleep project says so in its block and its name, every other state in a word.
      assert.doesNotMatch(mounted.text(), /asleep/i)
      const headings = mounted.elements().filter(node => node.properties.class === "session-project")
      assert.deepEqual(headings.map(node => node.properties["data-state"]), ["asleep", "open", "failed"])
      const names = mounted.elements().filter(node => node.tag === "button" && node.properties.class === "session-project-name")
      const spoken = ["Change color for remote, asleep", "Change color for local", "Change color for unused"]
      assert.deepEqual(names.map(node => node.properties["aria-label"]), spoken)
      assert.deepEqual(names.map(node => node.properties.title), spoken)
      assert.equal(mounted.elements().some(node => node.properties["aria-label"] === "Remove local from list"), false)
      assert.match(mounted.text(), /Working.*Elsewhere.*remote.*Checking updates/)
      assert.doesNotMatch(mounted.text(), /\+14|~1/)
      const row = () => mounted.elements().find(node => node.properties.role === "option" && node.textContent.includes("Elsewhere"))
      const first = row()
      assert.ok(first)
      assert.equal(first.properties["aria-selected"], false)
      assert.equal(mounted.elements().filter(node => node.properties["aria-selected"] === true).length, 1)
      const click = clickIn(mounted)
      const heading = mounted.elements().find(node => node.parent?.properties.class === "session-project-name" && node.textContent === "remote")
      const tag = mounted.elements().find(node => node.properties.class === "session-project-tag")
      const title = mounted.elements().find(node => node.properties.class === "session-title" && node.textContent === "Elsewhere")
      assert.ok(heading && tag && title)
      assert.deepEqual(heading.properties.style, { "--project-color": "var(--fw-project-0)" })
      assert.deepEqual(tag.properties.style, heading.properties.style)
      assert.equal(title.properties.style, undefined)
      click("Change color for remote, asleep")
      assert.match(mounted.sheet()?.textContent ?? "", /PurpleCurrent/)
      assert.deepEqual(mounted.elements().find(node => node.parent?.properties.class === "sheet-row-label" && node.textContent === "Mint")?.properties.style, { "--project-color": "var(--fw-project-1)" })
      const mint = mounted.elements().find(node => node.tag === "button" && node.textContent === "Mint")
      assert.ok(mint)
      mint.click()
      assert.equal(heading.parent?.properties["aria-busy"], true)
      click("Change color for remote, asleep")
      assert.ok(!mounted.sheet()?.textContent.includes("Purple"))
      await Bun.sleep(1)
      assert.deepEqual(mounted.colors, [["remote", 1]])
      assert.deepEqual(mounted.opened, [])
      mounted.setProjects([local, { ...remote, colorSlot: 1 }, empty])
      assert.ok([heading, tag, title].every(node => mounted.elements().includes(node)))
      assert.deepEqual(tag.properties.style, { "--project-color": "var(--fw-project-1)" })
      assert.deepEqual(heading.properties.style, tag.properties.style)
      click("New session")
      assert.match(mounted.sheet()?.textContent ?? "", /Start in/)
      const destination = mounted.elements().find(node => node.parent?.properties.class === "sheet-row-label" && node.textContent === "remote")
      assert.deepEqual(destination?.properties.style, heading.properties.style)
      const chooseRemote = () => {
        const choice = mounted.elements().find(node => node.tag === "button" && node.textContent === "remoteAsleep")
        assert.ok(choice)
        choice.click()
      }
      chooseRemote()
      await Promise.resolve()
      assert.deepEqual(mounted.opened.pop(), ["remote", { kind: "new" }])
      first.click()
      await Promise.resolve()
      assert.deepEqual(mounted.opened.pop(), ["remote", { kind: "session", sessionId: "front" }])
      click("Preview Elsewhere")
      assert.match(mounted.sheet()?.textContent ?? "", /remote.*\+14~1.*Checking updates/)
      for (const [diffStats, expected] of [
        [{ added: 1, modified: 0, removed: 0 }, "+1"],
        [{ added: 0, modified: 2, removed: 0 }, "~2"],
        [{ added: 0, modified: 0, removed: 3 }, "-3"],
        [{ added: 0, modified: 0, removed: 0 }, ""],
      ] as const) {
        mounted.setProjects([local, feedProject("remote", [{ ...other, working: true, diffStats }, ...rest]), empty])
        assert.equal(mounted.elements().find(node => node.properties.class === "peek-stats")?.textContent, expected)
      }
      assert.deepEqual(mounted.listeners(), [0, false, false])
      assert.deepEqual(mounted.reads, [])
      const live = mounted.elements().find(node => node.tag === "button" && node.textContent === "Live preview")
      assert.ok(live)
      live.click()
      await Promise.resolve()
      assert.deepEqual(mounted.opened.pop(), ["remote", { kind: "session", sessionId: "front", action: "preview" }])
      click("Close")
      const mark = mounted.elements().find(node => node.properties.class === "session-mark" && first.contains(node))
      assert.ok(mark)
      click("Pin Elsewhere")
      assert.equal(mark.properties["aria-label"], "Working")
      const renamed = { ...feedProject("remote", [...rest, other]), label: "Renamed", colorSlot: 1 }
      mounted.setProjects([empty, local, renamed])
      assert.ok(row() === first && first.contains(mark))
      assert.equal(mark.textContent, "★")
      assert.doesNotMatch(mounted.text(), /Working/)
      assert.equal(mounted.elements().filter(node => node.properties["aria-label"] === "Pinned").length, 1)
      const enter = first.properties.onPointerEnter
      assert.ok(typeof enter === "function")
      enter({ pointerType: "mouse" })
      assert.deepEqual(mounted.listeners(), [0, false, false])
      click("Rename Elsewhere")
      await Promise.resolve()
      click("New session in Renamed")
      assert.deepEqual(mounted.opened, [["remote", { kind: "session", sessionId: "front", action: "rename" }], ["remote", { kind: "new" }]])
      assert.deepEqual(mounted.selected, [])
      click("Remove unused from list")
      await Promise.resolve()
      assert.deepEqual(mounted.forgotten, ["unused"])
      assert.match(mounted.reports.join(" "), /again/)
      assert.doesNotMatch(mounted.text(), /History 5/)
      const more = () => mounted.elements().find(node => node.properties["aria-label"] === "View all 7 sessions in Renamed")
      const viewport = more()?.closest(".rail-list, .sheet-body")
      assert.ok(viewport)
      viewport.scrollTop = 123
      click("View all 7 sessions in Renamed")
      assert.equal(viewport.scrollTop, 0)
      const scopedName = mounted.elements().find(node => node.textContent === "Renamed" &&
        (surface === "sheet" ? node.tag === "span" : node.properties.class === "toolbar-title-text"))
      assert.ok(scopedName)
      assert.deepEqual(scopedName.properties.style, { "--project-color": "var(--fw-project-1)" })
      mounted.setProjects([empty, local, { ...renamed, colorSlot: 2 }])
      assert.ok(mounted.elements().includes(scopedName))
      assert.deepEqual(scopedName.properties.style, { "--project-color": "var(--fw-project-2)" })
      if (surface === "sheet") {
        const sheetTitle = mounted.elements().find(node => node.properties.class === "sheet-title")
        assert.equal(sheetTitle?.textContent, "Renamed · 7 sessions")
        assert.equal(sheetTitle?.properties.style, undefined)
      }
      const back = mounted.elements().find(node => node.properties["aria-label"] === "All projects" || (node.tag === "button" && node.textContent === "Back"))?.properties.onClick
      assert.ok(typeof back === "function")
      back()
      assert.equal(viewport.scrollTop, 123)
      assert.ok(viewport.ownerDocument.activeElement === more())
      click("View all 7 sessions in Renamed")
      assert.match(mounted.text(), /History 5/)
      const input = mounted.elements().find(node => node.properties["aria-label"] === "Search this project")
      const search = input?.properties.onInput
      assert.ok(typeof search === "function")
      search({ currentTarget: { value: "Here" } })
      assert.match(mounted.text(), /No sessions match/)
      back()
      assert.equal(input?.properties.value, "")
      assert.equal(viewport.scrollTop, 123)
      assert.ok(viewport.ownerDocument.activeElement === more())
      click("View all 7 sessions in Renamed")
      search({ currentTarget: { value: "Here" } })
      const messages = mounted.elements().find(node => node.tag === "button" && node.textContent === "Search messages in this project")
      assert.ok(messages)
      messages.click()
      assert.deepEqual(mounted.opened.at(-1), ["remote", { kind: "search", query: "Here" }])
      click("Search all projects")
      assert.equal(input?.properties.value, "Here")
      assert.match(mounted.text(), /Here.*local/)
      search({ currentTarget: { value: "Elsewhere" } })
      assert.deepEqual(mounted.elements().find(node => node.properties.class === "session-project-tag")?.properties.style, { "--project-color": "var(--fw-project-2)" })
      // A question elsewhere: one tap on Answer opens its project and session, once.
      search({ currentTarget: { value: "" } })
      await Bun.sleep(1) // The search request above still holds its project open.
      mounted.opened.length = 0
      const resting = row()
      assert.ok(resting)
      assert.equal(resting.properties["data-tier"], undefined)
      mounted.setProjects([local, feedProject("remote", [{ ...other, question: { openedAt: 1, line: "" } }, ...rest]), empty])
      assert.ok(row() === resting, "the question moves the same row")
      assert.equal(resting.properties["data-tier"], "ask")
      assert.match(resting.textContent, /Waiting for an answer/)
      const answer = mounted.elements().find(node => node.properties["aria-label"] === "Answer Elsewhere")
      assert.ok(answer)
      tap(answer)
      await Promise.resolve()
      assert.deepEqual(mounted.opened, [["remote", { kind: "session", sessionId: "front" }]])
    } finally { mounted.dispose() }
  })
}
