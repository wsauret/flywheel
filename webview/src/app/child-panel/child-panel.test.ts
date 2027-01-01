import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot } from "solid-js"
import { NO_READING } from "../../modules/workflows/inspection.js"
import { createWorkflowNavigation } from "../../modules/workflows/navigation.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const { mountChildPanel }: typeof import("./child-panel-fixture.js") = await buildMemoryHostFixture(new URL("child-panel-fixture.tsx", import.meta.url), { focusTrap: true })

const QUESTION = {
  kind: "question" as const, toolUseId: "ask", timestamp: 1,
  questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option" as const, choiceId: "a", label: "a.ts" }, { kind: "option" as const, choiceId: "b", label: "b.ts" }] }],
}

/** `QUESTION` with a row for the person's own answer. */
const OPEN_QUESTION = { ...QUESTION, questions: QUESTION.questions.map((entry) => ({ ...entry, choices: [...entry.choices, { kind: "freeform" as const, label: "Other" }] })) }

/** The answers and the skips that the page sent. */
const settlements = (page: Awaited<ReturnType<typeof mountChildPanel>>) => page.runtime.dispatched.map(({ type }) => type).filter((type) => type.includes("question"))

test("a subagent opens live beside its parent from its line, and the parent keeps its rows, its place, its question and its message box (PI-INTERACTION-315)", async () => {
  const page = await mountChildPanel({ question: QUESTION })
  try {
    const { middle, side } = page
    const scroller = middle.scroller()
    assert.ok(scroller)
    const kept = [...middle.rows(), middle.box(), scroller, page.elements().find((node) => String(node.properties.class).includes("question-panel"))]
    scroller.scrollTop = 33
    await middle.openLine("Review agent")
    assert.equal(page.docked(), true)
    assert.match(side.words(), /child words/)
    assert.equal(page.title(), "Review agent")
    assert.match(page.head() ?? "", /^Subagent · Explorer · Running/)
    assert.equal(page.center.sessionId, "chat")
    assert.ok(kept.every((node) => node?.isConnected))
    assert.equal(scroller.scrollTop, 33)
    assert.equal(page.elements().filter((node) => String(node.properties.class).split(" ").includes("question-panel")).length, 1, "a child asks its parent, never the person")
    assert.deepEqual(page.marked().map((words) => words.includes("Review agent")), [true])
    await page.append("child", "more from the child")
    assert.match(side.words(), /more from the child/)
    await page.append("chat", "more from the chat")
    assert.match(middle.words(), /more from the chat/)
    assert.ok(kept.every((node) => node?.isConnected))
  } finally { page.dispose() }
})

test("a delta paints only the view of its session, and words typed in one box paint neither view (ARCH-PROTOCOL-088)", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    const beside = page.panel.view()
    assert.ok(beside)
    const signals = { center: 0, beside: 0 }
    page.center.onChange(() => { signals.center += 1 })
    beside.onChange(() => { signals.beside += 1 })
    /** The signals of `act` itself, without those of a reading that answers meanwhile. Each view paints on its own alone. */
    const count = async (act: () => Promise<void> | void) => {
      Object.assign(signals, { center: 0, beside: 0 })
      const acted = act()
      const now = { ...signals }
      await acted
      return now
    }
    for (const id of ["a", "b", "c"]) assert.deepEqual(await count(() => page.append("child", id)), { center: 0, beside: 1 })
    for (const id of ["a", "b", "c"]) assert.deepEqual(await count(() => page.append("chat", id)), { center: 1, beside: 0 })
    assert.deepEqual(await count(() => { page.side.type("to the child"); page.middle.type("to the chat") }), { center: 0, beside: 0 })
    assert.deepEqual([page.middle.draft(), page.side.draft()], ["to the chat", "to the child"])
  } finally { page.dispose() }
})

