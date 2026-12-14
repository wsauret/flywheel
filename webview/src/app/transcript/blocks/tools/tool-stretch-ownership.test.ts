import assert from "node:assert/strict"
import { test } from "node:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { mountToolGroup } from "../../render-ownership-loader-fixture.js"
import { mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"

const call = (id: string, status: "streaming" | "completed"): FrontendToolEntry => ({
  kind: "tool", id, name: "bash", action: "shell_exec", status, timestamp: 0,
  presentation: { name: "Bash", detail: id }, content: "running output",
})
const boundary: FrontendOutputBlock = { kind: "text", id: "boundary", timestamp: 2000, content: "Next step" }

const childButtons = (mounted: ReturnType<typeof mountToolGroup>) =>
  mounted.elements().filter(node => node.tag === "button" && node.parent?.properties.class === "tool-head" && node !== mounted.header() && node.properties["aria-expanded"] !== undefined)

function toggleChild(mounted: ReturnType<typeof mountToolGroup>, index = 0) {
  const click = childButtons(mounted)[index]?.properties.onClick
  if (typeof click !== "function") throw new Error("Missing child disclosure")
  click()
}

const lengthButton = (mounted: ReturnType<typeof mountToolGroup>) =>
  mounted.elements().find(node => node.tag === "button" && node.parent?.closest(".group-body") === node.parent)

function toggleLength(mounted: ReturnType<typeof mountToolGroup>) {
  const click = lengthButton(mounted)?.properties.onClick
  if (typeof click !== "function") throw new Error("Missing group length control")
  click()
}

for (const mode of ["foreground", "background"] as const) {
  test(`an active one-call stretch keeps its ${mode} command control`, () => {
    const entry = { ...call("command", "streaming"), background: mode === "background" }
    const mounted = mountToolGroup([entry])
    try {
      mounted.publish({ processStatus: { activeForegroundBashToolCallIds: mode === "foreground" ? [entry.id] : [], processorHeldToolCallIds: [],
        activeBackgroundCommands: mode === "background" ? [{ id: "process", toolUseId: entry.id, description: "Shell", startedAtMs: 0 }] : [] } })
      mounted.publish({ blocks: [{ ...entry, status: "completed" }] })
      const action = mounted.elements().find(node => node.tag === "button" && node.properties.class === "tool-action")
      assert.ok(action, "the running command exposes its control")
      const click = action.properties.onClick
      if (typeof click !== "function") throw new Error("Missing command action")
      action.focus()
      mounted.publish({ blocks: [{ ...entry, status: "completed" }, call("second", "streaming")] })
      assert.ok(mounted.elements().includes(action), "growth keeps the original control")
      assert.equal(action.ownerDocument.activeElement, action)
      click()
      assert.deepEqual(mode === "foreground" ? mounted.detached() : mounted.terminated(), [entry.id])
    } finally { mounted.dispose() }
  })
}

test("a collapsed live singleton keeps its command control available", () => {
  const mounted = mountToolGroup([call("command", "streaming")])
  try {
    mounted.publish({ processStatus: { activeForegroundBashToolCallIds: ["command"], processorHeldToolCallIds: [], activeBackgroundCommands: [] } })
    mounted.toggle()
    assert.equal(mounted.groupOpen(), false)
    assert.match(mounted.text(), /Detach/)
    assert.equal(mounted.details().length, 0)
    assert.equal(mounted.liveMarkers(), 1)
  } finally { mounted.dispose() }
})

test("an unrelated processor hold updates the command without rereading merged read labels", () => {
  let reads = 0
  const files = ["one", "two"].map(id => ({
    ...call(id, "completed"), name: "read", action: "file_read" as const,
    presentation: { name: "Read", get detail() { reads++; return `${id}.ts` } },
  }))
  const mounted = mountToolGroup([...files, call("command", "streaming")])
  try {
    assert.match(mounted.text(), /one.ts, two.ts/)
    assert.ok(reads > 0)
    reads = 0
    mounted.publish({ processStatus: { activeForegroundBashToolCallIds: ["command"], processorHeldToolCallIds: ["command"], activeBackgroundCommands: [] } })
    assert.match(mounted.text(), /Waiting for CPU/)
    assert.equal(reads, 0)
  } finally { mounted.dispose() }
})

test("a settled background command keeps its time node and states how long it ran, never its launch", () => {
  const launched: FrontendToolEntry = { ...call("perf", "completed"), timestamp: 1000, background: true }
  const reply: FrontendOutputBlock = { ...boundary, timestamp: 1865 }
  const running = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], activeBackgroundCommands: [{ id: "process", toolUseId: launched.id, description: "Shell", startedAtMs: 1010 }] }
  const mounted = mountToolGroup([launched, reply])
  const time = () => mounted.elements().find(node => node.properties.class === "row-duration")
  try {
    mounted.publish({ processStatus: running })
    const node = time()
    assert.ok(node, "the running command shows its live time")
    // The runtime publishes the command's end before the status that drops it.
    mounted.publish({ blocks: [{ ...launched, endedAt: 46_600 }, reply] })
    assert.doesNotMatch(mounted.text(), / · 0s/, "never the launch latency")
    mounted.publish({ processStatus: { ...running, activeBackgroundCommands: [] } })
    assert.equal(time(), node, "settling updates the time in place")
    assert.match(mounted.text(), /12:00 AM · 45s/)
    assert.doesNotMatch(mounted.text(), / · 0s/, "never the launch latency")
  } finally { mounted.dispose() }
})

