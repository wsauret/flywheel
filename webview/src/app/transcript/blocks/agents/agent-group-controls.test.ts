import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { settle } from "../../../../test-support/session-connection-fixture.js"
import { mountAgentGroup } from "../../render-ownership-loader-fixture.js"

const group: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = {
  kind: "agentGroup", id: "controlled-agent", toolUseId: "dispatch", containerKind: "subagent",
  label: "Explorer", description: "Inspect files", model: "test high", duration: 2000,
  status: "active", children: [], totalToolCount: 1, timestamp: 0, linkUri: "flywheel://session/child",
}

test("subagent controls use child admission and dispatch its interrupt, resume, and parent-call Cancel", async () => {
  const mounted = mountAgentGroup(group, undefined, ["subagent.interrupt", "subagent.resume"])
  try {
    await settle()
    assert.match(mounted.text(), /OpenInterruptCancel/)
    const buttons = mounted.elements().filter(node => node.properties["aria-label"] === "Interrupt" || node.properties["aria-label"] === "Cancel")
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0]!.parentNode, buttons[1]!.parentNode)
    mounted.click("Actions")
    assert.deepEqual(mounted.elements().filter(node => node.properties.role === "menuitem").map(node => node.properties["aria-label"]), ["Interrupt", "Cancel"])
    assert.match(mounted.text(), /Cut it now\. Resume continues it\./)
    assert.match(mounted.text(), /Cancel for good\. It cannot resume\./)
    const menu = mounted.elements().find(node => node.properties.role === "menu")
    mounted.setBlock({ ...group, totalTokens: 50 })
    assert.equal(mounted.elements().find(node => node.properties.role === "menu"), menu, "a publication keeps the open menu")
    mounted.click("Interrupt", true)
    assert.equal(mounted.elements().some(node => node.properties.role === "menu"), false)
    // Cancel is final, so it asks first: nothing ends before the answer, a
    // declined question ends nothing, and a confirmed one ends the call once.
    mounted.click("Actions")
    mounted.click("Cancel", true)
    await settle()
    assert.deepEqual(mounted.confirmations.map(({ request }) => [request.title, request.detail, request.confirmLabel, request.destructive]),
      [["Cancel Explorer?", "Canceled work is final and cannot resume. Use Interrupt to pause it.", "Cancel it", true]])
    assert.deepEqual(mounted.terminated, [])
    mounted.confirmations[0]!.answer(false)
    await settle()
    assert.deepEqual(mounted.terminated, [])
    mounted.click("Cancel")
    await settle()
    mounted.confirmations[1]!.answer(true)
    await settle()
    assert.deepEqual(mounted.mutations, [{ type: "subagent.interrupt", sessionId: "child" }])
    assert.deepEqual(mounted.terminated, ["dispatch"])
    mounted.setBlock({ ...group, status: "paused", pausedBy: "person" })
    await settle()
    assert.match(mounted.text(), /OpenResume/)
    assert.doesNotMatch(mounted.text(), /Cancel/)
    mounted.click("Actions")
    assert.deepEqual(mounted.elements().filter(node => node.properties.role === "menuitem").map(node => node.properties["aria-label"]), ["Resume"])
    assert.match(mounted.text(), /Continue it\./)
    mounted.click("Resume", true)
    await settle()
    assert.deepEqual(mounted.mutations.at(-1), { type: "subagent.resume", sessionId: "child" })
    assert.deepEqual(mounted.failures, [])
    const reads = mounted.detailReads.length
    mounted.setBlock({ ...group, status: "paused", pausedBy: "person", totalTokens: 200 })
    await settle()
    assert.equal(mounted.detailReads.length, reads, "token updates do not reread admission")
  } finally { mounted.dispose() }
})

test("a forked chat's copy opens the child while it exists, reads nothing of it, and offers no control", async () => {
  const copy = { ...group, status: "interrupted" as const, copied: true as const }
  const mounted = mountAgentGroup(copy, undefined, ["subagent.interrupt", "subagent.resume"])
  try {
    await settle()
    assert.match(mounted.text(), /Open/)
    assert.doesNotMatch(mounted.text(), /Resume|Cancel/)
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    const { linkUri: _linkUri, ...gone } = copy
    mounted.setBlock(gone)
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    assert.doesNotMatch(mounted.text(), /Open|Loading|not shown/)
    assert.deepEqual(mounted.detailReads, [])
  } finally { mounted.dispose() }
})