test("Back returns to the child that a nested one was opened from, then to the agents list, and Close closes the panel", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    const box = page.side.box()
    await page.side.openLine("Nested agent")
    assert.deepEqual([page.title(), page.docked()], ["Nested agent", true])
    assert.match(page.head() ?? "", /^Subagent · Explorer · /)
    assert.equal(page.side.box(), box, "the panel keeps its nodes")
    await page.press("Back", page.frame())
    assert.equal(page.title(), "Review agent")
    assert.match(page.side.words(), /child words/)
    await page.press("Back", page.frame())
    assert.equal(page.title(), undefined)
    assert.ok(page.listInFront(), "the panel was closed before, so Back shows the list")
    assert.deepEqual([page.history.state, page.marked()], [{ flywheelSession: "chat" }, []])
    await page.press("Close panel")
    assert.equal(page.list(), undefined)
    await page.middle.openLine("Review agent")
    await page.press("Close panel", page.frame())
    assert.deepEqual([page.title(), page.list()], [undefined, undefined])
    await page.middle.openLine("Agent nested")
    assert.deepEqual([page.title(), page.docked(), page.center.sessionId], ["Nested agent", true, "chat"], "a line under a subagent opens its agent beside too")
    assert.deepEqual(page.marked().map((words) => words.includes("Agent nested")), [true], "only its own line is marked")
  } finally { page.dispose() }
})

test("a child opened from the list covers it, and Back brings the list back on the same nodes with its tab and scroll place", async () => {
  const page = await mountChildPanel()
  try {
    await page.command({ type: "openSheet", sheet: "background" })
    const list = page.list()
    const body = page.elements().find((node) => String(node.properties.class).includes("sheet-body"))
    const row = page.elements().find((node) => node.properties.class === "agent-row-open" && page.textOf(node).includes("Agent nested"))
    assert.ok(list && body && row)
    body.scrollTop = 41
    row.focus()
    row.click()
    await page.settle()
    assert.equal(page.title(), "Nested agent")
    assert.equal(page.listInFront(), false)
    await page.press("Back", page.frame())
    assert.equal(page.list(), list)
    assert.deepEqual([page.listInFront(), body.scrollTop], [true, 41])
    const focused = page.focused()
    assert.ok(focused && list.contains(focused), "the keyboard returns to the list")
  } finally { page.dispose() }
})

test("the browser's Back closes the child and Forward opens it, a sibling takes the child's entry, and a nested child adds one", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    await page.go(-1)
    assert.deepEqual([page.title(), page.center.sessionId], [undefined, "chat"])
    await page.go(1)
    assert.equal(page.title(), "Review agent")
    await page.middle.openLine("Sibling agent")
    assert.equal(page.title(), "Sibling agent")
    await page.go(-1)
    assert.equal(page.title(), undefined, "the sibling took the entry")
    await page.middle.openLine("Review agent")
    await page.side.openLine("Nested agent")
    await page.go(-1)
    assert.equal(page.title(), "Review agent")
    await page.go(1)
    assert.equal(page.title(), "Nested agent")
    await page.press("Close panel", page.frame())
    assert.equal(page.title(), undefined)
    await page.go(1)
    await page.go(1)
    assert.equal(page.title(), "Nested agent", "Close went back past both entries")
  } finally { page.dispose() }
})

test("another session takes the child away, and a return brings back the child, both drafts and what arrived meanwhile", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    page.middle.type("for the chat")
    page.side.type("for the child")
    page.middle.box()?.focus()
    await page.select("other")
    assert.deepEqual([page.title(), page.middle.draft(), page.pathname()], [undefined, "", "/session/other"])
    await page.append("child", "while away")
    await page.select("chat")
    assert.deepEqual([page.title(), page.middle.draft(), page.side.draft()], ["Review agent", "for the chat", "for the child"])
    assert.match(page.side.words(), /while away/)
    assert.equal(page.focused(), page.middle.box(), "the child that returns leaves the keyboard where it is")
    await page.go(-1)
    assert.equal(page.title(), undefined)
    await page.go(-1)
    assert.deepEqual([page.center.sessionId, page.title()], ["chat", "Review agent"])
    await page.go(-1)
    assert.equal(page.title(), undefined)
  } finally { page.dispose() }
})

