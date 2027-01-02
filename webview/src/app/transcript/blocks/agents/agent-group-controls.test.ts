import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { BackgroundWorkRow } from "../../../../../../src/protocol/session/background-index-protocol-types.js"
import { settle } from "../../../../test-support/session-connection-fixture.js"
import { mountAgentGroup, mountToolGroup } from "../../render-ownership-loader-fixture.js"

const group: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = {
  kind: "agentGroup", id: "controlled-agent", toolUseId: "dispatch", containerKind: "subagent",
  label: "Explorer", description: "Inspect files", model: "test high", duration: 2000,
  status: "active", children: [], totalToolCount: 1, timestamp: 0, linkUri: "flywheel://session/child",
}

/** The controls that stand on the line, by name. */
const controls = (mounted: ReturnType<typeof mountAgentGroup>) => {
  const line = mounted.elements().find(node => node.properties.class === "agent-line-controls")
  return mounted.elements().filter(node => node.tag === "button" && node.parentNode === line).map(node => node.properties["aria-label"])
}

test("subagent controls use child admission and dispatch its interrupt, resume, and parent-call Cancel", async () => {
  const mounted = mountAgentGroup(group, undefined, ["subagent.interrupt", "subagent.resume"])
  try {
    await settle()
    assert.match(mounted.text(), /InterruptCancel/)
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
    assert.deepEqual(mounted.confirmations.map(({ request }) => [request.title, request.detail, request.confirmLabel, request.cancelLabel, request.destructive]),
      [["Cancel Inspect files?", "Canceled work is final and cannot resume. Use Interrupt to pause it.", "Cancel agent", "Keep agent", true]])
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
    assert.match(mounted.text(), /Interrupted by you/)
    assert.deepEqual(controls(mounted), ["Resume"])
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
    assert.deepEqual(controls(mounted), [])
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    const { linkUri: _linkUri, ...gone } = copy
    mounted.setBlock(gone)
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    assert.equal(mounted.elements().find(node => node.properties.class === "agent-line-open")?.properties["aria-disabled"], true)
    assert.deepEqual(mounted.detailReads, [])
  } finally { mounted.dispose() }
})

test("without child admission a linked group still opens its session and offers only Cancel", async () => {
  const mounted = mountAgentGroup(group)
  try {
    mounted.open()
    assert.deepEqual(mounted.selectedSessions(), ["child"])
    await settle()
    assert.deepEqual(controls(mounted), ["Cancel"])
    mounted.click("Cancel")
    assert.doesNotMatch(mounted.confirmations[0]!.request.detail ?? "", /Interrupt/)
    mounted.confirmations[0]!.answer(false)
  } finally { mounted.dispose() }
})

