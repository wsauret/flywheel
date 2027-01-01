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

const childButtons = (mounted: ReturnType<typeof mountToolGroup>) => {
  const header = mounted.header()
  return mounted.elements().filter(node => node.tag === "button" && node.parent?.properties.class === "tool-head" && node !== header && node.properties["aria-expanded"] !== undefined)
}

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

const failed = (call: FrontendToolEntry): FrontendToolEntry => ({ ...call, status: "error", errorMessage: "No such table" })
const detached = (call: FrontendToolEntry): FrontendToolEntry => ({ ...call, background: true })
const failures = (mounted: ReturnType<typeof mountToolGroup>) => mounted.elements().filter(node => node.properties.class === "line-failures").map(node => node.textContent)

test("scattered failures stay in one closed line, which states how many failed and no reason", () => {
  const measure = (index: number) => query(index, { presentation: { name: "Bash", summary: "Measure one folder", detail: `du -sk ${index}` } })
  const calls = Array.from({ length: 390 }, (_, index) => index % 13 === 7 ? { ...measure(index), exitCode: 1 } : index === 100 ? failed(measure(index)) : measure(index))
  const mounted = mountToolGroup(calls)
  try {
    assert.deepEqual(childButtons(mounted).map(node => node.textContent), ["▸BashMeasure one folder×390(31 failed)"])
    assert.doesNotMatch(mounted.text(), /No such table|exit 1/)
    toggleChild(mounted)
    const rows = childButtons(mounted).map(node => node.textContent)
    assert.equal(rows.length, 391)
    assert.deepEqual(rows.slice(7, 10), ["▸BashMeasure one folder", "▸BashMeasure one folderexit 1", "▸BashMeasure one folder"])
    assert.equal(mounted.text().match(/No such table/g)?.length, 1)
  } finally { mounted.dispose() }
})

test("a call that fails changes only the text of its line, closed or open", () => {
  const calls = (settling: FrontendToolEntry) => [query(0), query(1), settling, query(3)]
  const mounted = mountToolGroup(calls(query(2, { status: "pending" })))
  try {
    const [button] = childButtons(mounted)
    assert.equal(mounted.liveMarkers(), 2)
    mounted.publish({ blocks: calls(failed(query(2))) })
    assert.deepEqual(childButtons(mounted), [button])
    assert.equal(mounted.liveMarkers(), 0)
    assert.deepEqual(failures(mounted), ["(1 failed)"])
    assert.doesNotMatch(mounted.text(), /No such table/)
    mounted.publish({ blocks: calls(query(2, { status: "pending" })) })
    assert.deepEqual(failures(mounted), [])
    toggleChild(mounted)
    toggleChild(mounted, 2)
    const rows = childButtons(mounted)
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: calls(failed(query(2))) })
    assert.deepEqual(childButtons(mounted), rows)
    assert.deepEqual(rows.map(node => node.properties["aria-expanded"]), [true, false, true, false, false])
    assert.ok(mounted.elements().includes(body))
    assert.match(mounted.text(), /×4.*\(1 failed\).*No such table/)
  } finally { mounted.dispose() }
})

test("a closed line of reads states how many failed above each reason", () => {
  const read = (id: string) => query(0, { id, name: "read", action: "file_read", presentation: { name: "Read", detail: `${id}.ts` } })
  const mounted = mountToolGroup([read("a"), { ...read("b"), status: "error", errorMessage: "No such file or directory", presentation: { name: "Read", detail: "src/b.ts" },
    content: "" }, read("c")])
  try {
    assert.deepEqual(childButtons(mounted).map(node => node.textContent), ["▸Reada.ts, b.ts, c.ts(1 failed)"])
    assert.match(mounted.text(), /b\.ts: No such file or directory/)
    toggleChild(mounted)
    assert.match(mounted.text(), /src\/b\.ts/)
    assert.equal(mounted.text().match(/No such file or directory/g)?.length, 1)
  } finally { mounted.dispose() }
})