// The page forgets an agent that only a line showed as the line leaves, and says so in the middle of the switch. One that was open before stays.
for (const [seen, agents] of [["the only agent opened", ["Agent child"]], ["each agent opened before", ["Agent sibling", "Agent nested", "Agent child"]]] as const) {
  test(`a press on a session row keeps the keyboard on that row while the agents list lies under the child that leaves, ${seen}`, async () => {
    const page = await mountChildPanel()
    try {
      const heldBy: string[] = []
      const press = async (sessionId: string, title: string | undefined) => {
        const row = page.sessionRow(sessionId)
        assert.ok(row)
        row.focus()
        row.click()
        await page.settle()
        assert.deepEqual([page.center.sessionId, page.title(), page.list() !== undefined], [sessionId, title, true])
        heldBy.push(page.focused() === row ? "the row" : String(page.focused()?.properties["aria-label"]))
      }
      for (const agent of agents) await page.openFromList(agent)
      page.side.box()?.focus()
      await press("fork", undefined)
      await page.middle.openLine("Review agent")
      await press("chat", "Review agent")
      assert.deepEqual(heldBy, ["the row", "the row"])
      assert.equal(page.prompts.view()?.composer.sessionId(), "child", "the child still takes the input that names no view")
    } finally { page.dispose() }
  })
}

test("a reload brings back the session, the child, both drafts and the focus, and Back still closes the child", async () => {
  const first = await mountChildPanel()
  let left: ReturnType<typeof first.leave>
  try {
    await first.middle.openLine("Review agent")
    await first.side.openLine("Nested agent")
    first.middle.type("for the chat")
    first.side.type("for the agent")
    first.side.box()?.focus()
    left = first.leave()
  } finally { first.dispose() }
  const page = await mountChildPanel({ left })
  try {
    assert.deepEqual([page.center.sessionId, page.title(), page.middle.draft(), page.side.draft()], ["chat", "Nested agent", "for the chat", "for the agent"])
    assert.ok(page.focused() === page.side.box())
    await page.press("Back", page.frame())
    assert.equal(page.title(), "Review agent")
    await page.go(-1)
    assert.equal(page.title(), undefined)
  } finally { page.dispose() }
})

test("Escape in the prompt of a running child interrupts only the child, and elsewhere in the panel it closes the panel", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    await page.works("child")
    const box = page.side.box()
    const back = page.elements().find((node) => node.properties["aria-label"] === "Back" && page.frame()?.contains(node))
    assert.ok(box && back)
    await page.keyAt(box, "Escape")
    assert.deepEqual(page.runtime.dispatched.filter(({ type }) => type.includes("interrupt")), [{ type: "subagent.interrupt", sessionId: "child" }])
    assert.equal(page.title(), "Review agent")
    await page.keyAt(back, "Escape")
    assert.equal(page.title(), undefined)
    assert.equal(page.runtime.dispatched.filter(({ type }) => type.includes("interrupt")).length, 1)
  } finally { page.dispose() }
})

test("a panel that no longer fits becomes a sheet and docks again on the same nodes, with its draft and focus (PI-INTERACTION-062)", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    const { side } = page
    const scroller = side.scroller()
    const box = side.box()
    assert.ok(scroller && box)
    const kept = [...side.rows(), scroller, box, page.frame()]
    side.type("half a message")
    box.focus()
    for (const docked of [false, true]) {
      page.layout(docked ? 1000 : 500)
      await page.settle()
      assert.equal(page.docked(), docked)
      assert.ok(kept.every((node) => node?.isConnected))
      assert.deepEqual([side.draft(), page.focused() === box], ["half a message", true])
    }
    page.layout(500)
    await side.openLine("Nested agent")
    assert.deepEqual([page.title(), page.center.sessionId], ["Nested agent", "chat"], "a link in the sheet stays in it")
  } finally { page.dispose() }
})