test("only a visible watch heading reports delivered lines, and its open output follows the command", () => {
  const watch = { ...call("follow", "completed"), background: true, content: "alpha", contentOmittedLines: 3,
    watchCommand: { processId: "process", lineCount: 1 } }
  const first = call("first", "completed")
  const mounted = mountToolGroup([first, watch])
  const headings = () => mounted.elements().filter(node => node.properties["data-watch-tool"] === watch.id)
  try {
    const processStatus = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [],
      activeBackgroundCommands: [{ id: "process", toolUseId: watch.id, description: "Shell", startedAtMs: 0 }] }
    mounted.publish({ processStatus })
    const heading = headings()[0]
    assert.ok(heading)
    assert.equal(headings().length, 1)
    assert.equal(String(heading.properties["data-watch-lines"]), "1")
    assert.match(mounted.text(), /Watchfollow.*1 line.*Stop/)
    const open = headings()[0]?.properties.onClick
    if (typeof open !== "function") throw new Error("Missing watch disclosure")
    open()
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    const updated = { ...watch, watchCommand: { ...watch.watchCommand, lineCount: 2 } }
    mounted.publish({ blocks: [first, updated, boundary] })
    assert.equal(headings()[0], heading)
    assert.equal(String(heading.properties["data-watch-lines"]), "2")
    assert.deepEqual(mounted.hydrationRequests, [watch.id])
    mounted.publish({ bodies: { [watch.id]: { blockId: "tool:follow", content: "alpha\nbeta" } } })
    assert.ok(mounted.elements().includes(body))
    assert.match(mounted.text(), /alpha\nbeta/)
    mounted.toggle()
    assert.equal(headings().length, 0)
    assert.equal(mounted.liveMarkers(), 1)
    mounted.publish({ blocks: [first, { ...updated, watchCommand: { ...updated.watchCommand, outcome: "Stopped" } }, boundary],
      processStatus: { ...processStatus, activeBackgroundCommands: [] } })
    assert.equal(headings().length, 0)
    mounted.toggle()
    assert.match(mounted.text(), /Stopped/)
    assert.doesNotMatch(mounted.text(), /alpha/)
    toggleChild(mounted, 1)
    assert.match(mounted.text(), /alpha\nbeta/)
    assert.equal(mounted.liveMarkers(), 0)
  } finally { mounted.dispose() }
})