test("without child admission a linked group still opens its session and offers only Cancel", async () => {
  const mounted = mountAgentGroup(group)
  try {
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    assert.equal(mounted.hydrationRequests(), 0)
    await settle()
    assert.doesNotMatch(mounted.text(), /Interrupt|Resume/)
    assert.match(mounted.text(), /Cancel/)
  } finally { mounted.dispose() }
})

test("header actions open on a held press or right-click, suppress Open, and close on Escape, outside press, or completion", async () => {
  const mounted = mountAgentGroup(group, undefined, ["subagent.interrupt"])
  const header = mounted.elements().find(node => String(node.properties.class).split(" ").includes("subagent-head"))!
  const disclosure = mounted.elements().find(node => node.properties.class === "disclosure")!
  const document = header.ownerDocument
  const originals = ["Element", "HTMLElement", "Node"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name] of originals) Object.defineProperty(globalThis, name, { configurable: true, value: Object.getPrototypeOf(header).constructor })
  const point = { target: disclosure, button: 0, isPrimary: true, clientX: 20, clientY: 20, pointerId: 1 }
  const expanded = () => mounted.elements().find(node => node.properties["aria-label"] === "Actions")?.properties["aria-expanded"]
  try {
    await settle()
    // The press timers are the only timers from here until the card reopens.
    jest.useFakeTimers()
    header.dispatch("pointerdown", point)
    jest.runOnlyPendingTimers()
    assert.equal(expanded(), true)
    document.dispatch("keydown", { key: "ArrowDown", preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement?.properties["aria-label"], "Cancel")
    document.dispatch("keydown", { key: "ArrowUp", preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement?.properties["aria-label"], "Interrupt")
    let stopped = false
    header.dispatch("click", { preventDefault() {}, stopImmediatePropagation() { stopped = true } })
    assert.equal(stopped, true, "the compatibility click must not reach Open")
    assert.deepEqual(mounted.selectedSessions(), [])
    document.dispatch("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} })
    assert.equal(expanded(), false)
    header.dispatch("contextmenu", { preventDefault() {} })
    assert.equal(expanded(), true)
    document.dispatch("pointerdown", { target: null })
    assert.equal(expanded(), false)
    header.dispatch("pointerdown", point)
    document.dispatch("pointermove", { ...point, clientY: 31 })
    assert.equal(jest.getTimerCount(), 0)
    assert.equal(expanded(), false)
    header.dispatch("pointerdown", point)
    document.dispatch("scroll", { target: document })
    assert.equal(jest.getTimerCount(), 0)
    header.dispatch("pointerdown", point)
    document.dispatch("pointercancel", {})
    assert.equal(jest.getTimerCount(), 0)
    mounted.click("Actions")
    assert.equal(expanded(), true)
    mounted.setBlock({ ...group, status: "completed" })
    assert.equal(mounted.elements().some(node => node.properties.role === "menu"), false)
    const swallowed: string[] = []
    for (const key of ["Escape", "ArrowDown", "ArrowUp", "Home", "End"]) {
      document.dispatch("keydown", { key, preventDefault() { swallowed.push(key) }, stopPropagation() {} })
    }
    assert.deepEqual(swallowed, [], "a completed card must release the document keyboard")
    jest.useRealTimers()
    mounted.setBlock(group)
    await settle()
    assert.equal(expanded(), false, "newly admitted actions must not reopen the menu")
  } finally {
    mounted.dispose()
    jest.useRealTimers()
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("a running child card shows its reply wait, and a settled card does not", () => {
  const mounted = mountAgentGroup(group)
  try {
    mounted.setChildStatus("child", { waitingOnBackgroundWork: true, replyWaits: [{ sessionId: "render-ownership", name: "Design chat" }], activeBackgroundCommands: [], activeForegroundBashToolCallIds: [] })
    assert.match(mounted.text(), /Waiting on parent/)
    mounted.setChildStatus("child", { waitingOnBackgroundWork: true, replyWaits: [{ sessionId: "sibling", name: "Spec review" }], activeBackgroundCommands: [], activeForegroundBashToolCallIds: [] })
    assert.match(mounted.text(), /Waiting for message response/)
    mounted.setBlock({ ...group, status: "completed" })
    assert.doesNotMatch(mounted.text(), /Waiting/)
  } finally { mounted.dispose() }
})

test("the header skips activity-only measurements and drops operations then model as it shrinks", () => {
  const card = { ...group, totalToolCount: 3, totalTokens: 900 }
  const mounted = mountAgentGroup(card)
  const reads = () => mounted.elements().reduce((sum, node) => sum + Number(node.properties.widthReads ?? 0), 0)
  const part = (kind: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(`subagent-header-${kind}`))
  const dropped = (kind: string) => {
    const classes = part(kind)?.properties.classList
    return typeof classes === "object" && classes !== null && "subagent-header-dropped" in classes && classes["subagent-header-dropped"] === true
  }
  try {
    const header = part("parts")
    assert.ok(header)
    const goal = part("goal")
    const model = part("model")
    const open = mounted.elements().find(node => node.properties.class === "agent-open")
    assert.ok(goal && model && open)
    assert.match(mounted.text(), /Explorer · Inspect files · test high · 3 operations/)
    assert.doesNotMatch(mounted.text(), /tokens/)
    assert.equal(part("tokens"), undefined)
    assert.equal(mounted.elements().some(node => node.properties.class === "workflow-card-time"), false)
    assert.equal(header.properties["style:--subagent-identity-width"], "64px", "only the persona reserves space before controls")
    const before = reads()
    assert.ok(before > 0, "the mounted header measured its initial parts")
    mounted.setBlock({ ...card, activity: { name: "Read", detail: "another file" } })
    assert.equal(reads(), before, "activity alone must not measure the header")
    header.clientWidth = 440
    mounted.setBlock({ ...card, totalToolCount: 4 })
    assert.equal(dropped("operations"), false)
    header.clientWidth = 300
    mounted.setBlock({ ...card, totalToolCount: 5 })
    assert.equal(dropped("operations"), true)
    assert.equal(dropped("persona"), false)
    assert.equal(dropped("model"), false)
    mounted.setBlock({ ...card, model: "longer test medium" })
    assert.equal(dropped("model"), true)
    assert.equal(dropped("operations"), true)
    header.clientWidth = 160
    mounted.setBlock({ ...card, totalToolCount: 6 })
    assert.equal(dropped("model"), true)
    assert.equal(dropped("operations"), true)
    assert.equal(dropped("goal"), false)
    assert.equal(dropped("persona"), false)
    assert.match(mounted.text(), /OpenCancel/)
    assert.match(mounted.text(), /2s/)
    header.clientWidth = 500
    mounted.setBlock({ ...card, model: "longer test medium", totalToolCount: 7 })
    assert.equal(dropped("operations"), false)
    assert.equal(dropped("model"), false)
    assert.match(mounted.text(), /Inspect files · longer test medium · 7 operations/)
    assert.equal(part("goal"), goal)
    assert.equal(part("model"), model)
    assert.ok(mounted.elements().includes(open))
  } finally { mounted.dispose() }
})

test("a failed held-detail read retries and restores Resume without a per-card notice", async () => {
  // Fake timers also hold Bun.sleep, so these turns settle with microtasks alone.
  const turns = async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve() }
  jest.useFakeTimers()
  const mounted = mountAgentGroup({ ...group, status: "paused", pausedBy: "person" }, undefined, ["subagent.resume"], true)
  try {
    await turns()
    assert.doesNotMatch(mounted.text(), /Resume/)
    assert.deepEqual(mounted.failures, [])
    assert.equal(mounted.detailReads.length, 1)
    assert.ok(jest.getTimerCount())
    jest.runOnlyPendingTimers()
    await turns()
    assert.match(mounted.text(), /Resume/)
    assert.deepEqual(mounted.failures, [])
    assert.equal(mounted.detailReads.length, 2)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("detail replacements remove stale Resume and completed cards release detail", async () => {
  const mounted = mountAgentGroup({ ...group, status: "paused", pausedBy: "person" }, undefined, ["subagent.resume"])
  try {
    await settle()
    assert.match(mounted.text(), /Resume/)
    mounted.replaceAdmission(["subagent.interrupt"])
    assert.doesNotMatch(mounted.text(), /Resume/)
    mounted.setBlock({ ...group, status: "completed" })
    assert.equal(mounted.heldDetails(), 0)
  } finally { mounted.dispose() }
  const complete = mountAgentGroup({ ...group, status: "completed" })
  try {
    await settle()
    assert.deepEqual(complete.detailReads, [])
    assert.equal(complete.elements().some(node => node.properties["aria-label"] === "Actions"), false)
  } finally { complete.dispose() }
  // A canceled card is final: a held row that still admits Resume offers nothing.
  for (const status of ["stopped", "cancelled"] as const) {
    const canceled = mountAgentGroup({ ...group, status }, undefined, ["subagent.resume"])
    try {
      await settle()
      assert.deepEqual(canceled.detailReads, [])
      assert.equal(canceled.elements().some(node => node.properties["aria-label"] === "Actions"), false)
    } finally { canceled.dispose() }
  }
})

test("An agent card lists its compact tool rows in order, with read runs folded", () => {
  const read = (id: string, file: string, timestamp: number): FrontendToolEntry => ({
    kind: "tool", id, name: "read", action: "file_read",
    presentation: { name: "Read", detail: `src/${file}:1-2` }, timestamp, status: "completed",
    linkUri: `file:///repo/src/${file}`, executionCwd: "/repo",
  })
  const command: FrontendToolEntry = {
    kind: "tool", id: "list", name: "bash", action: "shell_exec",
    presentation: { name: "Bash", detail: "ls src" }, timestamp: 3, status: "completed", exitCode: 0,
  }
  const first = read("a", "a.ts", 1)
  const mounted = mountAgentGroup({
    kind: "agentGroup", id: "folded-agent-group", toolUseId: "folded-subagent-call", containerKind: "subagent",
    label: "Explorer", description: "Inspect three files", status: "completed",
    children: [first], totalToolCount: 1, timestamp: 0,
  })
  try {
    mounted.open()
    const links = () => mounted.elements().filter(node => node.properties.class === "tool-file-link")
    const link = links()[0]
    assert.ok(link)
    const checkpoint: FrontendToolEntry = { ...command, id: "overview", name: "checkpoint_read", action: "ui_meta",
      presentation: { name: "Read Checkpoint", detail: "" } }
    mounted.setChildren({ children: [{ ...first }, read("b", "b.ts", 2), command, read("c", "c.ts", 4),
      { ...checkpoint, status: "interrupted" }, { ...checkpoint, id: "next", presentation: { name: "Read Checkpoint", detail: "Next step" },
        status: "blocked", statusMessage: "Waiting for the runner" }], total: 6 })
    assert.equal(links()[0], link)
    for (const file of links()) {
      const click = file.properties.onClick
      assert.ok(typeof click === "function")
      click()
    }
    assert.deepEqual(mounted.openedFiles, [["/repo/src/a.ts", "/repo"], ["/repo/src/b.ts", "/repo"], ["/repo/src/c.ts", "/repo"]])
    const rows = mounted.elements().filter(node => String(node.properties.class).split(" ").includes("compact"))
    assert.equal(rows.length, 4)
    const text = mounted.text()
    assert.match(text, /a\.ts, b\.ts/)
    assert.ok(text.indexOf("b.ts") < text.indexOf("ls src"))
    assert.ok(text.indexOf("ls src") < text.indexOf("c.ts"))
    assert.match(text, /Overview, Next step.*Interrupted.*Waiting for the runner/)
    mounted.setChildren({ children: [first, command, read("b", "b.ts", 4), { ...command, id: "list-again", timestamp: 5 }], total: 4 })
    assert.match(mounted.text(), /a\.ts.*ls src.*b\.ts.*ls src/)
  } finally { mounted.dispose() }
})
