import assert from "node:assert/strict"
import { test } from "node:test"

import { loadBudgetRenderFixture } from "../../test-support/budget-render-test-loader.js"
import { nodes, tap, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { selectionConnection } from "../../client/session/navigation/session-selection-fixture.js"
import { settle } from "../../test-support/session-connection-fixture.js"
import { runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"
import { statusView } from "../../../../tests/helpers/runtime-views.js"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"

const sessionListCss = await Bun.file(new URL("../../styles/session-list.css", import.meta.url)).text()
const tokensCss = await Bun.file(new URL("../../styles/tokens.css", import.meta.url)).text()

/** The declarations of the rules for `selector` in `css`, which holds no
 *  nested blocks. */
function declarations(css: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const [, prelude = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (prelude.replace(/\/\*[\s\S]*?\*\//g, "").trim() !== selector) continue
    for (const declaration of body.split(";")) {
      const [property, ...value] = declaration.split(":")
      if (property?.trim() && value.length > 0) found.set(property.trim(), value.join(":").trim())
    }
  }
  return found
}

/** The `@media` blocks of `css` by query, and the rules outside them. */
function mediaBlocks(css: string) {
  const blocks = new Map<string, string>()
  let outside = ""
  let from = 0
  for (const match of css.matchAll(/@media ([^{]+)\{/g)) {
    if (match.index < from) continue
    let depth = 0
    let index = match.index + match[0].length - 1
    for (; index < css.length; index += 1) {
      if (css[index] === "{") depth += 1
      else if (css[index] === "}" && --depth === 0) break
    }
    outside += css.slice(from, match.index)
    blocks.set(match[1]!.trim(), css.slice(match.index + match[0].length, index))
    from = index + 1
  }
  return { outside: outside + css.slice(from), blocks }
}

/** The line and the column where the grid of a row places `selector`. */
function cell(selector: string): readonly [line: number, column: number] {
  const [line, column] = (declarations(mediaBlocks(sessionListCss).outside, selector).get("grid-area") ?? "").split("/").map(Number)
  assert.ok(line && column, `${selector} has a place in the row`)
  return [line, column]
}

/** The words a tray button shows under its icon. */
function trayLabel(button: Parameters<typeof nodes>[0]): string | undefined {
  const label = nodes(button).find((node) => node.properties.class === "row-action-label")
  return label === undefined ? undefined : textContent(label)
}

test("a waiting row keeps its question mark without counts as totals arrive", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountSessionListBudget()
  try {
    const stable = mounted.stableControl()
    const mark = mounted.mark()
    assert.ok(mark)
    assert.equal(mark.textContent, "?")
    for (const publish of [mounted.setUpdating, mounted.setReady]) {
      publish()
      assert.equal(mounted.mark(), mark)
      assert.equal(mark.properties["aria-label"], "Waits for your answer")
      assert.doesNotMatch(mounted.text(), /\+1|~2|-3/)
      assert.equal(mounted.stableControl(), stable)
    }
  } finally { mounted.dispose() }
})

test("a row shows its live step while it works and its question while it waits, in one line that updates in place", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountSessionListBudget()
  try {
    mounted.setNeed({ working: true, step: "Run tests" })
    const line = mounted.elements().find(node => node.properties.class === "session-step")
    assert.ok(line)
    assert.equal(line.textContent, "Run tests")
    assert.equal(line.properties.hidden, false)
    mounted.setNeed({ working: true, step: "Fix lint" })
    assert.ok(line.isConnected)
    assert.equal(line.textContent, "Fix lint")
    mounted.setNeed({ awaitingAnswer: true, step: "Run tests?" })
    assert.equal(line.textContent, "Run tests?")
    mounted.setNeed({ awaitingAnswer: true, step: "Publish now?" })
    assert.ok(line.isConnected)
    assert.equal(line.textContent, "Publish now?")
    assert.equal(line.properties.hidden, false)
    mounted.setNeed({ working: false })
    assert.doesNotMatch(mounted.text(), /Publish now/)
    assert.ok(line.isConnected)
    assert.equal(line.textContent, "")
    assert.equal(line.properties.hidden, true)
    mounted.setNeed({ working: true })
    assert.equal(line.properties.hidden, true)
  } finally { mounted.dispose() }
})

test("a catalog prefix updates the step in its row without changing the row or revisiting other sessions", async () => {
  const fixture = await loadBudgetRenderFixture()
  for (const size of [3, 100]) {
    const base = selectionConnection()
    const snapshot = await base.query({ type: "snapshot" })
    const chat = { ...snapshot.rows[0]!, lifecycleState: "active", activity: "generating" } as const
    const rows = [chat, ...Array.from({ length: size - 1 }, (_, i) => ({
      ...snapshot.rows[0]!, id: `other-${i}`,
    }))]
    const listeners = new Set<(event: FrontendEvent) => void>()
    const mounted = await fixture.mountLiveSessionList({
      ...base,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      query: runtimeQuery({
        snapshot: async () => ({ ...snapshot, rows }),
        statusSnapshot: async () => ({ snapshotPosition: 0, views: [{ sessionId: chat.id, view: statusView("generating") }] }),
      }, base.query),
    })
    try {
      const reads = mounted.reads()
      const row = mounted.row(chat.id)
      for (let position = 1; position <= 3; position++) {
        const step = `Check ${position}`
        for (const listener of listeners) listener({ type: "patch", patch: {
          cursor: { scope: "session", domain: "session", sessionId: chat.id }, position, prevPosition: position - 1,
          payload: { kind: "session.updated", row: { ...structuredClone(chat), step } },
        } })
        assert.equal(mounted.row(chat.id), row)
        assert.equal(mounted.listed()[0]?.step, step)
        assert.ok(row)
        assert.equal(textContent(nodes(row).find(node => node.properties.class === "session-step")!), step)
        assert.equal(mounted.reads(), reads)
        assert.equal(mounted.frames().length, 0)
      }
    } finally { mounted.dispose() }
  }
})

test("the list reveals its selected row on first show, not on updates or later shows", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountSessionListBudget()
  try {
    const row = mounted.selectedRow()
    assert.ok(row)
    assert.equal(row.properties.scrolledIntoView, undefined)
    mounted.show()
    assert.deepEqual(row.properties.scrolledIntoView, { block: "nearest", behavior: "instant" })
    delete row.properties.scrolledIntoView
    mounted.setReady()
    assert.equal(row.properties.scrolledIntoView, undefined)
    // An interrupted chat blocks nothing on the person, so its row carries no mark.
    mounted.setNeed({ awaitingAnswer: false, admittedActions: ["chat.resume"] })
    assert.equal(mounted.mark()?.properties["aria-hidden"], true)
  } finally { mounted.dispose() }
})

test("search matches title prefixes immediately and adds message results for longer words without replacing rows", async () => {
  const answers: Array<PromiseWithResolvers<{ chats: { sessionId: string; entryId: string; snippet: string; excerpt?: { source: "checkpoint"; text: string } }[] }>> = []
  const signals: AbortSignal[] = []
  const mounted = (await loadBudgetRenderFixture()).mountSessionListSearch((_query, signal) => {
    const answer = Promise.withResolvers<{ chats: { sessionId: string; entryId: string; snippet: string; excerpt?: { source: "checkpoint"; text: string } }[] }>()
    answers.push(answer)
    signals.push(signal)
    return answer.promise
  })
  const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  try {
    // The list brings the message index current as it opens.
    assert.equal(mounted.prepared(), 1)
    mounted.setFilter("pipe kaf")
    assert.deepEqual(mounted.rowOrder(), ["kafka"], "each word can match a different title prefix")
    mounted.setFilter("afka")
    assert.deepEqual(mounted.rowOrder(), ["kafka"], "the rows of the last search stay while the messages are searched")
    assert.equal(mounted.busy(), true, "a word inside a title word is not a match")
    assert.equal(mounted.updating(), "Searching messages...")
    mounted.setFilter("ot")
    assert.deepEqual(mounted.rowOrder(), ["other"])
    await pause()
    assert.equal(answers.length, 0, "a two-letter word does not search the messages")
    assert.equal(mounted.updating(), undefined)
    assert.doesNotMatch(mounted.text(), /Searching messages/)

    mounted.setFilter("kafk")
    assert.deepEqual(mounted.rowOrder(), ["kafka"])
    const titleRow = mounted.row("kafka")
    await pause()
    assert.equal(mounted.updating(), "Searching messages...", "title matches do not finish the message search")
    mounted.setFilter("kafka")
    await pause()
    assert.equal(answers.length, 2)
    assert.equal(signals[0]!.aborted, true, "a replaced search is withdrawn")
    assert.equal(signals[1]!.aborted, false)
    answers[1]!.resolve({ chats: [{ sessionId: "other", entryId: "e7", snippet: "the [kafka] lag", excerpt: { source: "checkpoint", text: "PR open" } }, { sessionId: "kafka", entryId: "e1", snippet: "[kafka]" }] })
    await pause()
    // A replaced query's late answer never shows.
    answers[0]!.resolve({ chats: [{ sessionId: "third", entryId: "e9", snippet: "[kafk]" }] })
    await pause()

    assert.deepEqual(mounted.rowOrder(), ["kafka", "other"])
    assert.equal(mounted.row("kafka"), titleRow, "an answer must not replace a title match")
    assert.match(mounted.text(), /In messages/)
    assert.match(mounted.text(), /the kafka lag/)
    assert.match(mounted.text(), /PR open/)
    mounted.click("other")
    assert.deepEqual(mounted.opened, ["other@e7"])

    // A new query keeps the last answer's rows, less the chats that match by title now, until its own answer
    // replaces them in place. "kafka" no longer matches by title, so its found row shows.
    mounted.setFilter("lag")
    assert.deepEqual(mounted.rowOrder(), ["other", "kafka"])
    const foundRow = mounted.row("other")
    assert.equal(mounted.updating(), "Searching messages...", "found rows of the last query are marked")
    assert.equal(mounted.busy(), true)
    assert.ok(foundRow)
    const snippet = nodes(foundRow).find(node => node.properties.class === "session-found-snippet")
    assert.ok(snippet)
    snippet.clientWidth = 160
    await pause()
    answers[2]!.resolve({ chats: [
      { sessionId: "other", entryId: "e8", snippet: "the [lag] was resolved in staging", excerpt: { source: "checkpoint", text: "the lag was resolved in production" } },
      { sessionId: "third", entryId: "e9", snippet: "[lag] again", excerpt: { source: "checkpoint", text: "lag again" } },
    ] })
    await pause()
    assert.deepEqual(mounted.rowOrder(), ["other", "third"])
    assert.equal(mounted.updating(), undefined)
    assert.equal(mounted.busy(), false)
    assert.equal(mounted.text().match(/the lag/g)?.length, 1, "a matching excerpt does not repeat the snippet")
    assert.equal(mounted.text().match(/lag again/g)?.length, 1)
    mounted.click("other")
    assert.deepEqual(mounted.opened, ["other@e7", "other@e8"])
    assert.equal(mounted.row("other"), foundRow, "a new answer must not replace a row it keeps")

    // A failed search clears the rows and says why; Retry asks for the same words again.
    mounted.setFilter("lags")
    await pause()
    answers[3]!.reject(new Error("index closed"))
    await pause()
    assert.deepEqual(mounted.rowOrder(), [])
    assert.match(mounted.text(), /Could not search messages: /)
    assert.doesNotMatch(mounted.text(), /No sessions match/)
    mounted.press("Retry")
    await pause()
    assert.equal(answers.length, 5)
    answers[4]!.resolve({ chats: [] })
    await pause()
    assert.match(mounted.text(), /No sessions match/)
    mounted.setFilter("lagsx")
    assert.match(mounted.text(), /Reading…/)
    assert.doesNotMatch(mounted.text(), /No sessions match/)

    // Words that only messages can match keep the rows of the last search, which still open their sessions.
    mounted.setFilter("kafka")
    const title = mounted.row("kafka")
    assert.ok(title)
    mounted.setFilter("kafka lag")
    assert.deepEqual(mounted.rowOrder(), ["kafka"])
    assert.ok(mounted.row("kafka") === title)
    assert.equal(mounted.busy(), true)
    assert.equal(mounted.updating(), "Searching messages...")
    title.click()
    assert.deepEqual(mounted.selected, ["kafka"])
    await pause()
    answers.at(-1)!.resolve({ chats: [{ sessionId: "third", entryId: "e2", snippet: "[kafka] [lag]" }] })
    await pause()
    assert.deepEqual(mounted.rowOrder(), ["third"])
    assert.equal(mounted.busy(), false)

    mounted.setFilter("")
    assert.deepEqual(mounted.rowOrder(), ["kafka", "other", "third"])
  } finally { mounted.dispose() }
})

test("a message search that a dropped connection took runs again on the next one, and says nothing of the drop", async () => {
  const answers: PromiseWithResolvers<{ chats: { sessionId: string; entryId: string; snippet: string }[] }>[] = []
  const mounted = (await loadBudgetRenderFixture()).mountSessionListSearch(() => {
    const answer = Promise.withResolvers<{ chats: { sessionId: string; entryId: string; snippet: string }[] }>()
    answers.push(answer)
    return answer.promise
  })
  const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  try {
    mounted.setFilter("lag")
    await pause()
    for (const lost of [0, 1]) {
      mounted.lanes.end()
      answers[lost]!.reject(mounted.laneLost())
      await pause()
      assert.equal(mounted.updating(), "Searching messages...")
      assert.doesNotMatch(mounted.text(), /Could not search|Retry|No sessions match/)
      assert.equal(answers.length, lost + 1, "no search runs again before the connection recovers")
      mounted.lanes.open()
      await pause()
      assert.equal(answers.length, lost + 2)
    }
    answers[2]!.resolve({ chats: [{ sessionId: "other", entryId: "e1", snippet: "the [lag]" }] })
    await pause()
    assert.deepEqual(mounted.rowOrder(), ["other"])
  } finally { mounted.dispose() }
})

test("a Retry that a shorter filter withdraws leaves nothing that says it searches", async () => {
  const answers: PromiseWithResolvers<{ chats: [] }>[] = []
  const mounted = (await loadBudgetRenderFixture()).mountSessionListSearch(() => {
    const answer = Promise.withResolvers<{ chats: [] }>()
    answers.push(answer)
    return answer.promise
  })
  const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  try {
    mounted.setFilter("lag fix")
    await pause()
    answers[0]!.reject(new Error("disk full"))
    await pause()
    mounted.press("Retry")
    assert.match(mounted.text(), /disk full/, "the reason stays while Retry searches")
    mounted.setFilter("lag fi")
    await pause()
    assert.match(mounted.text(), /No sessions match/)
    assert.doesNotMatch(mounted.text(), /Reading…|Searching messages/)
    assert.equal(answers.length, 1)
    // A second failure of the same words ends the wait of its own Retry.
    mounted.setFilter("lag fix")
    mounted.press("Retry")
    await pause()
    answers[1]!.reject(new Error("index gone"))
    await pause()
    assert.match(mounted.text(), /index gone/)
    mounted.press("Retry")
    await pause()
    assert.equal(answers.length, 3)
  } finally { mounted.dispose() }
})

test("a found message keeps its marked words through an equal answer and updates them in place", async () => {
  let snippet = "the [kafka] lag"
  const mounted = (await loadBudgetRenderFixture()).mountSessionListSearch(async () => ({ chats: [{ sessionId: "other", entryId: "e1", snippet }] }))
  const search = async (query: string) => {
    mounted.setFilter(query)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  const passage = () => {
    const row = mounted.row("other")
    return row && nodes(row).find(node => node.properties.class === "session-found-snippet")
  }
  try {
    await search("lagg")
    const shown = passage()
    const mark = shown && nodes(shown).find(node => node.tag === "mark")
    assert.ok(shown && mark)
    assert.equal(textContent(shown), "the kafka lag")
    await search("laggi")
    assert.ok(passage() === shown && nodes(shown).includes(mark), "an equal answer must not replace the marked words")
    snippet = "the [relay] is slow"
    await search("laggin")
    assert.equal(textContent(shown), "the relay is slow")
    assert.ok(nodes(shown).includes(mark))
    assert.equal(textContent(mark), "relay")
  } finally { mounted.dispose() }
})

for (const outcome of ["answer", "skip", "last", "unanswered", "again"] as const) test(`returning to the list after a question: ${outcome}`, async () => {
  const ids = ["a", "b", "c", "d", "e", "f"]
  const chats = ids.map(id => ({ id, title: id, kind: "chat" as const, lifecycleState: "active" as const, active: true, working: false, lastUpdated: new Date().toISOString(), totalsLoading: false }))
  const mounted = (await loadBudgetRenderFixture()).mountSessionListUnread(chats, "d")
  try {
    const waiting = ids.map((sessionId, i) => ({ sessionId, openedAt: 10 - i }))
    mounted.setWaiting(outcome === "last" ? [waiting[3]!] : waiting)
    const list = mounted.list()!
    const selected = mounted.row("d")!
    if (outcome === "skip") mounted.actions.cancelQuestion("ask")
    else if (outcome !== "unanswered") mounted.actions.answer("ask", { Which: { kind: "freeform", text: "A" } })
    await settle()
    const rest = waiting.filter(row => row.sessionId !== "d")
    if (outcome !== "unanswered") mounted.setWaiting(outcome === "last" ? [] : outcome === "again" ? [{ sessionId: "d", openedAt: 12 }, ...rest] : rest)
    assert.equal(list.properties.scrolledIntoView, undefined)
    mounted.setShown(true)
    assert.equal(mounted.row("d"), selected)
    if (outcome === "last" || outcome === "unanswered") {
      assert.deepEqual(selected.properties.scrolledIntoView, { block: "nearest", behavior: "instant" })
      assert.equal(list.properties.scrolledIntoView, undefined)
    } else {
      assert.deepEqual(mounted.rowOrder(), outcome === "again" ? ["d", "a", "b", "c", "e", "f"] : ["a", "b", "c", "e", "f", "d"])
      assert.deepEqual(list.properties.scrolledIntoView, { block: "start", behavior: "instant" })
      assert.equal(selected.properties.scrolledIntoView, undefined)
      delete list.properties.scrolledIntoView
      mounted.actions.cancelQuestion("another")
      await settle()
      mounted.setWaiting(rest.slice(1))
      assert.equal(list.properties.scrolledIntoView, undefined, "a rail that stays visible does not move")
      mounted.setShown(false)
      mounted.setShown(true)
      assert.ok(list.properties.scrolledIntoView, "a mounted phone list honors the next return")
    }
  } finally { mounted.dispose() }
})

test("a stopped unread chat lists under Needs you after a question and moves to Recent in its own row once read", async () => {
  const now = Date.now()
  const chat = (id: string, overrides: { readonly awaitingAnswer?: true; readonly working?: true } = {}) => ({ id, title: id, shortTitle: `${id} tab`, kind: "chat" as const, lifecycleState: "inactive" as const, active: false, working: false, lastUpdated: new Date(now).toISOString(), totalsLoading: false, ...overrides })
  const mounted = (await loadBudgetRenderFixture()).mountSessionListUnread([chat("asked", { awaitingAnswer: true }), chat("done"), chat("failed"), chat("busy", { working: true })])
  try {
    mounted.setWaiting([{ sessionId: "asked", openedAt: now }])
    mounted.setUnread({
      stopped: [
        { sessionId: "done", ending: { kind: "completed" }, firstLine: "The fix is in place", stoppedAt: now - 3 * 3_600_000, stopKey: "entry-done" },
        { sessionId: "failed", ending: { kind: "failed", failure: "api_overloaded" }, stoppedAt: now - 4 * 3_600_000, stopKey: "stop-failed" },
      ],
      unread: ["busy"], turns: {},
    })
    assert.deepEqual(mounted.rowOrder(), ["asked", "done", "failed", "busy"])
    assert.deepEqual(mounted.headings(), ["Needs you", "Working"])
    const tiers = () => mounted.rowOrder().map(id => [id, mounted.row(id)?.properties["data-tier"]])
    assert.deepEqual(tiers(), [["asked", "ask"], ["done", "card"], ["failed", "card"], ["busy", "card"]])
    assert.match(mounted.rowText("done"), /The fix is in place/)
    assert.match(mounted.rowText("done"), /3h/)
    assert.doesNotMatch(mounted.rowText("done"), /done tab/)
    const done = mounted.mark("done")
    assert.ok(done)
    assert.equal(done.textContent, "✓")
    assert.match(mounted.rowText("failed"), /The provider is overloaded/)
    assert.equal(mounted.mark("failed")?.textContent, "!")
    assert.equal(mounted.unreadMark("failed")?.properties["aria-hidden"], true)
    // A working chat with unread messages keeps its place under Working.
    const unreadMark = mounted.unreadMark("busy")
    assert.ok(unreadMark)
    assert.equal(unreadMark.properties["aria-label"], "Unread")
    assert.equal(unreadMark.properties.title, "New messages you have not read")
    assert.equal(textContent(unreadMark), "")
    assert.equal(unreadMark.properties["aria-hidden"], undefined)
    assert.equal(mounted.unreadMark("done")?.properties["aria-hidden"], true)

    // The grid places the same dot after the elbow or before the time.
    const parts = nodes(mounted.row("busy")!)
    const part = (name: string) => parts.findIndex(node => node.properties.class === name)
    assert.equal(parts.filter(node => node.properties.class === "session-unread").length, 1)
    assert.ok(unreadMark.parent === parts[part("session-when")]!.parent, "the dot is a part of the row's own grid")
    assert.ok(part("session-unread") < part("session-when"))
    const card = '.session-row[data-tier="card"] .session-unread'
    const [elbowLine, elbowColumn] = cell('.session-row[data-tier="card"] .session-row-body::before')
    const [dotLine, dotColumn] = cell(card)
    const [markLine, markColumn] = cell(".session-row[data-tier] .session-mark")
    const [textLine, textColumn] = cell(".session-row[data-tier] .session-meta")
    assert.deepEqual([elbowLine, dotLine, markLine, textLine], [2, 2, 2, 2])
    assert.ok(elbowColumn < dotColumn && dotColumn < markColumn && markColumn < textColumn, "the dot follows the elbow before the mark and text")
    const [flatLine, flatColumn] = cell(".session-unread")
    const [timeLine, timeColumn] = cell(".session-when")
    assert.deepEqual([flatLine, flatColumn], [timeLine, timeColumn - 1], "a flat row's dot is directly before its time")

    // A live error replaces the spinner, not the unread dot or the Working group.
    const notice = { id: "error", scope: "session", presentation: "transcript.unavailable", severity: "error", title: "Error", message: "Failed", startedAt: now, updatedAt: now } as const
    mounted.setListed(mounted.listed().map(listedRow => listedRow.id === "busy" ? { ...listedRow, notices: [notice] } : listedRow))
    assert.deepEqual(mounted.headings(), ["Needs you", "Working"])
    assert.equal(mounted.unreadMark("busy"), unreadMark)
    assert.equal(unreadMark.properties["aria-hidden"], undefined)
    assert.equal(mounted.mark("busy")?.textContent, "!")
    assert.equal(mounted.mark("busy")?.properties["aria-label"], "Error")

    // Only a question offers Answer, which opens its session once, not once more as a tap on the card.
    assert.equal(nodes(mounted.row("done")!).some(node => node.properties.class === "session-answer"), false)
    const answer = nodes(mounted.row("asked")!).find(node => node.properties.class === "session-answer")
    assert.ok(answer)
    tap(answer)
    assert.deepEqual(mounted.opened, ["asked"])

    // The marks that apply to each row: a question is answered, not read.
    assert.ok(mounted.action("done", "Mark read"))
    assert.equal(mounted.action("done", "Mark unread"), undefined)
    assert.ok(mounted.action("busy", "Mark read"))
    assert.equal(mounted.action("asked", "Mark read"), undefined)
    assert.equal(mounted.action("asked", "Mark unread"), undefined)
    const markButton = mounted.action("done", "Mark read")
    assert.ok(markButton)
    assert.equal(trayLabel(markButton), "Mark read")
    const markRead = markButton.properties.onClick
    if (typeof markRead === "function") markRead({ stopPropagation() {} })
    assert.deepEqual(mounted.marked, ["read:done"])

    // An equal set published again keeps every row and its marks.
    const row = mounted.row("done")
    const busyRow = mounted.row("busy")
    mounted.setUnread({ stopped: [{ sessionId: "done", ending: { kind: "completed" }, firstLine: "The fix is in place", stoppedAt: now - 3 * 3_600_000, stopKey: "entry-done" }], unread: [], turns: {} })
    assert.equal(mounted.row("done"), row)
    assert.equal(mounted.action("done", "Mark read"), markButton)
    assert.equal(mounted.unreadMark("busy"), unreadMark)
    assert.equal(unreadMark.properties["aria-hidden"], true)
    assert.equal(unreadMark.properties.title, undefined)
    assert.equal(mounted.row("busy"), busyRow, "reading a chat must not replace its row")

    // Unread again as its work ends: the row turns flat and keeps its dot.
    const listed = mounted.listed()
    mounted.setListed(listed.map(listedRow => listedRow.id === "busy" ? { ...listedRow, working: false } : listedRow))
    mounted.setUnread({ stopped: [], unread: ["busy"], turns: {} })
    assert.equal(mounted.row("busy"), busyRow)
    assert.equal(busyRow?.properties["data-tier"], undefined)
    assert.equal(mounted.unreadMark("busy"), unreadMark)
    assert.equal(unreadMark.properties["aria-hidden"], undefined)
    assert.equal(unreadMark.properties["aria-label"], "Unread")
    mounted.setListed(listed)

    // Read: the same row moves to Recent and drops the final message.
    mounted.setUnread({ stopped: [], unread: [], turns: {} })
    assert.equal(mounted.row("done"), row, "reading a chat must not replace its row")
    assert.deepEqual(tiers(), [["asked", "ask"], ["busy", "card"], ["done", undefined], ["failed", undefined]], "the same row loses its card with its group")
    assert.doesNotMatch(mounted.rowText("done"), /The fix is in place|done tab/)
    assert.equal(mounted.mark("done"), done)
    assert.equal(done.textContent, "")
    // One mark button changes its words, so a focused button stays focused.
    assert.equal(mounted.action("done", "Mark unread"), markButton)
    assert.equal(trayLabel(markButton), "Mark unread")
    assert.equal(markButton.properties["aria-label"], "Mark done unread")
    assert.equal(mounted.action("done", "Mark read"), undefined)
    const markUnread = mounted.action("done", "Mark unread")?.properties.onClick
    if (typeof markUnread === "function") markUnread({ stopPropagation() {} })
    assert.deepEqual(mounted.marked, ["read:done", "unread:done"])
  } finally { mounted.dispose() }
})

test("every tray action names itself in visible words beside its unchanged accessible name", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountSessionListBudget()
  try {
    mounted.setNeed({ active: true, awaitingAnswer: false })
    mounted.setErrors([{ sessionId: "unreadable", scope: "metadata", reason: "Bad metadata" }])
    const buttons = mounted.elements().filter((node) => node.tag === "button" && String(node.properties.class).includes("row-action"))
    assert.deepEqual(buttons.map((button) => [trayLabel(button), button.properties["aria-label"], button.properties.title]), [
      ["Copy ID", "Copy session ID for Session A", "Copy session ID"],
      ["Rename", "Rename Session A", "Rename"],
      ["Close", "Close session Session A", "Close session"],
      ["Delete", "Delete Session A", "Delete permanently"],
      ["Copy ID", "Copy session ID for unreadable", "Copy session ID"],
      ["Delete", "Delete unreadable", "Delete permanently"],
    ])

    // A finger's tray has room for each word, including a two-line mark action.
    const { outside, blocks } = mediaBlocks(sessionListCss)
    const tray = declarations(outside, ".session-row-actions .row-action")
    assert.equal(tray.get("width"), "52px")
    const label = declarations(outside, ".row-action-label")
    assert.notEqual(label.get("white-space"), "nowrap")
    assert.equal(label.get("overflow"), undefined)
    assert.equal(label.get("text-overflow"), undefined)
    const fontSize = Number(tokensCss.match(new RegExp(`${label.get("font-size")?.slice(4, -1)}:\\s*(\\d+)px`))?.[1])
    // 0.7em is wider than the mean glyph of a system sans face, so a label
    // under this bound fits.
    const longest = Math.max(...buttons.map((button) => trayLabel(button)?.length ?? 0), "unread".length)
    assert.ok(longest * fontSize * 0.7 <= 52, `${longest} characters at ${fontSize}px fit 52px`)

    // A pointer's tray stays the icons it was, each named by its tooltip.
    const pointer = blocks.get("(hover: hover) and (pointer: fine)") ?? ""
    assert.equal(declarations(pointer, ".row-action-label").get("display"), "none")
    const pointerTray = declarations(pointer, ".session-row-actions .row-action")
    assert.deepEqual([pointerTray.get("width"), pointerTray.get("height")], ["20px", "20px"])
  } finally { mounted.dispose() }
})

test("a row's age follows the clock in place, with one clock for the list and no new layout", async () => {
  const now = Date.now()
  const chat = (id: string) => ({ id, title: id, kind: "chat" as const, lifecycleState: "inactive" as const, active: false, working: false, lastUpdated: new Date(now).toISOString(), totalsLoading: false })
  const mounted = (await loadBudgetRenderFixture()).mountSessionListUnread([chat("newer"), chat("older")])
  try {
    mounted.setUnread({ stopped: [], unread: [], turns: { newer: now - 30_000, older: now - 600_000 } })
    const age = (id: string) => { const row = mounted.row(id); return row === undefined ? undefined : nodes(row).find((node) => node.properties.class === "session-when") }
    const rows = [mounted.row("newer"), mounted.row("older")]
    const labels = [age("newer"), age("older")]
    assert.deepEqual(labels.map((label) => label === undefined ? undefined : textContent(label)), ["now", "10m"])
    assert.equal(mounted.clocks(), 1, "the list owns one clock, not one for each row")
    const reads = mounted.reads()

    mounted.advance(90_000)
    assert.deepEqual([age("newer"), age("older")].map((label) => label === undefined ? undefined : textContent(label)), ["2m", "12m"])
    assert.ok(mounted.row("newer") === rows[0] && mounted.row("older") === rows[1], "a tick must not replace a row")
    assert.ok(age("newer") === labels[0] && age("older") === labels[1], "a tick changes the label's text, not its node")
    assert.deepEqual(mounted.rowOrder(), ["newer", "older"])
    assert.equal(mounted.reads(), reads, "a tick reads no list data, so it lays out nothing again")
  } finally { mounted.dispose() }
  assert.equal(mounted.clocks(), 0, "the clock stops with the list")
})