test("an explicitly opened first call keeps its body when the stretch grows", () => {
  const mounted = mountToolGroup([call("first", "streaming")])
  try {
    toggleChild(mounted)
    const header = mounted.header()
    header?.focus()
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: [call("first", "completed")], activity: "thinking" })
    mounted.publish({ blocks: [call("first", "completed"), call("second", "streaming")] })
    assert.ok(mounted.elements().includes(body), "the opened first-call body stays mounted")
    assert.equal(mounted.header(), header)
    assert.equal(header?.ownerDocument.activeElement, header)
    assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("running")))
    assert.ok(mounted.reading()?.open.includes("tool:first"))
    assert.equal(lengthButton(mounted), undefined)
    mounted.publish({ blocks: [call("first", "completed"), call("second", "completed"), boundary] })
    assert.ok(mounted.elements().includes(body), "settling the group keeps the first call open")
    mounted.toggle()
    assert.equal(mounted.elements().includes(body), false)
    mounted.toggle()
    assert.equal(mounted.elements().some(node => node.properties.class === "tool-body"), false)
    assert.equal(mounted.groupOpen(), true)
    assert.deepEqual(mounted.reading()?.closed, ["tool:first"])
    assert.match(mounted.text(), /first.*second/)
  } finally { mounted.dispose() }
})

test("a settled group keeps its open and closed choices as older calls arrive", () => {
  const first = call("first", "completed")
  const second = call("second", "completed")
  const mounted = mountToolGroup([second, boundary])
  try {
    mounted.publish({ startBlockIndex: 1, hasBefore: true })
    mounted.toggle()
    toggleChild(mounted)
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: [first, second, boundary], startBlockIndex: 0, hasBefore: false })
    mounted.frame()
    assert.equal(mounted.groupOpen(), true)
    assert.ok(mounted.elements().includes(body))
    mounted.toggle()
    mounted.publish({ blocks: [second, boundary], startBlockIndex: 1, hasBefore: true })
    assert.equal(mounted.groupOpen(), false, "collapsing the group also closes its child")
    mounted.publish({ blocks: [first, second, boundary], startBlockIndex: 0, hasBefore: false })
    mounted.frame()
    assert.equal(mounted.groupOpen(), false)
    mounted.toggle()
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [false, false])
  } finally { mounted.dispose() }
})

test("a disclosed session message keeps its native identity and body as a command joins it", () => {
  const message: FrontendOutputBlock = { kind: "userMessage", id: "received", timestamp: 1, content: "Use main.ts", pending: false, injected: false,
    from: { sessionId: "sender", name: "Sender", relation: "sibling" } }
  const mounted = mountToolGroup([message])
  try {
    toggleChild(mounted)
    const body = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(body)
    mounted.publish({ blocks: [message, call("next", "streaming")] })
    assert.ok(mounted.elements().includes(body))
    assert.ok(mounted.reading()?.open.includes("userMessage:received"))
    mounted.publish({ blocks: [call("before", "completed"), message, { ...call("next", "completed"), timestamp: 6001 }, { ...boundary, timestamp: 8000 }] })
    assert.ok(mounted.elements().includes(body), "the received message stays open after settlement")
    const copy = mounted.elements().find(node => node.properties["aria-label"] === "Copy message" && node.parent?.parent?.properties.class === "tool-head")
    assert.ok(copy, "the received message has its own Copy button")
    assert.match(mounted.text(), / · 6sCopy/)
  } finally { mounted.dispose() }
})

test("a visible thought separates a script's calls without replacing the first heading", () => {
  const script: FrontendToolEntry = { ...call("script", "streaming"), name: "code", action: undefined }
  const thought: FrontendOutputBlock = { kind: "thinking", id: "thought", content: "Inspecting", timestamp: 1, status: "completed" }
  const mounted = mountToolGroup([script, call("first", "streaming"), thought], undefined, true)
  try {
    const wrapper = mounted.wrapper()
    const header = mounted.header()
    assert.ok(wrapper)
    assert.ok(header)
    header.focus()
    mounted.publish({ blocks: [script, call("first", "streaming"), thought, call("second", "streaming")] })
    assert.equal(mounted.wrapper(), wrapper)
    assert.equal(mounted.header(), header)
    assert.equal(header.ownerDocument.activeElement, header)
    assert.match(mounted.text(), /first.*Inspecting.*second/)
    assert.deepEqual(mounted.rows().map(row => row.id), ["toolGroup:tool:script", "thinking:thought", "toolGroup:tool:second"])
  } finally { mounted.dispose() }
})