test("a child opened in a narrow pane takes the center, as before", async () => {
  const page = await mountChildPanel({ paneWidth: 500 })
  try {
    await page.middle.openLine("Review agent")
    assert.deepEqual([page.center.sessionId, page.title()], ["child", undefined])
  } finally { page.dispose() }
})

for (const asked of [false, true]) test(`the words of a child that finishes join the message box of its parent${asked ? ", also behind a question, and the notice says to answer first" : ""}`, async () => {
  const page = await mountChildPanel(asked ? { question: QUESTION } : {})
  try {
    await page.middle.openLine("Review agent")
    page.middle.type("for the chat")
    page.side.type("for the child")
    const parent = page.middle.box()
    const child = page.side.box()
    assert.ok(parent && child)
    child.focus()
    page.runtime.completes("child")
    await page.settle()
    assert.equal(page.middle.draft(), "for the chat\n\nfor the child")
    assert.ok(page.focused() === (asked ? child : parent))
    if (!asked) {
      page.pressPageKey("!")
      const focused = page.focused() === parent ? page.middle : page.side
      focused.type(`${focused.draft()}!`)
      assert.equal(page.middle.draft(), "for the chat\n\nfor the child!")
      assert.equal(page.side.draft(), "")
    }
    assert.equal(page.side.prompted(), true)
    assert.match(page.side.words(), /Assignment complete\. Unread messages stay in the parent session\./)
    assert.match(page.head() ?? "", /Completed/)
    assert.equal(page.middle.prompted(), !asked)
    assert.match(page.text(), asked ? /The agent finished\. Answer the question in its session first\./ : /The agent finished\. Your unsent draft is in the session's composer\./)
  } finally { page.dispose() }
})

for (const [key, act] of [["1", "answers"], ["Escape", "skips"], ["h", "starts an own answer to"]] as const) test(`a child that finishes under the keyboard keeps it, and ${key} never ${act} the question of the parent until the panel closes`, async () => {
  const page = await mountChildPanel({ question: OPEN_QUESTION })
  try {
    await page.middle.openLine("Review agent")
    page.side.type("for the child")
    page.side.box()?.focus()
    page.runtime.completes("child")
    await page.settle()
    const kept = page.focused()
    page.pressPageKey(key)
    await page.settle()
    assert.deepEqual([settlements(page), page.focused() === kept], [[], true])
    assert.ok(kept)
    assert.ok(kept === page.side.box(), "the keyboard stays in the new assignment prompt")
    assert.match(page.head() ?? "", /Subagent · Explorer · Completed/)
    await page.keyAt(kept, "Escape")
    assert.deepEqual([page.title(), settlements(page)], [undefined, []])
    page.pressPageKey("1")
    await page.settle()
    assert.deepEqual(settlements(page), ["question.answer"])
  } finally { page.dispose() }
})

test("a sibling opened from the parent takes the keyboard as the first child did, and Close gives it back to the line of the sibling (PI-INTERACTION-315)", async () => {
  const page = await mountChildPanel({ question: OPEN_QUESTION })
  try {
    await page.middle.openLine("Review agent")
    const first = page.focused()
    assert.equal(first?.properties["aria-label"], "Close panel")
    page.side.type("for the child")
    page.side.box()?.focus()
    const line = await page.middle.openLine("Sibling agent")
    assert.equal(page.title(), "Sibling agent")
    assert.equal(page.focused(), first)
    page.pressPageKey("h")
    page.pressPageKey("Escape")
    await page.settle()
    assert.deepEqual([settlements(page), page.focused() === page.side.box()], [[], true], "a letter goes to the prompt of the sibling, and the question of the parent takes no key")
    await page.press("Close panel", page.frame())
    assert.equal(page.title(), undefined)
    assert.equal(page.focused(), line)
  } finally { page.dispose() }
})

test("a number pressed on the header of a finished child answers nothing, and the question takes it once the parent has the keyboard", async () => {
  const page = await mountChildPanel({ question: QUESTION })
  try {
    page.runtime.completes("child")
    await page.middle.openLine("Review agent")
    assert.equal(page.focused()?.properties["aria-label"], "Close panel")
    page.pressPageKey("1")
    await page.settle()
    assert.deepEqual(settlements(page), [])
    page.elements().find((node) => String(node.properties.class).includes("question-panel"))?.focus()
    page.pressPageKey("1")
    await page.settle()
    assert.deepEqual(settlements(page), ["question.answer"])
  } finally { page.dispose() }
})

for (const from of ["its line", "the agents list"]) test(`a child opened from ${from} that another client deletes closes the panel and leaves the keyboard and the parent alone`, async () => {
  const page = await mountChildPanel()
  try {
    const rows = page.middle.rows()
    if (from === "its line") await page.middle.openLine("Review agent")
    else await page.openFromList("Agent child")
    assert.equal(page.title(), "Review agent")
    page.middle.box()?.focus()
    page.runtime.deletedElsewhere("child")
    await page.settle()
    assert.deepEqual([page.title(), page.list(), page.center.sessionId, page.center.notices], [undefined, undefined, "chat", []])
    assert.equal(page.focused(), page.middle.box())
    assert.ok(rows.every((node) => node.isConnected))
    assert.deepEqual(page.history.state, { flywheelSession: "chat" })
  } finally { page.dispose() }
})

test("Find and inserted text go to the view that had the keyboard last, whichever part of it had it", async () => {
  const page = await mountChildPanel()
  const finds = () => page.elements().filter((node) => node.properties.class === "find").map((node) => page.frame()?.contains(node) === true)
  try {
    await page.middle.openLine("Review agent")
    page.side.box()?.focus()
    await page.command({ type: "insertText", text: "quoted" })
    assert.deepEqual([page.middle.draft(), page.side.draft()], ["", "quoted"])
    page.side.type("")
    page.runtime.completes("child")
    await page.settle()
    page.middle.box()?.focus()
    const back = page.elements().find((node) => node.properties["aria-label"] === "Back" && page.frame()?.contains(node))
    assert.ok(back)
    back.focus()
    page.prompts.view()?.openFind()
    await page.settle()
    assert.deepEqual(finds(), [true], "the child's header had the keyboard")
    page.middle.scroller()?.focus()
    page.prompts.view()?.openFind()
    await page.settle()
    assert.deepEqual(finds(), [false, true])
  } finally { page.dispose() }
})

test("a child whose view had the keyboard last when its session left takes inserted text, Find and a bare key after the return, and the keyboard stays", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    page.side.box()?.focus()
    await page.select("other")
    page.middle.box()?.focus()
    await page.select("chat")
    assert.equal(page.title(), "Review agent")
    assert.equal(page.focused(), page.middle.box())
    assert.equal(page.prompts.view()?.composer.sessionId(), "child", "Find opens there")
    page.blur()
    page.pressPageKey("h")
    assert.equal(page.focused(), page.side.box())
    page.blur()
    await page.command({ type: "insertText", text: "quoted" })
    assert.deepEqual([page.middle.draft(), page.side.draft()], ["", "quoted"])
    page.middle.box()?.focus()
    await page.go(-1)
    await page.go(1)
    assert.equal(page.prompts.view()?.composer.sessionId(), page.center.sessionId, "only the return with the session gives the child the input")
  } finally { page.dispose() }
})