test("the actions open on a held press or right-click, suppress Open, and close on Escape, outside press, or completion", async () => {
  const mounted = mountAgentGroup(group, undefined, ["subagent.interrupt"])
  const header = mounted.elements().find(node => String(node.properties.class).split(" ").includes("agent-line"))!
  const disclosure = mounted.elements().find(node => node.properties.class === "agent-line-open")!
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

const index = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, parentRowId?: string): BackgroundWorkRow => ({
  id, kind: "subagent", status, startedAtMs, title: `Goal of ${id}`, cardToolUseId: "dispatch", target: { kind: "session", sessionId: id }, ...(parentRowId === undefined ? {} : { parentRowId }),
})

test("the line keeps its nodes while the agent runs, waits, settles, resumes and gets agents of its own", async () => {
  const mounted = mountAgentGroup({ ...group, activity: { name: "Read", detail: "first.ts" } }, undefined, ["subagent.interrupt", "subagent.resume"])
  const cells = () => ["agent-line", "agent-line-open", "work-mark", "agent-line-persona", "agent-line-goal", "agent-line-model", "agent-line-time", "agent-line-fact", "agent-line-controls", "agent-line-menu"]
    .map(name => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name)))
  const mark = () => mounted.elements().find(node => node.properties.class === "work-mark")?.properties["data-mark"]
  try {
    await settle()
    assert.match(mounted.text(), /Explorer ·\sInspect files ·\stest high ·\s2s/)
    const kept = cells()
    assert.ok(kept.every(node => node !== undefined))
    const same = (state: string) => assert.ok(cells().every((node, at) => node === kept[at]), `a cell remounted after ${state}`)
    assert.match(mounted.text(), /Read first\.ts/)
    mounted.setRoles("child", { assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: "current", effort: "medium" } } })
    assert.match(mounted.text(), /Explorer ·\sInspect files ·\scurrent medium ·\s2s/)
    same("a serving model change")
    mounted.setBlock({ ...group, activity: { name: "Tested", detail: "the renderer" } })
    assert.match(mounted.text(), /Tested the renderer/)
    same("a new step")
    mounted.setChildStatus("child", { waitingOnBackgroundWork: true, replyWaits: [{ sessionId: "render-ownership", name: "Design chat" }], activeBackgroundCommands: [], activeForegroundBashToolCallIds: [] })
    assert.equal(mark(), "waiting")
    same("a reply wait")
    mounted.setIndex([index("child", "running", 1), index("nested", "running", 2, "child"), index("deep", "waiting_on_parent", 3, "nested")])
    assert.match(mounted.text(), /2 agents working.*Goal of nestedRunning.*Goal of deepWaiting on parent/)
    same("nested agents arrived")
    mounted.setBlock({ ...group, status: "paused", pausedBy: "person" })
    await settle()
    assert.match(mounted.text(), /Interrupted by you/)
    assert.equal(mark(), "held")
    same("an interrupt")
    mounted.setBlock(group)
    await settle()
    assert.equal(mark(), "running")
    same("a resume")
    mounted.click("Actions")
    same("the menu opened")
    mounted.setBlock({ ...group, status: "partial", summary: "Two of three" })
    assert.match(mounted.text(), /2 agents working.*Two of three/)
    same("a partial end")
    mounted.setIndex([index("child", "partial", 1), index("nested", "completed", 2, "child"), index("deep", "completed", 3, "nested")])
    assert.match(mounted.text(), /Partial.*Two of three/)
    same("the nested agents' end")
    const preview = "Inspected " + "path/".repeat(40) + "last.ts"
    mounted.setBlock({ ...group, status: "completed", duration: 61000, summary: preview })
    assert.ok(mounted.text().includes(preview))
    assert.match(mounted.text(), /current medium ·\s1m 1s/)
    const settled = mounted.elements()
    assert.ok(kept.every(node => node !== undefined && (node.properties.class === "agent-line-menu" || settled.includes(node))), "only the action menu leaves on completion")
  } finally { mounted.dispose() }
})

test("nested agents hang under the line at every depth, keep their rows as they change, and open their own sessions", () => {
  const mounted = mountAgentGroup(group)
  const lines = () => mounted.elements().filter(node => node.properties.class === "nested-line nested-agent")
  const rails = () => lines().map(line => mounted.elements().filter(node => node.parentNode?.parentNode === line && node.properties.class === "agent-rail").map(node => node.properties["data-rail"]))
  try {
    assert.equal(lines().length, 0, "the line stands without the index")
    const rows = [index("child", "running", 1), index("first", "running", 2, "child"), index("deep", "failed", 3, "first"), index("second", "completed", 4, "child")] as const
    mounted.setIndex(rows)
    const kept = lines()
    assert.deepEqual(rails(), [["tee"], ["pass", "elbow"], ["elbow"]])
    assert.match(mounted.text(), /Goal of firstRunning.*Goal of deepFailed.*Goal of secondCompleted/)
    mounted.setIndex([rows[0], { ...rows[1], status: "completed", durationMs: 61_000 }, rows[2], rows[3]])
    assert.match(mounted.text(), /Goal of first1m 1s/)
    assert.deepEqual(lines(), kept)
    const press = mounted.elements().find(node => node.parentNode?.parentNode === lines()[1] && node.properties.class === "agent-line-open")?.properties.onClick
    assert.ok(typeof press === "function")
    press({})
    assert.deepEqual(mounted.selectedSessions(), ["deep"])
    mounted.setIndex([rows[0], { ...rows[1], title: "Trace **A**\nand B" }, rows[2], rows[3]])
    assert.match(mounted.text(), /Trace ARunning/)
    assert.deepEqual(lines(), kept)
    mounted.setIndex([rows[0], rows[3]])
    assert.deepEqual(lines(), [kept[2]], "a row that leaves takes only itself")
    mounted.setBlock({ ...group, status: "interrupted", interruption: "resumed" })
    assert.equal(lines().length, 0, "only the owning line shows the nested agents")
    assert.deepEqual(controls(mounted), [])
  } finally { mounted.dispose() }
})