test("a growing tool stretch retains its wrapper and preview nodes through completed-call gaps", () => {
  const mounted = mountToolGroup([call("first", "streaming")])
  try {
    const wrapper = mounted.wrapper()
    const preview = mounted.preview()
    const first = mounted.details()[0]
    assert.ok(wrapper)
    assert.ok(preview)
    assert.ok(first)
    assert.equal(mounted.liveMarkers(), 2)
    mounted.publish({ blocks: [call("first", "completed")], activity: "thinking" })
    assert.equal(mounted.wrapper(), wrapper)
    assert.equal(mounted.preview(), preview)
    assert.equal(mounted.details()[0], first)
    assert.equal(mounted.liveMarkers(), 0)
    mounted.publish({ blocks: [call("first", "completed"), call("second", "streaming")], activity: "executing_tools" })
    assert.equal(mounted.wrapper(), wrapper)
    assert.equal(mounted.preview(), preview)
    assert.equal(mounted.details()[0], first)
    assert.equal(mounted.liveMarkers(), 2)
    const completed = [call("first", "completed"), call("second", "completed")]
    mounted.publish({ blocks: completed, activity: "thinking" })
    assert.equal(mounted.preview(), preview)
    assert.equal(mounted.groupOpen(), true)
    assert.match(mounted.text(), /▾Ran 2 commands/)
    mounted.toggle()
    mounted.publish({ blocks: completed.map(block => ({ ...block })) })
    assert.equal(mounted.preview(), undefined)
    assert.doesNotMatch(mounted.text(), /first|second/)
    mounted.toggle()
    assert.ok(mounted.preview())
    assert.match(mounted.text(), /first.*second/)
    mounted.toggle()
    mounted.publish({ activity: "idle", interruptible: false, settledOutputPosition: 3, appliedOutputPosition: 2 })
    assert.equal(mounted.wrapper(), wrapper)
    assert.equal(mounted.preview(), undefined)
    mounted.publish({ appliedOutputPosition: 3 })
    assert.equal(mounted.preview(), undefined)
    mounted.publish({ activity: "thinking", interruptible: true, blocks: completed })
    mounted.publish({ blocks: [...completed, boundary] })
    assert.equal(mounted.wrapper(), wrapper)
    assert.equal(mounted.preview(), undefined)
  } finally { mounted.dispose() }
})

test("the body switches preview length, the heading hides the group and a jump reveals an earlier call", () => {
  const calls = ["a", "b", "c", "d", "e"].map(id => call(id, "completed"))
  const mounted = mountToolGroup(calls)
  try {
    assert.equal(mounted.groupOpen(), true)
    assert.equal(mounted.details().length, 4)
    const button = lengthButton(mounted)
    assert.ok(button)
    toggleChild(mounted)
    const output = mounted.elements().find(node => node.properties.class === "tool-body")
    assert.ok(output)
    const click = mounted.preview()?.properties.onClick
    assert.ok(typeof click === "function")
    const currentTarget = { ownerDocument: { getSelection: () => ({ isCollapsed: true }) } }
    click({ target: output, currentTarget })
    click({ target: mounted.preview(), currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: false }) } } })
    assert.equal(mounted.details().length, 4)
    click({ target: mounted.preview(), currentTarget })
    assert.equal(mounted.details().length, 5)
    assert.ok(mounted.elements().includes(output))
    assert.equal(lengthButton(mounted), button)
    assert.match(mounted.text(), /Bashe.*Show preview/)
    toggleLength(mounted)
    const grown = [...calls, call("f", "completed")]
    mounted.publish({ blocks: grown })
    assert.equal(lengthButton(mounted), button)
    assert.equal(mounted.details().length, 4)
    assert.match(mounted.text(), /Bashc.*Bashf.*Show all/)
    const reloaded = mountToolGroup(grown, mounted.reading())
    try {
      assert.equal(reloaded.details().length, 4)
      reloaded.markBlock("tool:a")
      assert.equal(reloaded.details().length, 6)
    } finally { reloaded.dispose() }
    mounted.toggle()
    assert.equal(mounted.details().length, 0)
    mounted.toggle()
    assert.equal(mounted.details().length, 4)
    mounted.publish({ blocks: [...grown, boundary] })
    assert.equal(mounted.details().length, 0)
    mounted.toggle()
    assert.equal(mounted.details().length, 6)
    assert.equal(lengthButton(mounted), undefined)
    const restored = mountToolGroup([...grown, boundary], mounted.reading())
    try {
      assert.equal(restored.details().length, 6)
      assert.equal(lengthButton(restored), undefined)
    } finally { restored.dispose() }
    assert.equal(childButtons(mounted)[1]?.properties["aria-expanded"], false)
  } finally { mounted.dispose() }
})