test("a single missing read states its path and failure once", () => {
  const read = query(0, { name: "read", action: "file_read", presentation: { name: "Read", detail: "src/invoices.ts" }, content: "" })
  const mounted = mountToolGroup([{ ...read, status: "error", errorMessage: "No such file" }])
  try {
    assert.match(mounted.text(), /src\/invoices\.ts/)
    assert.equal(mounted.text().match(/invoices\.ts/g)?.length, 1)
    assert.equal(mounted.text().match(/No such file/g)?.length, 1)
  } finally { mounted.dispose() }
})

test("a call in the middle of a line that goes to the background gets its own row and leaves the calls on both sides counted", () => {
  const calls = [query(0), query(1), query(2, { status: "pending" }), query(3), query(4)]
  const mounted = mountToolGroup(calls)
  try {
    const counts = () => mounted.elements().filter(node => node.properties.class === "line-count").map(node => node.textContent)
    const button = childButtons(mounted)[0]
    assert.deepEqual(counts(), ["×5"])
    assert.equal(mounted.liveMarkers(), 2)
    toggleChild(mounted)
    mounted.publish({ blocks: [query(0), query(1), detached(query(2)), query(3), query(4)] })
    assert.deepEqual(counts(), ["×2", "×2"])
    assert.equal(childButtons(mounted)[0], button)
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, false, false, false, true, false, false], "both parts of the opened line stay open")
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

// PI-INTERACTION-139
test("a closed line of a script's shell calls keeps the place of its control between two calls", () => {
  const script = (extra: Partial<RunningEntry> = {}) => query(9, { id: "script", name: "code", status: "pending", presentation: { name: "Code", detail: "for (const step of steps)" }, ...extra })
  const calls = [query(0), query(1)]
  const status = (held: readonly string[]) => ({ activeForegroundBashToolCallIds: held, processorHeldToolCallIds: [], activeBackgroundCommands: [] })
  const mounted = mountToolGroup([script(), ...calls])
  const controls = () => mounted.elements().filter(node => String(node.properties.class).split(" ").includes("tool-action"))
  try {
    const [reserved, ...others] = controls()
    assert.ok(reserved)
    assert.deepEqual(others, [])
    assert.equal(reserved.properties.class, "tool-action reserved")
    assert.equal(reserved.textContent, "Detach", "the place is as wide as the control")
    assert.equal(reserved.parent?.properties.class, "tool-actions")
    assert.deepEqual([reserved.properties.disabled, reserved.properties["aria-hidden"], reserved.properties.onClick], [true, "true", undefined])
    mounted.publish({ blocks: [script(), ...calls, query(2, { status: "pending" })], processStatus: status(["query-2"]) })
    assert.deepEqual(controls().map(node => [node.properties.class, node.textContent, node.properties.disabled]), [["tool-action", "Detach", undefined]])
    mounted.publish({ blocks: [script(), ...calls, query(2)], processStatus: status([]) })
    assert.equal(controls()[0]?.properties.class, "tool-action reserved")
    toggleChild(mounted)
    assert.deepEqual(controls(), [], "an open line leaves the controls to its calls")
    toggleChild(mounted)
    mounted.publish({ blocks: [script({ status: "completed" }), ...calls, query(2)] })
    assert.deepEqual(controls(), [], "no call can join after the script ends")
  } finally { mounted.dispose() }
})

const isClosedContinuation = (classes: unknown) => typeof classes === "object" && classes !== null
  && "line-continuation" in classes && classes["line-continuation"] === true && !("open" in classes && classes.open === true)

/** A reader away from the tail with a view of 400 px and a transcript row at `rowTop` that holds
 *  a group 8 px below its top. Each call is a row of 23 px, the first one 30 px below the top of
 *  the group. The places on screen are those of the reader at READING, and the rows move with
 *  the scroll offset, as in a browser. */
const READING = 500
async function mountReader(blocks: readonly FrontendToolEntry[], open: readonly string[] = [], rowTop = 40) {
  const mounted = mountToolGroup([INTRO, ...blocks], { sessionId: "render-ownership", following: false, top: { index: 0, offset: 0 }, open: [...open] })
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  const viewport = mounted.viewport()
  const [above, group] = mounted.rows().map(row => row.node)
  assert.ok(viewport && above && group)
  Object.assign(viewport, { scrollHeight: 5000, clientHeight: 400 })
  viewport.properties.rectHeight = 400
  const put = (node: typeof group, top: number, rectHeight: number) => {
    Object.defineProperty(node.properties, "rectTop", { configurable: true, enumerable: true, get: () => top + READING - viewport.scrollTop })
    Object.assign(node.properties, { rectHeight, rectWidth: 100 })
  }
  put(above, -200, rowTop + 190)
  put(group, rowTop, 600)
  const call = (id: string) => {
    const node = mounted.elements().find(element => element.properties["data-find-block"] === `tool:${id}`)
    assert.ok(node)
    return node
  }
  /** Lays the calls out one under the other, each as high as the rows it shows and its
   *  opened output, which the 22 px of a failure's reason come above. A call that a closed
   *  line hides has no height. */
  const layOut = (ids: readonly string[], outputs: { readonly [id: string]: number } = {}) => {
    let top = 30
    for (const id of ids) {
      const hidden = isClosedContinuation(call(id).properties.classList)
      const heads = hidden ? [] : call(id).children.filter(node => String(node.properties.class).split(" ").includes("tool-head"))
      for (const [index, head] of heads.entries()) {
        head.properties.offsetTop = index * 23
        put(head, rowTop + 8 + top + index * 23, 23)
      }
      const outputTop = heads.length * 23 + (outputs[id] && call(id).children.some(node => node.properties.class === "tool-error") ? 22 : 0)
      const output = call(id).children.find(node => node.properties.class === "tool-body")
      if (output) output.properties.offsetTop = outputTop
      const height = outputTop + (outputs[id] ?? 0)
      call(id).properties.offsetTop = top
      put(call(id), rowTop + 8 + top, height)
      top += height
    }
  }
  const scroll = viewport.properties.onScroll
  if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
  /** The reader scrolls to READING once the page has rendered the layout. */
  const read = () => {
    mounted.mutate()
    viewport.scrollTop = READING
    scroll()
  }
  return { mounted, viewport, call, layOut, scroll, read }
}

const INTRO = { kind: "text", id: "intro", content: "Intro", timestamp: 0 } as const
const step = (id: string, extra: Partial<RunningEntry> = {}) => query(0, { id, presentation: { name: "Bash", detail: `${id} step` }, ...extra })
const script = step("script", { name: "code", status: "pending" })
const repeat = (id: string) => step(id, { presentation: { name: "Bash", detail: "Check files" } })
const calls = [repeat("alpha"), { ...repeat("beta"), status: "blocked" as const, statusMessage: "Held" }, repeat("gamma")]
/** The middle call can join the line when it stops waiting. */
const FOLDED = [INTRO, script, repeat("alpha"), repeat("beta"), repeat("gamma")]

// PI-INTERACTION-098, PI-INTERACTION-254
test("a closed cycle puts the heading of the hidden call at the reader's top", async () => {
  const cycle = ["alpha", "beta", "alpha", "beta"].map((name, index) => step(name, { id: String(index) }))
  const { mounted, viewport, layOut, read } = await mountReader([script, ...cycle.slice(0, 3)], [], -87)
  try {
    layOut(["0", "1", "2"])
    read()
    mounted.publish({ blocks: [INTRO, script, ...cycle] })
    layOut(["0", "2", "1", "3"])
    mounted.mutate()
    assert.equal(viewport.scrollTop, READING - 46)
  } finally { mounted.dispose() }
})

test("a cycle keeps the reader inside the second open line as its first line grows", async () => {
  const cycle = ["alpha", "beta", "alpha", "beta", "alpha"].map((name, index) => step(name, { id: String(index) }))
  const { mounted, viewport, call, layOut, read } = await mountReader([script, ...cycle.slice(0, 4)], ["tool:0#line", "tool:1"], -180)
  try {
    const order = () => call("0").parent?.children.map(node => node.properties["data-find-block"]).filter(id => id !== undefined)
    assert.deepEqual(order(), ["tool:0", "tool:2", "tool:1", "tool:3"])
    layOut(["0", "2", "1", "3"], { 1: 300 })
    read()
    const first = call("0")
    const body = call("1").children.find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: [INTRO, script, ...cycle] })
    assert.deepEqual(order(), ["tool:0", "tool:2", "tool:4", "tool:1", "tool:3"])
    assert.equal(call("0"), first)
    assert.match(first.textContent, /alpha step×3.*alpha step/)
    assert.match(call("1").textContent, /beta step×2.*beta step/)
    assert.ok(call("1").children.includes(body))
    layOut(["0", "2", "4", "1", "3"], { 1: 300 })
    mounted.mutate()
    assert.equal(viewport.scrollTop, READING + 23)
  } finally { mounted.dispose() }
})

