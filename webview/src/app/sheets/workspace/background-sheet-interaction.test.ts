import assert from "node:assert/strict"
import { afterEach, beforeEach, jest, test } from "bun:test"
import { fileURLToPath } from "node:url"

import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("background-sheet-interaction-fixture.ts", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  format: "esm",
  plugins: [{
    name: "background-sheet-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (!javascript) throw new Error("Background sheet fixture build produced no JavaScript")
const { mountBackgroundSheet }: typeof import("./background-sheet-interaction-fixture.js") = await importBuiltModule(javascript)

// Only a long press waits on a timer here.
beforeEach(() => { jest.useFakeTimers() })
afterEach(() => { jest.useRealTimers() })

type Row = BackgroundWorkRow

const agent = (id: string, startedAtMs: number, status: Row["status"], fields: Partial<Row> = {}): Row => ({
  id, kind: "subagent", title: id, startedAtMs, cardToolUseId: `call-${id}`, target: { kind: "session", sessionId: id }, status,
  ...(["completed", "stopped", "cancelled"].includes(status) ? {} : { stop: { sessionId: "chat", toolUseId: `call-${id}` } }), ...fields,
})
const SERVER: Row = { id: "toolu_server", kind: "command", title: "bun run dev", startedAtMs: 100, cardToolUseId: "toolu_server", status: "running", stop: { sessionId: "chat", toolUseId: "toolu_server" }, watch: true }
const NESTED: Row = { ...SERVER, id: "other", title: "Build", cardToolUseId: "toolu_agent", parentRowId: "member", target: { kind: "session", sessionId: "member" } }
const TESTS: Row = { id: "toolu_test", kind: "command", title: "bun test", startedAtMs: 300, cardToolUseId: "toolu_test", status: "failed", exitCode: 2, durationMs: 1_500 }
const REVIEWER = agent("Reviewer", 200, "running", { persona: "Explorer", model: "gpt-6", effort: "high" })
const ROWS: readonly Row[] = [SERVER, REVIEWER, TESTS]

async function withSheet(rows: readonly Row[], run: (mounted: Awaited<ReturnType<typeof mountBackgroundSheet>>) => Promise<void> | void, ...rest: [stored?: { [key: string]: string }, moduleActions?: Parameters<typeof mountBackgroundSheet>[2]]) {
  const mounted = await mountBackgroundSheet(rows, ...rest)
  try {
    await mounted.ready()
    await run(mounted)
  } finally {
    mounted.dispose()
  }
}

test("the Agents tab groups families by state with the lines between them, and the Commands tab shows the running ones first", () => withSheet([
  ...ROWS,
  agent("Child", 210, "waiting_on_parent", { parentRowId: "Reviewer" }),
  agent("Last child", 220, "completed", { parentRowId: "Reviewer", persona: "Fork", durationMs: 451_000, model: "opus", effort: "low" }),
  agent("Check", 230, "failed"),
  { ...agent("Build", 50, "running"), kind: "workflow", target: { kind: "workflow", workflowId: "Build" }, progress: { done: 3, total: 7, failed: 0, running: 2, active: ["Rows", "Header"] } },
], (mounted) => {
  assert.deepEqual(mounted.queriesSinceMount(), [], "the list opens on held rows")
  assert.deepEqual(mounted.tabs(), ["Agents 5 (shown)", "Commands 2"])
  assert.deepEqual(mounted.outline(), ["[Working 3]", "Build", "Reviewer", "tee > Child", "elbow > Last child", "[Failed 1]", "Check"])
  assert.equal(mounted.detail("Build"), "Workflow · 3 of 7 done · Rows, Header running")
  assert.deepEqual(mounted.part("Build", "agent-row-bar").children.map((part) => part.properties["data-part"]), ["done", "done", "done", "running", "running", "waiting", "waiting"])
  assert.equal(mounted.detail("Reviewer"), "Subagent · Explorer · gpt-6 high")
  assert.equal(mounted.detail("Child"), "Subagent · Waiting on parent")
  assert.equal(mounted.mark("Child"), "waiting")
  assert.equal(mounted.detail("Last child"), "Subagent · Fork · 7m 31s · opus low")
  mounted.tab("Commands")
  assert.deepEqual(mounted.outline(), ["[Working 1]", "bun run dev", "[Finished 1]", "bun test"])
  assert.equal(mounted.detail("bun run dev"), "Running · watch")
  assert.equal(mounted.detail("bun test"), "Failed · exit 2 · 1.5s")
  assert.throws(() => mounted.click("Stop", "bun test"), /Missing button/)
}))

test("a question alone opens the chat's dock and advances as questions settle", () => withSheet([], (mounted) => {
  assert.doesNotMatch(mounted.text(), /Needs you|Pull requests/)
  mounted.ask("**Which layout?**\n\n- First\n- Second")
  assert.match(mounted.text(), /Needs you.*Which layout\?/)
  assert.doesNotMatch(mounted.text(), /No agents|\*\*|First|Second/)
  const action = mounted.button("Which layout?")
  assert.equal(mounted.listed(), true)
  mounted.click("Which layout?")
  assert.deepEqual(mounted.attended, ["chat"])
  mounted.ask("Which theme?")
  assert.doesNotMatch(mounted.text(), /Which layout/)
  assert.equal(mounted.button("Which theme?"), action)
  mounted.click("Which theme?")
  assert.deepEqual(mounted.attended, ["chat", "chat"])
  mounted.ask("---")
  assert.match(mounted.text(), /Waiting for an answer/)
  mounted.ask()
  assert.doesNotMatch(mounted.text(), /Needs you/)
  assert.equal(mounted.listed(), false)
}))

test("Agents opens the newest three pull requests or all, keeping focus and the chat boundary", () => withSheet([], (mounted) => {
  const pullRequests = [4, 3, 2, 1].map(number => ({
    label: `acme/mobile#${number}`, url: `https://github.com/acme/mobile/pull/${number}`,
  }))
  mounted.patch({ kind: "background.links.updated", pullRequests })
  assert.match(mounted.text(), /Pull requests.*#4.*#3.*#2/)
  assert.doesNotMatch(mounted.text(), /#1|No agents/)
  assert.equal(mounted.listed(), true)
  mounted.click("Show all 4")
  mounted.button("acme/mobile#1").click()
  assert.deepEqual(mounted.links, ["https://github.com/acme/mobile/pull/1"])
  const link = mounted.button("acme/mobile#2")
  link.focus()
  mounted.patch({ kind: "background.links.updated", pullRequests: pullRequests.map(row => ({ ...row, label: row.label.replace("mobile", "phone") })) })
  assert.equal(mounted.button("acme/phone#2"), link)
  assert.equal(link.ownerDocument.activeElement, link)
  mounted.click("Show fewer")
  assert.doesNotMatch(mounted.text(), /#1/)
  link.focus()
  mounted.patch({ kind: "background.links.updated", pullRequests: [
    { label: "acme/mobile#5", url: "https://github.com/acme/mobile/pull/5" }, ...pullRequests,
  ] })
  assert.equal(link.ownerDocument.activeElement === link, true, "a new link does not displace the focused third row")
  assert.match(mounted.text(), /#5.*Show fewer/)
  mounted.show("next")
  link.click()
  assert.equal(mounted.links.length, 1)
  mounted.answer("next", [])
  assert.doesNotMatch(mounted.text(), /Pull requests/)
}))

test("pull requests stand directly below the working agents, and keep their nodes and the focus while agents change groups", () => withSheet([
  REVIEWER, agent("Check", 230, "failed"), agent("Old", 10, "completed"),
], async (mounted) => {
  mounted.ask("Which layout?")
  mounted.patch({ kind: "background.links.updated", pullRequests: [{ label: "acme/mobile#4", url: "https://github.com/acme/mobile/pull/4" }] })
  assert.match(mounted.text(), /Needs you.*Working.*Pull requests/)
  assert.deepEqual(mounted.outline(), ["[Working 1]", "Reviewer", "[Pull requestsacme/mobile#4]", "[Failed 1]", "Check", "[Finished 1]", "Old"])
  const [link, reviewer] = [mounted.button("acme/mobile#4"), mounted.row("Reviewer")]
  const same = (when: string) => assert.ok(mounted.button("acme/mobile#4") === link && mounted.row("Reviewer") === reviewer && link.ownerDocument.activeElement === link, when)
  link.focus()
  mounted.patch({ kind: "background.row.updated", row: { ...REVIEWER, status: "completed" } })
  await mounted.ready()
  assert.deepEqual(mounted.outline(), ["[Pull requestsacme/mobile#4]", "[Failed 1]", "Check", "[Finished 2]", "Reviewer", "Old"])
  same("the last working agent finished")
  mounted.patch({ kind: "background.row.updated", row: REVIEWER })
  await mounted.ready()
  assert.deepEqual(mounted.outline().slice(0, 3), ["[Working 1]", "Reviewer", "[Pull requestsacme/mobile#4]"])
  same("the agent works again")
}))

test("a watch alone opens Agents for its owner and target, with live controls but no agent count", () => withSheet([], async (mounted) => {
  const watch = {
    id: "watch", ownerId: "chat", targetId: "reviewer", title: "Shepherd PR #482", status: "CI running",
    rule: "Until merged", lastEvent: "New commit", instructions: "Review the patch", paused: false, nextAt: null,
  }
  mounted.publish({ triggers: [watch, { ...watch, id: "elsewhere", ownerId: "other", targetId: "other" }] })
  assert.equal(mounted.listed(), true)
  assert.deepEqual(mounted.tabs(), ["Agents 0 (shown)", "Commands 0"])
  assert.match(mounted.text(), /Watching 1.*Shepherd PR #482.*CI running · Until merged/)
  assert.doesNotMatch(mounted.text(), /No agents|Review the patch/)
  const row = mounted.button("Shepherd PR")
  row.click()
  assert.match(mounted.text(), /Owner: chat.*reviewer.*New commit.*Review the patch/)
  mounted.patch({ kind: "background.row.updated", row: agent("reviewer", 1, "completed", { title: "Hand off First" }) })
  assert.equal(mounted.button("Shepherd PR"), row)
  assert.match(mounted.text(), /Assigned to: Hand off First/)
  mounted.patch({ kind: "background.row.removed", rowId: "reviewer" })
  assert.match(mounted.text(), /Assigned to: reviewer/)
  mounted.click("Pause")
  await mounted.ready()
  mounted.click("Edit")
  const input = mounted.elements().find(node => node.tag === "textarea")
  assert.ok(input && typeof input.properties.onInput === "function")
  assert.equal(input.properties.value, watch.instructions)
  input.properties.onInput({ currentTarget: { value: "Recheck CI" } })
  mounted.publish({ triggers: [{ ...watch, paused: true, status: "Paused" }] })
  assert.equal(mounted.button("Shepherd PR"), row)
  assert.ok(mounted.elements().includes(input))
  assert.match(row.textContent, /Paused/)
  mounted.click("Save")
  await mounted.ready()
  mounted.click("Resume")
  await mounted.ready()
  mounted.click("Stop")
  mounted.settleConfirmation(true)
  await mounted.ready()
  assert.deepEqual(mounted.mutations(), [
    { type: "triggers.control", id: "watch", action: "pause" },
    { type: "triggers.control", id: "watch", action: "edit", instructions: "Recheck CI" },
    { type: "triggers.control", id: "watch", action: "resume" },
    { type: "triggers.control", id: "watch", action: "stop" },
  ])
  mounted.show("other")
  assert.doesNotMatch(mounted.text(), /Watching/)
  mounted.show("reviewer")
  assert.match(mounted.text(), /Watching 1/)
  mounted.publish({ triggers: [] })
  assert.doesNotMatch(mounted.text(), /Watching/)
  assert.equal(mounted.listed(), false)
}))

test("retrying pull requests keeps existing work usable", () => withSheet([REVIEWER], async (mounted) => {
  const row = mounted.row("Reviewer")
  mounted.patch({ kind: "background.links.updated", pullRequestsFailed: true })
  assert.match(mounted.text(), /Could not read pull requests/)
  mounted.click("Retry")
  mounted.open("Reviewer")
  assert.equal(mounted.selected().length, 1)
  await mounted.ready()
  assert.equal(mounted.row("Reviewer"), row)
  assert.doesNotMatch(mounted.text(), /Pull requests|Retry/)
  assert.deepEqual(mounted.queriesSinceMount(), [{ type: "sessionBackgroundWork", sessionId: "chat" }])
}))

test("a long Finished group shows its newest and one control for the rest, which another chat folds again", () => withSheet(
  Array.from({ length: 7 }, (_, index) => agent(`Done ${index}`, index, "completed")), (mounted) => {
    assert.deepEqual(mounted.outline(), ["[Finished 7]", "Done 6", "Done 5", "Done 4", "Done 3", "Done 2", "[Show all 7]"])
    const kept = mounted.row("Done 4")
    mounted.click("Show all 7")
    assert.equal(mounted.outline().length, 9)
    assert.equal(mounted.row("Done 4"), kept)
    mounted.show("next")
    mounted.answer("next", Array.from({ length: 6 }, (_, index) => agent(`Next ${index}`, index, "completed")))
    assert.deepEqual(mounted.outline(), ["[Finished 6]", "Next 5", "Next 4", "Next 3", "Next 2", "Next 1", "[Show all 6]"])
  }))

test("a row that holds the focus or its menu stays when it finishes behind five newer agents, until the person folds the group", async () => {
  for (const use of ["focus", "menu"] as const) {
    await withSheet([agent("Old", 1, "running"), ...Array.from({ length: 6 }, (_, index) => agent(`Done ${index}`, 10 + index, "completed"))], async (mounted) => {
      const old = mounted.row("Old")
      const open = mounted.part("Old", "agent-row-open")
      if (use === "focus") open.focus()
      else mounted.end("Old").click()
      mounted.patch({ kind: "background.row.updated", row: agent("Old", 1, "completed") })
      await mounted.ready()
      assert.ok(mounted.row("Old") === old, use)
      assert.equal(mounted.outline().at(-1), "[Show fewer]")
      if (use === "focus") assert.ok(open.ownerDocument.activeElement === open)
      else assert.deepEqual(mounted.menu(), ["Show in conversation"])
      // The end of the use moves no row.
      open.blur()
      mounted.patch({ kind: "background.row.updated", row: agent("Done 6", 16, "completed") })
      await mounted.ready()
      assert.ok(mounted.row("Old") === old, `${use} ended`)
      mounted.click("Show fewer")
      assert.throws(() => mounted.row("Old"), /Missing row/)
      assert.equal(mounted.outline().at(-1), "[Show all 8]")
    })
  }
  await withSheet([agent("Old", 1, "running"), ...Array.from({ length: 6 }, (_, index) => agent(`Done ${index}`, 10 + index, "completed"))], async (mounted) => {
    mounted.patch({ kind: "background.row.updated", row: agent("Old", 1, "completed") })
    await mounted.ready()
    assert.equal(mounted.outline().at(-1), "[Show all 7]", "a row that nobody uses leaves")
  })
})

test("a row opens its agent with the chat as the place Back returns to, and a workflow opens through its module", () => withSheet([
  REVIEWER, { ...agent("Implement", 300, "completed"), kind: "workflow", target: { kind: "workflow", workflowId: "run" } },
], (mounted) => {
  mounted.open("Reviewer")
  mounted.open("Implement")
  // A finished row ends with a chevron, which opens it too.
  mounted.end("Implement").click()
  assert.deepEqual(mounted.selected(), [["Reviewer", { label: "Reviewer", parentSessionId: "chat" }]])
  assert.deepEqual(mounted.openedTargets(), [{ kind: "workflow", workflowId: "run" }, { kind: "workflow", workflowId: "run" }])
  assert.equal(mounted.closed(), 3)
  assert.deepEqual(mounted.landings(), [])
}))

test("a row's menu offers what the state admits, reads it only while open, and finds the card", () => withSheet([
  REVIEWER, agent("Halted", 210, "interrupted"), agent("Old", 220, "completed"),
], async (mounted) => {
  assert.deepEqual(mounted.admitted(), [])
  mounted.end("Reviewer").click()
  assert.deepEqual(mounted.admitted(), ["Reviewer"])
  assert.deepEqual(mounted.menu(), ["Interrupt (waits)", "Cancel", "Show in conversation"])
  mounted.click("Interrupt")
  assert.deepEqual(mounted.mutations(), [])
  mounted.admit("Reviewer", ["subagent.interrupt", "subagent.resume"])
  assert.deepEqual(mounted.menu(), ["Interrupt", "Cancel", "Show in conversation"])
  mounted.click("Interrupt")
  await mounted.ready()
  assert.deepEqual(mounted.mutations(), [{ type: "subagent.interrupt", sessionId: "Reviewer" }])
  assert.deepEqual([mounted.menu(), mounted.admitted()], [[], []])

  mounted.end("Halted").click()
  mounted.admit("Halted", ["subagent.resume"])
  assert.deepEqual(mounted.menu(), ["Resume", "Cancel", "Show in conversation"])
  mounted.click("Cancel")
  assert.deepEqual(mounted.questions(), ["Cancel Halted? Canceled work is final and cannot resume."])
  mounted.settleConfirmation(false)
  await mounted.ready()
  assert.equal(mounted.mutations().length, 1)
  mounted.end("Reviewer").click()
  mounted.click("Cancel")
  assert.match(mounted.questions()[1]!, /Use Interrupt to pause it/)
  mounted.settleConfirmation(true)
  await mounted.ready()
  assert.deepEqual(mounted.mutations()[1], { type: "background.terminate", sessionId: "chat", toolUseId: "call-Reviewer" })

  // A finished row has no dots, and a right-click opens its menu.
  mounted.pressRow("Old", "contextmenu")
  assert.deepEqual(mounted.menu(), ["Show in conversation"])
  mounted.click("Show in conversation")
  await mounted.ready()
  assert.deepEqual(mounted.landings(), [["chat", "call-Old"]])
  assert.deepEqual(mounted.marked(), ["block-call-Old"])
  assert.equal(mounted.closed(), 1)
}))

test("a long press opens a row's menu and does not open the agent", () => withSheet([REVIEWER], async (mounted) => {
  mounted.pressRow("Reviewer", "pointerdown", { button: 0, isPrimary: true, clientX: 1, clientY: 1, pointerId: 1 })
  assert.deepEqual(mounted.menu(), [])
  jest.advanceTimersByTime(500)
  assert.deepEqual(mounted.menu(), ["Interrupt (waits)", "Cancel", "Show in conversation"])
  let stopped = false
  mounted.pressRow("Reviewer", "click", { stopImmediatePropagation() { stopped = true } })
  assert.ok(stopped, "the click that ends the press must not reach the row")
  assert.deepEqual(mounted.selected(), [])
}))

test("a workflow's module names what the runtime admits on its row", () => {
  let asked = 0
  const run: string[] = []
  return withSheet([{ ...agent("Build", 1, "failed"), kind: "workflow", target: { kind: "workflow", workflowId: "run" } }], (mounted) => {
    assert.equal(asked, 0)
    mounted.end("Build").click()
    assert.deepEqual(mounted.menu(), ["Restart", "Cancel", "Show in conversation"])
    mounted.click("Restart")
    assert.deepEqual(run, ["Build"])
  }, {}, (row, wanted) => () => {
    if (!wanted()) return undefined
    asked += 1
    return [{ kind: "restart", word: "Restart", meaning: "", title: "", run: () => { run.push(row().title) } }]
  })
})

test("a finished agent's row shows its result between its name and its facts, and loses it when the agent works again", () => withSheet([
  agent("Done", 200, "completed", { persona: "Ship", durationMs: 194_000, model: "opus", effort: "low", result: "Published one commit." }), agent("Silent", 190, "completed"),
], (mounted) => {
  const text = mounted.part("Done", "agent-row-text")
  const parts = () => text.children.flatMap((part) => part.properties.class ?? [])
  assert.deepEqual(parts(), ["agent-row-title", "agent-row-result", "agent-row-detail"])
  assert.equal(mounted.part("Done", "agent-row-result").children.length, 1)
  assert.match(mounted.text(), /DonePublished one commit\.Subagent · Ship · 3m 14s · opus low/)
  assert.throws(() => mounted.part("Silent", "agent-row-result"))
  mounted.patch({ kind: "background.row.updated", row: agent("Done", 200, "running", { persona: "Ship" }) })
  assert.equal(mounted.part("Done", "agent-row-text"), text)
  assert.deepEqual(parts(), ["agent-row-title", "agent-row-detail"])
}))

test("a running child's row follows the model that serves it, fast included, in the same row", () => withSheet([{ ...REVIEWER, roleSessionId: "Reviewer" }], (mounted) => {
  const detail = mounted.part("Reviewer", "agent-row-detail")
  mounted.serve("Reviewer", { model: "gpt-7", effort: "high", speed: "fast", runsFast: true })
  assert.equal(mounted.detail("Reviewer"), "Subagent · Explorer · gpt-7 high fast")
  assert.equal(mounted.part("Reviewer", "agent-row-detail"), detail)
}))

test("a change of state, group or tab and a new read keep every row, the scroll place, the open output and the focus", () => withSheet([
  ...ROWS, agent("Writer", 210, "running"), agent("Old", 10, "completed"),
], async (mounted) => {
  const [reviewer, writer, old] = [mounted.row("Reviewer"), mounted.row("Writer"), mounted.row("Old")]
  const parts = ["agent-row-open", "agent-row-end", "work-mark", "agent-row-detail"].map((name) => [name, mounted.part("Reviewer", name)] as const)
  const open = mounted.part("Reviewer", "agent-row-open")
  open.focus()
  mounted.scroll(40)
  const same = (when: string) => {
    assert.deepEqual([mounted.row("Reviewer") === reviewer, mounted.row("Writer") === writer, mounted.row("Old") === old], [true, true, true], when)
    for (const [name, node] of parts) assert.ok(mounted.part("Reviewer", name) === node, `${when}: ${name}`)
    assert.ok(open.ownerDocument.activeElement === open, `${when}: focus`)
    assert.equal(mounted.body().scrollTop, 40, `${when}: scroll`)
  }
  mounted.patch({ kind: "background.row.updated", row: { ...REVIEWER, status: "waiting_on_parent" } })
  await mounted.ready()
  assert.equal(mounted.mark("Reviewer"), "waiting")
  same("a change of state")
  for (const status of ["failed", "interrupted", "running", "completed"] as const) {
    mounted.patch({ kind: "background.row.updated", row: { ...REVIEWER, status, durationMs: 60_000 } })
    await mounted.ready()
    same(`a move to ${status}`)
  }
  assert.deepEqual(mounted.outline(), ["[Working 1]", "Writer", "[Finished 2]", "Reviewer", "Old"])
  mounted.reconnect()
  await mounted.ready()
  same("a reconnect")
  mounted.stream("toolu_server", "first line")
  mounted.tab("Commands")
  mounted.click("Output", "bun run dev")
  const output = mounted.part("bun run dev", "command-row-output")
  const server = mounted.row("bun run dev")
  mounted.tab("Agents")
  assert.ok(mounted.row("Reviewer") === reviewer)
  mounted.stream("toolu_server", "second line")
  mounted.tab("Commands")
  assert.ok(mounted.row("bun run dev") === server && mounted.part("bun run dev", "command-row-output") === output)
  assert.match(mounted.text(), /second line/)
  mounted.tab("Agents")
  assert.equal(mounted.body().scrollTop, 40, "each tab keeps its place")
}))

test("a subagent's command shows the output of the subagent's session, which the page follows only while the row is open", () => withSheet([
  SERVER, NESTED,
], async (mounted) => {
  mounted.tab("Commands")
  mounted.stream("other", "text of the parent")
  mounted.streamOf("member", "other", "child line")
  mounted.click("Output", "Build")
  assert.match(mounted.text(), /Reading…/)
  await mounted.ready()
  assert.match(mounted.text(), /child line/)
  assert.doesNotMatch(mounted.text(), /text of the parent|Reading/)
  const output = mounted.part("Build", "command-row-output")
  mounted.streamOf("member", "other", "next line")
  assert.equal(mounted.part("Build", "command-row-output"), output)
  assert.match(mounted.text(), /next line/)
  assert.ok(mounted.watching("member"))
  mounted.click("Hide", "Build")
  assert.ok(!mounted.watching("member"))
  mounted.click("Output", "Build")
  await mounted.ready()
  assert.ok(mounted.watching("member"))
  mounted.patch({ kind: "background.row.updated", row: { ...NESTED, status: "completed" } })
  assert.ok(!mounted.watching("member"), "a command that ended is not followed")
}))

test("output that cannot be read says why and is read again on Retry", () => withSheet([NESTED], async (mounted) => {
  mounted.tab("Commands")
  mounted.unreadable.add("member")
  mounted.click("Output", "Build")
  await mounted.ready()
  assert.match(mounted.text(), /Could not read the output: the session is gone/)
  mounted.unreadable.clear()
  mounted.click("Retry", "Build")
  await mounted.ready()
  assert.match(mounted.text(), /No output yet/)
  mounted.streamOf("member", "other", "child line")
  assert.match(mounted.text(), /child line/)
}))

test("a command that ends moves to Finished with its nodes, its open output and the focus", () => withSheet([
  SERVER, { ...SERVER, id: "other", title: "Build", startedAtMs: 110 }, TESTS,
], async (mounted) => {
  mounted.tab("Commands")
  mounted.stream(SERVER.id, "last line")
  mounted.click("Output", "bun run dev")
  const row = mounted.row("bun run dev")
  const output = mounted.part("bun run dev", "command-row-output")
  const open = mounted.part("bun run dev", "agent-row-open")
  const { stop: _, ...rest } = SERVER
  const end = async () => {
    mounted.patch({ kind: "background.row.updated", row: { ...rest, status: "stopped", durationMs: 1_500 } })
    await mounted.ready()
    assert.deepEqual(mounted.outline(), ["[Working 1]", "Build", "[Finished 2]", "bun test", "bun run dev"])
    assert.ok(mounted.row("bun run dev") === row && mounted.part("bun run dev", "command-row-output") === output)
    assert.match(mounted.text(), /last line/)
    assert.ok(open.ownerDocument.activeElement === open)
  }
  open.focus()
  await end()
  mounted.patch({ kind: "background.row.updated", row: SERVER })
  await mounted.ready()
  // Its Stop leaves with the end, so the row takes the focus.
  const stop = mounted.elements().find((node) => node.properties["aria-label"] === "Stop bun run dev")
  assert.ok(stop)
  stop.focus()
  await end()
}))

test("a streamed frame costs nothing for a command whose output is not open", () => withSheet(
  [...Array.from({ length: 20 }, (_, index): Row => ({ ...TESTS, id: `old-${index}`, title: `old ${index}` })), SERVER], (mounted) => {
    mounted.tab("Commands")
    const before = mounted.liveReads()
    mounted.stream("toolu_server", "first line")
    assert.equal(mounted.liveReads() - before, 0)
    mounted.click("Output", "bun run dev")
    const opened = mounted.liveReads()
    mounted.stream("toolu_server", "second line")
    assert.equal(mounted.liveReads() - opened, 1)
  }))

test("running commands show their output independently, and a press finds the card", () => withSheet([
  SERVER, { ...SERVER, id: "other", title: "Build" },
], async (mounted) => {
  mounted.tab("Commands")
  mounted.stream(SERVER.id, "first line")
  mounted.stream("other", "second line")
  assert.doesNotMatch(mounted.text(), /first line|second line/)
  mounted.click("Output", "bun run dev")
  assert.match(mounted.text(), /first line/)
  assert.doesNotMatch(mounted.text(), /second line/)
  mounted.click("Output", "Build")
  mounted.click("Hide", "bun run dev")
  assert.doesNotMatch(mounted.text(), /first line/)
  assert.match(mounted.text(), /second line/)
  mounted.patch({ kind: "background.row.updated", row: { ...SERVER, id: "other", title: "Build", status: "completed" } })
  // A command that ends keeps its open output until the person hides it, for good.
  assert.match(mounted.text(), /second line/)
  mounted.click("Hide", "Build")
  assert.doesNotMatch(mounted.text(), /second line/)
  assert.throws(() => mounted.click("Output", "Build"), /Missing button/)
  assert.deepEqual([mounted.closed(), mounted.landings()], [0, []])
  mounted.click("Stop", "bun run dev")
  mounted.settleConfirmation(true)
  await mounted.ready()
  assert.deepEqual(mounted.mutations(), [{ type: "background.terminate", sessionId: "chat", toolUseId: "toolu_server" }])
  mounted.open("bun run dev")
  await mounted.ready()
  assert.equal(mounted.closed(), 1)
  assert.deepEqual(mounted.landings(), [["chat", "toolu_server"]])
  assert.deepEqual(mounted.marked(), ["block-toolu_server"])
}))

test("no control of a row acts after a change of chat, its output stays, and an equal row of the next chat keeps its nodes", () => withSheet(ROWS, async (mounted) => {
  mounted.tab("Commands")
  mounted.stream("toolu_server", "first line")
  mounted.click("Output", "bun run dev")
  mounted.tab("Agents")
  mounted.end("Reviewer").click()
  const row = mounted.row("bun run dev")
  mounted.show("next")
  assert.deepEqual(mounted.menu(), [], "the menu of the chat that was left closes")
  assert.equal(mounted.row("bun run dev"), row)
  assert.match(mounted.text(), /first line/)
  assert.match(mounted.text(), /Updating…/)
  mounted.open("Reviewer")
  mounted.end("Reviewer").click()
  mounted.pressRow("Reviewer", "contextmenu")
  assert.deepEqual(mounted.menu(), [])
  mounted.open("bun run dev")
  mounted.click("Stop", "bun run dev")
  await mounted.ready()
  assert.deepEqual([mounted.landings(), mounted.selected(), mounted.mutations(), mounted.closed(), mounted.questions()], [[], [], [], 0, []])
  mounted.answer("next", [SERVER, { ...SERVER, id: "tail", title: "next server" }])
  assert.equal(mounted.row("bun run dev"), row, "an equal row keeps its nodes")
  assert.throws(() => mounted.row("Reviewer"), /Missing row/)
  assert.doesNotMatch(mounted.text(), /Updating…/)
  mounted.open("next server")
  assert.deepEqual(mounted.landings(), [["next", "toolu_server"]])
  mounted.show(undefined)
  assert.match(mounted.text(), /Select a session to see its agents and commands/)
}))

test("the browser remembers the tab, and a filter that an earlier release stored opens Agents", async () => {
  for (const old of ["active", "agents", "all"]) {
    await withSheet(ROWS, (mounted) => assert.deepEqual(mounted.tabs(), ["Agents 1 (shown)", "Commands 2"]), { "flywheel.background.filter": old })
  }
  const stored: { [key: string]: string } = {}
  await withSheet(ROWS, (mounted) => { mounted.tab("Commands") }, stored)
  await withSheet([REVIEWER], (mounted) => {
    assert.deepEqual(mounted.tabs(), ["Agents 1", "Commands 0 (shown)"])
    assert.match(mounted.text(), /No commands in this session\./)
    mounted.tab("Agents")
    assert.doesNotMatch(mounted.text(), /No agents|No commands/)
  }, stored)
  await withSheet([], (mounted) => assert.match(mounted.text(), /No agents in this session\./), stored)
})