test("a merged preview opens separate calls whose details survive updates and close independently", () => {
  const reads = ["one", "two"].map(id => ({
    ...call(id, "completed"), name: "read", action: "file_read" as const,
    presentation: { name: "Read", detail: `src/${id}.ts` }, linkUri: `file:///repo/src/${id}.ts`, content: `source_${id}`,
  }))
  const mounted = mountToolGroup(reads, undefined, false, true)
  try {
    assert.equal(mounted.details().length, 1)
    assert.equal(mounted.groupOpen(), true)
    toggleLength(mounted)
    const buttons = childButtons(mounted)
    assert.deepEqual(buttons.map(node => node.properties["aria-expanded"]), [false, false])
    toggleChild(mounted)
    toggleChild(mounted, 1)
    const bodies = mounted.elements().filter(node => node.properties.class === "tool-body")
    assert.equal(bodies.length, 2)
    const open = mounted.elements().find(node => node.properties.class === "tool-file-path")?.properties.onClick
    if (typeof open !== "function") throw new Error("Missing read file action")
    open()
    assert.deepEqual(mounted.openedFiles(), ["/repo/src/one.ts"])
    mounted.publish({ blocks: structuredClone(reads) })
    const next = [
      { ...call("list", "completed"), name: "list", action: "list" as const },
      { ...call("search", "completed"), name: "search", action: "search" as const },
      call("command", "streaming"),
    ]
    mounted.publish({ blocks: [...structuredClone(reads), ...next] })
    assert.ok([...buttons, ...bodies].every(node => mounted.elements().includes(node)))
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [true, true, false, false, false])
    toggleChild(mounted)
    assert.equal(mounted.groupOpen(), true)
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [false, true, false, false, false])
    mounted.markBlock("tool:one")
    assert.match(mounted.text(), /source_two/)
    assert.doesNotMatch(mounted.text(), /source_one/)
    const reloaded = mountToolGroup([...reads, ...next], mounted.reading())
    try {
      assert.deepEqual(childButtons(reloaded).map(node => node.properties["aria-expanded"]), [false, true, false, false, false])
    } finally { reloaded.dispose() }
    mounted.toggle()
    mounted.toggle()
    toggleLength(mounted)
    assert.deepEqual(childButtons(mounted).map(node => node.properties["aria-expanded"]), [false, false, false, false, false])
  } finally { mounted.dispose() }
})

for (const choice of ["open", "closed", "untouched"] as const) {
  test(`a one-call stretch retains its header and ${choice} choice when it settles`, () => {
    const running = call("bun run check", "streaming")
    const mounted = mountToolGroup([running])
    try {
      const wrapper = mounted.wrapper()
      const header = mounted.header()
      assert.ok(wrapper)
      assert.ok(header)
      header.focus()
      if (choice !== "untouched") toggleChild(mounted)
      if (choice === "closed") toggleChild(mounted)
      const body = mounted.elements().find(node => node.properties.class === "tool-body")
      if (choice === "open") assert.ok(body)
      const completed: FrontendToolEntry = { ...running, status: "completed", content: "settled output" }
      mounted.publish({ blocks: [completed], activity: "thinking" })
      mounted.publish({ blocks: [completed, boundary] })
      assert.equal(mounted.wrapper(), wrapper)
      assert.equal(mounted.header(), header, "the counting header survives settlement")
      assert.equal(header.ownerDocument.activeElement, header)
      assert.equal(header.properties["aria-expanded"], choice !== "untouched")
      assert.match(mounted.text(), /Ran a command/)
      if (choice === "untouched") assert.doesNotMatch(mounted.text(), /Bash.*bun run check/)
      if (choice === "closed") assert.equal(childButtons(mounted)[0]?.properties["aria-expanded"], false)
      assert.ok(!mounted.preview())
      if (choice === "open") {
        assert.ok(body)
        assert.ok(mounted.elements().includes(body), "opened output stays mounted")
        assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("settled")))
        toggleChild(mounted)
        assert.equal(mounted.groupOpen(), true, "closing the output leaves the group open")
        toggleChild(mounted)
      }
      const reading = mounted.reading()
      assert.equal(reading?.open.includes("tool:bun run check") ?? false, choice === "open")
      assert.equal(reading?.closed?.includes("tool:bun run check") ?? false, choice === "closed")
      if (choice === "untouched") mounted.toggle()
      assert.match(mounted.text(), /Bash.*bun run check/)
      mounted.toggle()
      assert.equal(header.properties["aria-expanded"], false)
      mounted.toggle()
      assert.equal(childButtons(mounted)[0]?.properties["aria-expanded"], false)
    } finally { mounted.dispose() }
  })
}