test("a line that forms around an opened call puts its heading above the calls that a reader has in view", async () => {
  const { mounted, viewport, call, layOut, read } = await mountReader([script, ...calls], ["tool:gamma"])
  try {
    layOut(["alpha", "beta", "gamma"])
    read()
    const rows = ["beta", "gamma"].map(call)
    mounted.publish({ blocks: FOLDED })
    assert.match(call("alpha").textContent, /Check files×3.*Check files/, "the heading and the call's own row")
    assert.deepEqual(["beta", "gamma"].map(call), rows, "the calls stay mounted")
    layOut(["alpha", "beta", "gamma"])
    mounted.mutate()
    assert.equal(viewport.scrollTop, 523, "the first call's own row, and every call after it, keeps its place on screen")
    mounted.publish({ blocks: [INTRO, script, repeat("alpha"), detached(repeat("beta")), repeat("gamma")] })
    assert.doesNotMatch(mounted.text(), /×3/)
    assert.deepEqual(["beta", "gamma"].map(call), rows)
    layOut(["alpha", "beta", "gamma"])
    mounted.mutate()
    assert.equal(viewport.scrollTop, 500, "the calls keep their place when the heading leaves again")
  } finally { mounted.dispose() }
})

test("a line that forms around an opened call below the view leaves the reader's page where it is", async () => {
  // The first call starts 3 px under the bottom edge.
  const { mounted, viewport, call, layOut, read } = await mountReader([script, ...calls], ["tool:gamma"], 365)
  try {
    layOut(["alpha", "beta", "gamma"])
    read()
    mounted.publish({ blocks: FOLDED })
    assert.match(call("alpha").textContent, /Check files×3.*Check files/)
    layOut(["alpha", "beta", "gamma"])
    mounted.mutate()
    assert.equal(viewport.scrollTop, 500)
  } finally { mounted.dispose() }
})