test("an agent keeps its nodes when a second one of its type takes both under a group line, which opens nothing, and through every end", () => {
  const mounted = mountAgentGroup(group)
  const seat = { persona: "Explorer", model: "flash", effort: "low" }
  const named = (name: string) => mounted.elements().filter(node => node.properties.class === name)
  const cells = () => ["nested-line nested-agent", "agent-line-open", "work-mark", "agent-line-goal"].map(name => named(name).find(node => {
    for (let at: typeof node | null | undefined = node; at; at = at.parentNode) if (at.properties.class === "nested-line nested-agent") return true
    return false
  }))
  try {
    const first = { ...index("first", "running", 2, "child"), ...seat, activeTime: { recordedMs: 61_000 } }
    mounted.setIndex([index("child", "running", 1), first])
    const kept = cells()
    assert.ok(kept.every(node => node !== undefined))
    assert.match(mounted.text(), /1 agent working.*Explorer\s·\sGoal of first\s·\sflash low1m 1s/)
    const second = { ...index("second", "running", 3, "child"), ...seat }
    mounted.setIndex([index("child", "running", 1), first, second])
    assert.match(mounted.text(), /2 agents working.*2 Explorer agents ·\sflash lowGoal of first1m 1sGoal of secondRunning/)
    assert.deepEqual(cells(), kept)
    const line = named("nested-line nested-group")
    assert.equal(line.length, 1)
    assert.ok(mounted.elements().filter(node => node.tag === "button").every(button => button.parentNode?.parentNode !== line[0]))
    mounted.setIndex([index("child", "running", 1), { ...first, status: "failed", activeTime: undefined, durationMs: 62_000 }, { ...second, status: "completed", durationMs: 5_000 }])
    assert.match(mounted.text(), /2 Explorer agents ·\sflash lowGoal of firstFailed\s·\s1m 2sGoal of second5s/)
    assert.doesNotMatch(mounted.text(), /working/)
    assert.deepEqual(cells(), kept)
    assert.deepEqual(named("nested-line nested-group"), line)
  } finally { mounted.dispose() }
})

test("a change of one agent derives only its own line in a conversation with many subagents", () => {
  const LINES = 200
  let derived: string[] = []
  const agent = (at: number, fields: Partial<typeof group> = {}): typeof group => ({
    ...group, id: `agent-${at}`, toolUseId: `launch-${at}`, linkUri: `flywheel://session/child-${at}`, timestamp: at,
    // Each derivation of a line reads its goal.
    get description() { derived.push(`agent-${at}`); return `Goal ${at}` }, ...fields,
  })
  const blocks = Array.from({ length: LINES }, (_, at) => agent(at))
  const rows = blocks.flatMap((_, at) => [
    { ...index(`child-${at}`, "running", at * 2), cardToolUseId: `launch-${at}` },
    { ...index(`nested-${at}`, "completed", at * 2 + 1, `child-${at}`), cardToolUseId: `launch-${at}` },
  ])
  const mounted = mountToolGroup(blocks)
  const lines = (name: string) => mounted.elements().filter(node => node.properties.class === name)
  try {
    mounted.publish({ backgroundIndex: { status: "ready", rows } })
    const [held, nested] = [lines("block subagent-block"), lines("nested-line nested-agent")]
    assert.ok(held.length > 100 && nested.length === held.length, `${held.length} lines stand in the window`)
    derived = []
    mounted.publish({ blocks: blocks.with(LINES - 3, agent(LINES - 3, { activity: { name: "Tested", detail: "one change" } })) })
    assert.match(mounted.text(), /Tested one change/)
    assert.deepEqual([...new Set(derived)], [`agent-${LINES - 3}`])
    derived = []
    mounted.publish({ backgroundIndex: { status: "ready", rows: rows.with(LINES * 2 - 1, { ...rows[LINES * 2 - 1]!, status: "failed" }) } })
    assert.match(mounted.text(), new RegExp(`Goal of nested-${LINES - 1}Failed`))
    assert.deepEqual([...new Set(derived)], [`agent-${LINES - 1}`], "the index derives only the line whose agents changed")
    assert.deepEqual([lines("block subagent-block"), lines("nested-line nested-agent")], [held, nested])
  } finally { mounted.dispose() }
})