test("a read without output can still open its file in the editor without a disclosure", () => {
  const read: FrontendToolEntry = {
    ...call("empty", "completed"), name: "read", action: "file_read", content: undefined,
    presentation: { name: "Read", detail: "src/empty.ts" }, linkUri: "file:///repo/src/empty.ts",
  }
  const mounted = mountToolGroup([read, call("next", "completed"), boundary], undefined, false, true)
  try {
    mounted.toggle()
    assert.equal(childButtons(mounted).length, 1)
    const open = mounted.elements().find(node => node.properties.title === "Open this file in the editor")?.properties.onClick
    if (typeof open !== "function") throw new Error("Missing empty file action")
    open()
    assert.deepEqual(mounted.openedFiles(), ["/repo/src/empty.ts"])
  } finally { mounted.dispose() }
})

test("a settled read keeps its stretch header and ordinary file navigation", () => {
  const read: FrontendToolEntry = {
    ...call("read-one", "streaming"), name: "read", action: "file_read",
    presentation: { name: "Read", detail: "src/agent.ts" }, linkUri: "file:///repo/src/agent.ts",
  }
  const mounted = mountToolGroup([read], undefined, false, true)
  try {
    const header = mounted.header()
    assert.equal(lengthButton(mounted)?.properties["aria-label"], "Show individual reads")
    toggleLength(mounted)
    assert.equal(lengthButton(mounted)?.properties["aria-label"], "Show compact reads")
    mounted.toggle()
    mounted.publish({ blocks: [{ ...read, status: "completed" }, boundary] })
    assert.equal(mounted.header(), header)
    assert.match(mounted.text(), /Used 1 tool/)
    assert.doesNotMatch(mounted.text(), /Readagent\.ts/)
    assert.equal(header?.properties["aria-expanded"], false)
    mounted.toggle()
    assert.match(mounted.text(), /Readagent\.ts/)
    assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
    assert.ok(!lengthButton(mounted))
    assert.equal(childButtons(mounted)[0]?.properties["aria-expanded"], false)
    toggleChild(mounted)
    assert.equal(mounted.elements().filter(node => node.properties.class === "tool-title").length, 1)
    const open = mounted.elements().find(node => node.properties.class === "tool-file-path")?.properties.onClick
    if (typeof open !== "function") throw new Error("Missing ordinary read file action")
    open()
    assert.deepEqual(mounted.openedFiles(), ["/repo/src/agent.ts"])
  } finally { mounted.dispose() }
})