test("a line that dissolves around an opened call gives its heading's place back without moving the output", async () => {
  // The reader is inside the opened output, whose heading is above the view.
  const { mounted, viewport, call, layOut, scroll, read } = await mountReader([query(0)], ["tool:query-0"], -100)
  try {
    layOut(["query-0"], { "query-0": 300 })
    read()
    mounted.publish({ blocks: [INTRO, query(0), query(1, { status: "pending" })] })
    layOut(["query-0", "query-1"], { "query-0": 300 })
    mounted.mutate()
    assert.equal(viewport.scrollTop, 523, "the line forms above the output")
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    layOut(["query-0", "query-1"], { "query-0": 300 })
    scroll()
    mounted.publish({ blocks: [INTRO, query(0), detached(query(1))] })
    assert.doesNotMatch(mounted.text(), /×2/)
    assert.ok(body && call("query-0").children.includes(body), "the output stays mounted")
    layOut(["query-0", "query-1"], { "query-0": 300 })
    mounted.mutate()
    assert.equal(viewport.scrollTop, 500, "the output keeps its place on screen")
  } finally { mounted.dispose() }
})

test("a line that forms while the browser cut the reader's offset brings the reader back to the output", async () => {
  const { mounted, viewport, layOut, read } = await mountReader([query(0)], ["tool:query-0"], -100)
  try {
    layOut(["query-0"], { "query-0": 300 })
    read()
    const saved = mounted.reading()?.top
    // Content below shrinks, so the browser cuts the offset to the new end, 80 px up.
    Object.assign(viewport, { scrollHeight: 820, scrollTop: 420 })
    mounted.publish({ blocks: [INTRO, query(0), query(1, { status: "pending" })] })
    layOut(["query-0", "query-1"], { "query-0": 300 })
    // The host does not cut an offset, so the correction shows where the reader is.
    mounted.mutate()
    assert.equal(viewport.scrollTop, 523, "the reader's own offset, below the heading that joined")
    assert.deepEqual(saved, { index: 1, offset: -100 })
  } finally { mounted.dispose() }
})