test("a child of another root than the center's holds the runner of its root while the panel shows it, and the center's attaches first", async () => {
  const page = await mountChildPanel({ open: "fork" })
  try {
    await page.middle.openLine("Review agent")
    assert.equal(page.title(), "Review agent")
    const claims = page.runtime.dispatched.flatMap((command) => command.type === "session.activate" || command.type === "session.release" ? [`${command.type} ${command.sessionId}`] : [])
    assert.deepEqual(claims, ["session.activate fork", "session.activate chat"])
    page.side.type("for the agent")
    page.runtime.completes("child")
    await page.settle()
    assert.equal(page.middle.draft(), "for the agent", "the words go to the session that the person came from (ARCH-PROTOCOL-085)")
  } finally { page.dispose() }
})

test("the session list that the child's prompt opens moves the center, and the child leaves with its parent", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    const box = page.side.box()
    assert.ok(box)
    page.side.type("/sessions")
    await page.keyAt(box, "Enter")
    const list = page.elements().find((node) => node.properties["aria-label"] === "Session list" && node.closest('[role="dialog"]') !== null)
    const row = page.elements().find((node) => list?.contains(node) === true && node.properties.role === "option" && page.textOf(node).includes("other"))
    assert.ok(row)
    row.click()
    await page.settle()
    assert.deepEqual([page.center.sessionId, page.title(), page.pathname()], ["other", undefined, "/session/other"])
    assert.deepEqual(page.panel.capture(), { chat: ["child"] })
    await page.go(-1)
    assert.deepEqual([page.center.sessionId, page.title()], ["chat", "Review agent"])
  } finally { page.dispose() }
})