test("opening a saved read hydrates only its call and previews the first 20 lines", () => {
  const calls = ["first", "second"].map((id): FrontendToolEntry => ({
    ...call(id, "completed"), action: "file_read", name: "read",
    presentation: { name: "Read", detail: "file.ts" },
    content: undefined, contentOmittedLines: id === "first" ? 21 : 1,
  }))
  const mounted = mountToolGroup(calls)
  const outputs = () => mounted.elements().filter(node => node.tag === "pre" && node.properties.class === "code")
  try {
    toggleLength(mounted)
    assert.deepEqual(mounted.hydrationRequests, [])
    assert.equal(mounted.header()?.properties["data-expansion-pending"], undefined)
    const read = childButtons(mounted)[0]
    assert.equal(read?.properties["data-expansion-pending"], true)
    toggleChild(mounted)
    assert.deepEqual(mounted.hydrationRequests, ["first"])
    assert.equal(read?.properties["data-expansion-pending"], true)
    const lines = Array.from({ length: 21 }, (_, i) => `old-${i}`)
    const content = lines.join("\n")
    mounted.publish({ bodies: { first: { blockId: "first", content } } })
    assert.equal(childButtons(mounted)[0], read)
    assert.equal(read?.properties["data-expansion-pending"], undefined)
    const first = outputs()[0]
    assert.equal(first?.innerHTML, lines.slice(0, 20).join("\n"))
    toggleChild(mounted, 1)
    const longLine = "x".repeat(100_000)
    mounted.publish({ bodies: { first: { blockId: "first", content }, second: { blockId: "second", content: longLine } } })
    const second = outputs()[1]
    assert.ok(second && second.innerHTML.length > 0 && second.innerHTML.length < longLine.length)
    const show = mounted.elements().find(node => node.properties.class === "hydrate" && node.closest(".tool-body"))?.properties.onClick
    assert.ok(typeof show === "function")
    show()
    assert.equal(outputs()[0], first)
    assert.equal(first?.innerHTML, content)
    assert.ok(second.innerHTML.length < longLine.length)
    assert.deepEqual(mounted.hydrationRequests, ["first", "second"])
    mounted.toggle()
    mounted.toggle()
    assert.equal(outputs().length, 0)
  } finally { mounted.dispose() }
})

test("an open checkpoint previews the saved section directly and hydrates again on completion", () => {
  const content = `${"Verified the parser.\n".repeat(20)}Check the renderer next.`
  const invocationBody = { content, filetype: "text", presentation: "disclosure" as const }
  const entry: FrontendToolEntry = {
    ...call("save", "streaming"), name: "checkpoint_replace", action: "ui_meta",
    presentation: { name: "Update Checkpoint", detail: "Current state" },
    invocationBodyOmittedBytes: content.length, content: undefined,
  }
  const mounted = mountToolGroup([entry], { sessionId: "render-ownership", following: true, open: ["tool:save"] })
  const bodies = () => mounted.elements().filter(node => node.tag === "pre")
  try {
    assert.deepEqual(mounted.hydrationRequests, ["save"])
    const body = { blockId: "save", invocationBody }
    mounted.publish({ bodies: { save: body } })
    assert.match(mounted.text(), /Verified the parser\./)
    assert.doesNotMatch(mounted.text(), /Input|Output|Check the renderer next/)
    const result: FrontendToolEntry = { ...entry, status: "completed" }
    mounted.publish({ blocks: [result, boundary], bodies: {} })
    mounted.publish({ blocks: [{ ...result }, boundary] })
    assert.deepEqual(mounted.hydrationRequests, ["save", "save"])
    mounted.publish({ bodies: { save: body } })
    const section = bodies()[0]
    const button = mounted.elements().find(node => node.properties.class === "hydrate")
    const click = button?.properties.onClick
    assert.ok(typeof click === "function")
    assert.match(mounted.text(), /Show all(?! input| output)/)
    click()
    assert.equal(section?.innerHTML, content)
    mounted.publish({ bodies: { save: { ...body } } })
    assert.equal(bodies()[0], section)
    assert.ok(button && mounted.elements().includes(button))
    assert.match(mounted.text(), /Show less/)
    click()
    assert.doesNotMatch(mounted.text(), /Check the renderer next/)
    mounted.toggle()
    assert.equal(bodies().length, 0)
    assert.deepEqual(mounted.hydrationRequests, ["save", "save"])
  } finally { mounted.dispose() }
})