test("a call that gets its own row leaves an opened output above it where the reader has it", async () => {
  const repeated = [query(0), query(1), query(2, { status: "pending" }), query(3), query(4)]
  const ids = repeated.map(call => call.id)
  const { mounted, viewport, layOut, read } = await mountReader(repeated, ["tool:query-0", ...ids.map(id => `tool:${id}#line`)])
  try {
    layOut(ids, { "query-0": 100 })
    read()
    mounted.publish({ blocks: [INTRO, ...repeated.map((call, index) => index === 2 ? detached(call) : call)] })
    assert.match(mounted.text(), /×2.*×2/)
    layOut(ids, { "query-0": 100 })
    mounted.mutate()
    assert.equal(viewport.scrollTop, 500)
  } finally { mounted.dispose() }
})
for (const [change, settle, text, scrollTop] of [
  ["goes to the background leaves its line", detached, /^(?![^]*×3)[^]*×2/, 477],
  ["fails stays in its line, which states its reason above its output", failed, /×3.*\(1 failed\).*No such table/, 522],
] as const) test(`an opened call that ${change}, and its output stays where the reader has it`, async () => {
  const running = [query(0, { status: "pending" }), query(1), query(2)]
  const ids = running.map(call => call.id)
  const { mounted, viewport, layOut, read } = await mountReader(running, ["tool:query-0", ...ids.map(id => `tool:${id}#line`)], -100)
  try {
    layOut(ids, { "query-0": 300 })
    read()
    mounted.publish({ blocks: [INTRO, settle(query(0)), query(1), query(2)] })
    assert.match(mounted.text(), text)
    layOut(ids, { "query-0": 300 })
    mounted.mutate()
    assert.equal(viewport.scrollTop, scrollTop, "the heading of 23 px leaves, or the reason of 22 px comes, above the output")
  } finally { mounted.dispose() }
})
for (const [id, rowTop, scrollTop] of [["beta", -64, 477], ["gamma", -87, 454]] as const) {
  test(`a line that hides the reader's top row, ${id}, when it forms closed puts its heading there`, async () => {
    const { mounted, viewport, call, layOut, read } = await mountReader([script, ...calls], [], rowTop)
    try {
      layOut(["alpha", "beta", "gamma"])
      read()
      mounted.publish({ blocks: FOLDED })
      assert.equal(childButtons(mounted).length, 1, "the line stays closed")
      assert.match(call("alpha").textContent, /Check files×3/)
      layOut(["alpha", "beta", "gamma"])
      mounted.mutate()
      assert.equal(viewport.scrollTop, scrollTop, "the heading takes the place that the hidden call had on screen")
    } finally { mounted.dispose() }
  })
}

for (const [place, rowTop] of [["in view", 40], ["at the top edge", -45]] as const) test(`a line ${place} that the reader opens grows under its heading and leaves the view where it is`, async () => {
  const { mounted, viewport, layOut, read } = await mountReader([query(0), query(1)], [], rowTop)
  // The page's click listeners ask what kind of node and of event they got: the
  // listener that hides revealed times, and then the one that notes a disclosure.
  // The host gives every element one class, which stands for `Element` here.
  const shims = { Element: Object.getPrototypeOf(viewport).constructor, HTMLElement: EventTarget, PointerEvent: Event }
  const originals = Object.keys(shims).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(shims)) Object.defineProperty(globalThis, name, { configurable: true, value })
  try {
    layOut(["query-0", "query-1"])
    read()
    const heading = childButtons(mounted)[0]
    assert.ok(heading)
    // The page hears the click before the heading does.
    viewport.dispatch("click", { target: heading })
    toggleChild(mounted)
    assert.equal(childButtons(mounted).length, 3)
    layOut(["query-0", "query-1"])
    mounted.mutate()
    assert.equal(viewport.scrollTop, 500)
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    mounted.dispose()
  }
})