test("an agent of a workflow that takes the center from a chat leaves the child behind, and Back returns the chat with its child", async () => {
  const page = await mountChildPanel()
  try {
    await page.middle.openLine("Review agent")
    const { center, history } = page
    // The workflow module's own writer, which copies the entry of the chat that it leaves.
    createRoot((end) => {
      createWorkflowNavigation({ reading: () => NO_READING, selected: () => center.sessionId, select: (id, link) => { void center.select(id, link) } }, {
        get state() { return history.state },
        pushState: (entry) => { history.pushState(entry, "") }, replaceState: (entry) => { history.replaceState(entry, "") }, back: () => { history.back() },
        addPopStateListener() {}, removePopStateListener() {},
      }).openAgent("run", "chat", { agentNodeId: "draft", follow: false, historySessionId: "member" }, "chat")
      end()
    })
    await page.settle()
    assert.deepEqual([page.center.sessionId, page.title()], ["member", undefined])
    assert.deepEqual(page.panel.capture(), { chat: ["child"] })
    await page.go(-1)
    assert.deepEqual([page.center.sessionId, page.title(), page.docked()], ["chat", "Review agent", true])
    await page.go(1)
    assert.deepEqual([page.center.sessionId, page.title()], ["member", undefined])
  } finally { page.dispose() }
})

test("the head names the persona however the child was opened, also after a switch and a reload", async () => {
  const persona = /^Subagent · Explorer · /
  const first = await mountChildPanel()
  let left: ReturnType<typeof first.leave>
  try {
    await first.openFromList("Agent nested")
    assert.match(first.head() ?? "", persona)
    await first.select("other")
    await first.select("chat")
    assert.equal(first.title(), "Nested agent")
    assert.match(first.head() ?? "", persona)
    left = first.leave()
  } finally { first.dispose() }
  const page = await mountChildPanel({ left })
  try {
    assert.equal(page.title(), "Nested agent")
    assert.match(page.head() ?? "", persona)
  } finally { page.dispose() }
})

test("a child that cannot open says so in the panel, and its Retry stays there", async () => {
  const page = await mountChildPanel({ unreadable: ["child"] })
  try {
    await page.middle.openLine("Review agent")
    const retry = page.elements().find((node) => node.tag === "button" && page.frame()?.contains(node) === true && /again|retry/i.test(page.textOf(node)))
    assert.ok(retry)
    retry.click()
    await page.settle()
    assert.deepEqual([page.center.sessionId, page.panel.view()?.sessionId, page.docked()], ["chat", "child", true])
  } finally { page.dispose() }
})