test("a failed command keeps the error and patches the output in place when the full result arrives", () => {
  const entry: FrontendToolEntry = {
    ...call("bun run lint", "completed"), status: "error", errorMessage: "Lint failed",
    content: "parser.ts:4", contentOmittedLines: 1,
  }
  const mounted = mountToolGroup([entry, boundary])
  try {
    assert.deepEqual(mounted.hydrationRequests, [])
    assert.match(mounted.text(), /Ran a command \(1 failed\)/)
    mounted.toggle()
    assert.match(mounted.text(), /Lint failed/)
    assert.deepEqual(mounted.hydrationRequests, [])
    toggleChild(mounted)
    const output = mounted.elements().find(node => node.tag === "pre")
    assert.ok(output)
    assert.deepEqual(mounted.hydrationRequests, [entry.id])
    mounted.publish({ bodies: { [entry.id]: { blockId: entry.id, content: "parser.ts:4\nparser.ts:9" } } })
    assert.match(mounted.text(), /Lint failedparser.ts:4\nparser.ts:9/)
    assert.ok(mounted.elements().includes(output))
  } finally { mounted.dispose() }
})

test("a standalone file change keeps its file choice through settlement and subsequent work", async () => {
  const lines = Array.from({ length: 45 }, (_, index) => `source_line_${index}`)
  const stored = await mutationEvidenceFixture({
    version: 1, files: [{ path: "src/new.ts", change: "added", unifiedDiff: `@@ -0,0 +1,45 @@\n${lines.map(line => `+${line}`).join("\n")}\n` }], omissions: [],
  })
  const running: FrontendToolEntry = {
    ...call("write-one", "streaming"), name: "write", action: "file_write", fileChangeKind: "create", content: undefined,
    presentation: { name: "Write", detail: "" },
    proposedDiff: { files: [{ id: "file-0", path: "src/new.ts", action: "add", hunks: [{
      id: "hunk-0", newStart: 1, omittedBefore: 0, omittedAfter: 0,
      lines: lines.map((text, index) => ({ id: `line-${index}`, kind: "add", text, partial: false })),
    }] }] },
  }
  const alias = "tool:write-one"
  const script: FrontendToolEntry = { ...call("script", "streaming"), name: "code", action: undefined }
  const mounted = mountToolGroup([script, running], { sessionId: "render-ownership", following: true, open: [alias] }, false, true, stored.reader)
  try {
    const wrapper = mounted.rows()[0]?.node
    const header = mounted.header()
    assert.ok(wrapper)
    assert.ok(header)
    const body = mounted.elements().find(node => String(node.properties.class).split(" ").includes("tool-body"))
    assert.ok(body)
    assert.equal(mounted.wrapper(), undefined)
    const expand = mounted.elements().find(node => node.tag === "button" && node.properties["aria-expanded"] === false)
    const click = expand?.properties.onClick
    assert.equal(typeof click, "function")
    if (typeof click === "function") click()
    const handle = stored.reader.open(running.id, stored.evidence.manifest)
    await handle.loadFiles()
    for (const entry of handle.files.files) await handle.patch(entry)?.continue(1000, 1000)
    mounted.publish({ blocks: [{ ...script, status: "completed" }, { ...running, status: "completed", mutationEvidence: stored.evidence }, boundary] })
    assert.equal(mounted.rows()[0]?.node, wrapper)
    assert.equal(mounted.header(), header)
    assert.ok(mounted.elements().includes(body))
    assert.match(mounted.text(), /Writesrc\/new\.ts/)
    assert.equal(mounted.elements().filter(node => node.properties.class === "tool-title").length, 1)
    assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("source_line_44")))
    assert.deepEqual(mounted.reading()?.open, [alias, `${alias}#diff:path:src/new.ts`])
    const path = mounted.elements().find(node => node.tag === "button" && node.properties.class === "diff-file-path")
    const open = path?.properties.onClick
    if (typeof open !== "function") throw new Error("Missing ordinary diff file action")
    open()
    assert.deepEqual(mounted.openedFiles(), ["src/new.ts"])
    mounted.publish({ blocks: [{ ...script, status: "completed" }, { ...running, status: "completed", mutationEvidence: stored.evidence }, call("second", "streaming")] })
    assert.ok(mounted.elements().includes(body), "file content survives a second call")
    assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("source_line_44")))
    assert.deepEqual(mounted.reading()?.open, [alias, `${alias}#diff:path:src/new.ts`])
  } finally { mounted.dispose(); stored.reader.dispose() }
})
