import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../src/protocol/runtime/app-service-types.js"
import { mutationEvidenceFixture } from "../../../../tests/fixtures/mutation-evidence-fixture.js"
import { mountToolGroup } from "./render-ownership-loader-fixture.js"

const tool = (id: string): FrontendToolEntry => ({
  kind: "tool", id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: id },
  timestamp: 3000, status: "completed", content: "", filetype: "ts",
})

describe("a window that opened inside a turn", () => {
  const person: FrontendOutputBlock = { kind: "userMessage", id: "person", content: "Do it", timestamp: 1000, pending: false, injected: false }
  const narration: FrontendOutputBlock = { kind: "text", id: "narration", content: "Working", timestamp: 4000 }
  const answer: FrontendOutputBlock = { kind: "text", id: "answer", content: "Done", timestamp: 9000 }
  const opened = [tool("second"), tool("third"), narration, answer]
  const whole = [person, tool("first"), ...opened]
  const rest = { activity: "idle", interruptible: false } as const
  const groupOf = (mounted: ReturnType<typeof mountToolGroup>) => mounted.rows().find(row => row.id.startsWith("toolGroup:"))

  test("settlement keeps narration mounted and a search hit reopens both a closed turn and its group", () => {
    const mounted = mountToolGroup(whole)
    try {
      const progress = mounted.rows().find(row => row.id === "text:narration")?.node
      assert.ok(progress)
      mounted.publish(rest)
      assert.equal(mounted.foldOpen(), true)
      assert.ok(mounted.elements().includes(progress))
      assert.equal(mounted.elements().some(node => node.properties.class === "work-divider"), false)
      mounted.toggleFold()
      assert.equal(mounted.foldOpen(), false)
      mounted.markBlock("tool:third")
      mounted.mutate()
      assert.equal(mounted.foldOpen(), true)
      assert.equal(mounted.groupOpen(), true)
      assert.match(mounted.text(), /third/)
      const viewport = mounted.viewport()
      const call = mounted.elements().find(node => node.properties["data-find-block"] === "tool:third")
      assert.ok(viewport && call)
      assert.equal(call.properties.scrolledIntoView, undefined, "a call without a height is not in view yet")
      viewport.clientHeight = 400
      call.properties.rectHeight = 20
      mounted.mutate()
      assert.deepEqual(call.properties.scrolledIntoView, { block: "center", behavior: "instant" })
      assert.equal(groupOf(mounted)?.node.properties.scrolledIntoView, undefined, "the landing names the call, not its group")
      mounted.toggle()
      mounted.publish({ blocks: [...whole] })
      assert.equal(mounted.groupOpen(), false, "an old mark is not an instruction to reopen")
      mounted.markBlock("tool:third")
      assert.equal(mounted.groupOpen(), true, "choosing the same hit again opens it")
    } finally { mounted.dispose() }
  })

  test("a settled turn with a completed file change keeps its answer and tool row and adds no file summary", async () => {
    const fixture = await mutationEvidenceFixture({ version: 1, files: [{ path: "src/edited.ts", change: "modified", unifiedDiff: "@@ -1 +1 @@\n-old\n+new" }], omissions: [] })
    const edit: FrontendToolEntry = {
      kind: "tool", id: "edit", name: "edit", action: "file_edit", fileChangeKind: "patch", status: "completed", timestamp: 3000,
      presentation: { name: "Edit", detail: "src/edited.ts" }, mutationEvidence: fixture.evidence,
    }
    // The file index is already acquired, as after an earlier visit, so a summary has its files at once.
    await fixture.reader.open("tool:edit", fixture.evidence.manifest).loadFiles()
    const mounted = mountToolGroup([person, edit, answer], undefined, false, false, fixture.reader)
    try {
      const answerRow = mounted.rows().find(row => row.id === "text:answer")?.node
      const editRow = mounted.rows().find(row => row.id === "tool:edit")?.node
      assert.ok(answerRow && editRow)
      mounted.publish(rest)
      assert.equal(mounted.foldOpen(), true)
      assert.ok(mounted.elements().includes(answerRow))
      assert.ok(mounted.elements().includes(editRow))
      assert.match(mounted.text(), /Done/)
      assert.equal(mounted.elements().some(node => node.properties.class === "turn-changes"), false)
      assert.doesNotMatch(mounted.text(), /Changed \d+ files?|edited \d+ files?|file count incomplete/)
      mounted.toggleFold()
      assert.equal(mounted.foldOpen(), false)
      assert.ok(mounted.elements().includes(answerRow))
      assert.match(mounted.text(), /Done/)
      assert.doesNotMatch(mounted.text(), /Changed \d+ files?|edited \d+ files?|file count incomplete/)
    } finally { mounted.dispose(); fixture.reader.dispose() }
  })

  test("jumps to a watched command in a folded group and acknowledges only visible, painted line counts", async () => {
    const command = (id: string, lineCount: number) => ({
      ...tool(id), content: `lines from ${id}`, watchCommand: { processId: id, lineCount, outcome: "Stopped" },
    })
    const history = (count: number) => [person, command("first", 7), command("second", count), narration, answer]
    const mounted = mountToolGroup([answer], { sessionId: "render-ownership", following: true, open: [], closed: ["turnFold:text:answer"] })
    try {
      mounted.publish({ ...rest, startBlockIndex: 4 })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.properties.rectHeight = 400
      viewport.clientHeight = 400
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      mounted.receiveWatch("second", 12, 2)
      const jump = mounted.watchJump()
      assert.ok(jump)
      assert.match(String(jump.properties["aria-label"]), /2 new lines/i)
      mounted.receiveWatch("first", 7, 1)
      const click = jump.properties.onClick
      if (typeof click !== "function") throw new TypeError("Missing watch jump")
      await click()
      assert.deepEqual(mounted.watchRequests(), ["second"])
      assert.equal(mounted.watchJump(), jump, "requesting a page does not read the lines")
      mounted.publish({ blocks: history(11), startBlockIndex: 0 })
      mounted.frame()
      mounted.mutate()
      assert.equal(mounted.foldOpen(), true)
      assert.equal(mounted.groupOpen(), true)
      assert.match(mounted.text(), /lines from second/)
      const header = (id: string) => mounted.elements().find(node => node.properties["data-watch-tool"] === id)
      const second = header("second")
      assert.ok(second)
      assert.deepEqual(second.properties.scrolledIntoView, { block: "center", behavior: "instant" })
      second.properties.rectHeight = 20
      second.properties.rectTop = 350
      scroll()
      assert.match(String(jump.properties["aria-label"]), /2 new lines/i, "the composer covers the heading")
      second.properties.rectTop = 150
      scroll()
      assert.equal(mounted.watchJump(), jump)
      assert.match(String(jump.properties["aria-label"]), /1 new line\b/i)
      mounted.publish({ blocks: history(12) })
      mounted.mutate()
      assert.equal(header("second"), second)
      assert.ok(mounted.watchJump(), "the other watch remains unread")
      const first = header("first")
      assert.ok(first)
      await click()
      assert.deepEqual(mounted.watchRequests(), ["second", "first"], "the same control now leads to the other watch")
      assert.deepEqual(first.properties.scrolledIntoView, { block: "center", behavior: "instant" })
      first.properties.rectHeight = 20
      first.properties.rectTop = 50
      scroll()
      assert.equal(mounted.watchJump(), undefined)
    } finally { mounted.dispose() }
  })

  for (const settled of [1, 32]) test(`only pending headings are measured beside ${settled} settled watches`, () => {
    const history = Array.from({ length: settled + 1 }, (_, i) => [
      { ...tool(`watch${i}`), watchCommand: { processId: `p${i}`, lineCount: 1, outcome: "Stopped" } },
      { ...answer, id: `answer${i}` },
    ]).flat()
    const mounted = mountToolGroup(history, {
      sessionId: "render-ownership", following: true, open: Array.from({ length: settled + 1 }, (_, i) => `toolGroup:tool:watch${i}`),
    })
    try {
      mounted.publish(rest)
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.properties.rectHeight = 400
      const headings = mounted.elements().filter(node => node.properties["data-watch-tool"] !== undefined)
      assert.equal(headings.length, settled + 1)
      const measured: string[] = []
      for (const heading of headings) {
        const measure = heading.getBoundingClientRect
        heading.getBoundingClientRect = () => {
          measured.push(String(heading.properties["data-watch-tool"]))
          return measure()
        }
      }
      mounted.receiveWatch(`watch${settled}`, 1, 1)
      mounted.mutate()
      assert.ok(mounted.watchJump())
      assert.deepEqual(measured, [`watch${settled}`])
      const pending = headings.at(-1)
      const other = headings[0]
      assert.ok(pending && other)
      other.properties.rectHeight = 20
      other.properties.rectTop = 50
      mounted.receiveWatch("watch0", 1, 1)
      mounted.mutate()
      assert.equal(measured.length, 3, "the later visible delivery also counts while the oldest is offscreen")
      pending.properties.rectHeight = 20
      pending.properties.rectTop = 100
      mounted.mutate()
      assert.equal(measured.length, 4)
      assert.equal(mounted.watchJump(), undefined)
    } finally { mounted.dispose() }
  })

  test("removing inert from a containing pane acknowledges a visible watch without another transcript change", () => {
    const watch = { ...tool("watch"), watchCommand: { processId: "p", lineCount: 1, outcome: "Stopped" } }
    const mounted = mountToolGroup([watch, answer])
    try {
      mounted.toggle()
      const viewport = mounted.viewport()
      const heading = mounted.elements().find(node => node.properties["data-watch-tool"] === "watch")
      assert.ok(viewport && heading)
      viewport.properties.rectHeight = 400
      heading.properties.rectHeight = 20
      heading.properties.rectTop = 50
      mounted.setPaneInert(true)
      mounted.receiveWatch("watch", 1, 1)
      mounted.mutate()
      assert.ok(mounted.watchJump())
      mounted.setPaneInert(false)
      assert.equal(mounted.watchJump(), undefined)
    } finally { mounted.dispose() }
  })

  test("a close after a watch jump holds when an older call joins the group", () => {
    const watch = { ...tool("watch"), content: "recorded line", watchCommand: { processId: "p", lineCount: 1, outcome: "Stopped" } }
    const mounted = mountToolGroup([watch, answer])
    try {
      mounted.publish({ ...rest, startBlockIndex: 1 })
      mounted.markBlock("tool:watch")
      assert.match(mounted.text(), /recorded line/)
      mounted.toggle()
      assert.doesNotMatch(mounted.text(), /recorded line/)
      mounted.publish({ blocks: [tool("earlier"), watch, answer], startBlockIndex: 0 })
      mounted.frame()
      mounted.toggle()
      assert.equal(mounted.groupOpen(), true)
      assert.doesNotMatch(mounted.text(), /recorded line/, "opening the group does not undo a manual close")
    } finally { mounted.dispose() }
  })

  test("a watch jump reopens an explicitly closed command body and keeps it open as the group grows", () => {
    const watch = { ...tool("watch"), content: "recorded line", watchCommand: { processId: "p", lineCount: 1 } }
    const mounted = mountToolGroup([watch])
    try {
      const click = mounted.elements().find(node => node.properties["data-watch-tool"] === "watch")?.properties.onClick
      if (typeof click !== "function") throw new TypeError("Missing watch disclosure")
      click()
      assert.match(mounted.text(), /recorded line/)
      click()
      assert.doesNotMatch(mounted.text(), /recorded line/)
      mounted.markBlock("tool:watch")
      assert.match(mounted.text(), /recorded line/)
      mounted.publish({ blocks: [watch, tool("next")] })
      assert.match(mounted.text(), /recorded line/)
    } finally { mounted.dispose() }
  })

  test("keeps the inherited fold through recovery and a session return, then restores the reader's close on reload", () => {
    const mounted = mountToolGroup(opened)
    let reading
    try {
      mounted.publish({ ...rest, startBlockIndex: 2 })
      const group = groupOf(mounted)
      assert.equal(group?.id, "toolGroup:tool:second")
      mounted.publish({ blocks: whole, startBlockIndex: 0 })
      mounted.frame()
      assert.equal(groupOf(mounted)?.node, group?.node, "the prepend keeps the stretch's row")
      assert.equal(mounted.foldOpen(), true, "the turn the reader was inside arrives open")
      mounted.publish({ windowGeneration: 1 })
      assert.equal(groupOf(mounted)?.node, group?.node, "an overlapping recovery keeps the stretch's row")
      assert.equal(groupOf(mounted)?.id, group?.id)
      assert.equal(mounted.foldOpen(), true)
      mounted.publish({ windowGeneration: 2, blocks: [...whole], startBlockIndex: 100 })
      assert.equal(groupOf(mounted)?.node, group?.node, "disjoint coordinates still name the same stretch")
      assert.equal(mounted.foldOpen(), true)
      mounted.publish({ sessionId: "other", blocks: opened, startBlockIndex: 2 })
      mounted.publish({ blocks: whole, startBlockIndex: 0 })
      mounted.frame()
      assert.equal(mounted.foldOpen(), true, "the other session has its own inherited fold")
      mounted.toggleFold()
      assert.equal(mounted.foldOpen(), false)
      mounted.publish({ sessionId: "render-ownership", blocks: whole, startBlockIndex: 0 })
      assert.equal(mounted.foldOpen(), true, "a session return keeps its inherited openness, not the other session's close")
      assert.equal(groupOf(mounted)?.id, group?.id, "the resident session keeps its group key")
      mounted.toggleFold()
      assert.equal(mounted.foldOpen(), false)
      mounted.publish({ windowGeneration: 3, blocks: [...whole] })
      assert.equal(mounted.foldOpen(), false, "the replaced window keeps the close")
      mounted.publish({ windowGeneration: 4, blocks: opened, startBlockIndex: 2 })
      mounted.publish({ blocks: whole, startBlockIndex: 0 })
      mounted.frame()
      assert.equal(mounted.foldOpen(), false, "a window that opens inside the turn again keeps the close")
      reading = mounted.reading()
      assert.deepEqual(reading?.closed, ["turnFold:text:answer"])
    } finally { mounted.dispose() }
    const reloaded = mountToolGroup(opened, reading)
    try {
      reloaded.publish({ ...rest, startBlockIndex: 2 })
      reloaded.publish({ blocks: whole, startBlockIndex: 0 })
      reloaded.frame()
      assert.equal(reloaded.foldOpen(), false, "a reload restores the close")
    } finally { reloaded.dispose() }
  })

  test("a reload keeps the open turn heading at the top of the viewport", async () => {
    const blocks = [person, tool("work"), answer]
    const mounted = mountToolGroup(blocks)
    let reading
    try {
      mounted.readAhead(true)
      mounted.publish({ ...rest, startBlockIndex: 0 })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      viewport.clientHeight = 600
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      viewport.scrollTop = 4400
      scroll()
      viewport.scrollTop = 500
      const fold = mounted.rows().find(row => row.id === "turnFold:text:answer")
      const work = groupOf(mounted)
      assert.ok(fold && work)
      fold.node.properties.rectHeight = 40
      work.node.properties.rectTop = 40
      work.node.properties.rectHeight = 50
      scroll()
      // The browser can drop its touch layout while unloading the page.
      // Keep the offset that the reader saw before that change.
      mounted.readAhead(false)
      mounted.setPaneInert(true)
      work.node.properties.rectTop = 85
      reading = mounted.reading()
      assert.equal(reading?.following, false)
      assert.deepEqual(reading?.top, { index: 1, offset: 40 })
    } finally { mounted.dispose() }
    const reloaded = mountToolGroup(blocks, reading)
    try {
      reloaded.publish({ ...rest, startBlockIndex: 0 })
      const viewport = reloaded.viewport()
      const work = groupOf(reloaded)
      assert.ok(viewport && work)
      viewport.scrollHeight = 5000
      work.node.properties.rectTop = 540
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      assert.equal(viewport.scrollTop, 500)
    } finally { reloaded.dispose() }
  })

  test("a saved row inside folded history waits for enough rows below it before landing", async () => {
    const mounted = mountToolGroup(whole, { sessionId: "render-ownership", following: false, top: { index: 40, offset: -15 }, open: [] })
    try {
      mounted.readAhead(false)
      mounted.setPaneInert(true)
      mounted.publish({ ...rest, startBlockIndex: 40, atTail: false, hasNewer: true })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.clientHeight = 600
      viewport.scrollHeight = 600
      const target = mounted.rows()[0]!.node
      target.properties.rectHeight = 40
      target.properties.rectTop = 30
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      assert.equal(viewport.scrollTop, 0, "the hidden chat cannot settle for a clamped position")
      assert.equal(mounted.newerRequests(), 0)
      mounted.readAhead(true)
      mounted.setPaneInert(false)
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      mounted.mutate()
      assert.equal(mounted.newerRequests(), 1)
      mounted.readAhead(false)
      mounted.settleNewer(false)
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      assert.equal(viewport.scrollTop, 0, "hiding the page cancels the request, not the restore")
      mounted.readAhead(true)
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      assert.equal(mounted.newerRequests(), 2)
      mounted.settleNewer(true)
      viewport.scrollHeight = 1200
      mounted.publish({ blocks: [...whole, { ...answer, id: "next" }] })
      mounted.mutate()
      for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      assert.equal(viewport.scrollTop, 45)
      assert.equal(mounted.rows()[0]!.node, target)
    } finally { mounted.dispose() }
  })

})

describe("an opened tool stretch", () => {
  const thought: FrontendOutputBlock = { kind: "thinking", id: "thought", content: "Keep this thought", status: "completed", timestamp: 3500 }
  const stretch = [tool("first"), tool("second"), tool("third"), thought, tool("fourth"), { kind: "text", id: "after", content: "After", timestamp: 9000 } satisfies FrontendOutputBlock]
  const groupOf = (mounted: ReturnType<typeof mountToolGroup>) => mounted.rows().find(row => row.id.startsWith("toolGroup:"))

  test("keeps its group and separate Thought through anchored recovery, and restores its choice on reload", () => {
    const mounted = mountToolGroup(stretch.slice(1), undefined, true)
    let reading
    try {
      mounted.publish({ startBlockIndex: 1, hasBefore: true })
      assert.equal(groupOf(mounted)?.id, "toolGroup:tool:second")
      assert.ok(mounted.rows().some(row => row.id === "thinking:thought"))
      mounted.toggle()
      assert.equal(mounted.groupOpen(), true)
      const group = groupOf(mounted)
      const thinking = mounted.elements().find(node => node.properties.class === "block thinking")
      assert.ok(thinking)
      const thoughtControl = thinking.children.find(node => node.tag === "button")
      assert.ok(thoughtControl)
      const toggleThought = thoughtControl.properties.onClick
      assert.equal(typeof toggleThought, "function")
      if (typeof toggleThought !== "function") throw new TypeError("Missing Thought control")
      toggleThought()
      assert.equal(thoughtControl.properties["aria-expanded"], true)
      mounted.publish({ blocks: stretch, startBlockIndex: 0, hasBefore: false })
      mounted.frame()
      assert.equal(groupOf(mounted)?.id, "toolGroup:tool:second", "the prepend keeps the stretch's key")
      assert.equal(mounted.groupOpen(), true)
      reading = mounted.reading()
      mounted.publish({ windowGeneration: 1, blocks: [...stretch] })
      assert.equal(groupOf(mounted)?.id, group?.id, "overlapping recovery keeps the key")
      assert.equal(groupOf(mounted)?.node, group?.node)
      assert.ok(mounted.elements().includes(thinking), "the Thought stays mounted")
      assert.equal(thoughtControl.properties["aria-expanded"], true)
      mounted.publish({ windowGeneration: 2, blocks: [...stretch], startBlockIndex: 100 })
      assert.equal(groupOf(mounted)?.node, group?.node, "disjoint coordinates keep the group node")
      assert.ok(mounted.elements().includes(thinking), "disjoint coordinates keep the Thought")
      assert.equal(thoughtControl.properties["aria-expanded"], true)
      assert.equal(mounted.groupOpen(), true)
    } finally { mounted.dispose() }
    const reloaded = mountToolGroup(stretch, reading)
    try {
      assert.equal(groupOf(reloaded)?.id, "toolGroup:tool:first")
      assert.equal(reloaded.groupOpen(), true, "a reload keeps the person's open")
    } finally { reloaded.dispose() }
  })
})

describe("an older page that lands while the transcript scrolls", () => {
  const text = (id: string, content = id): FrontendOutputBlock => ({ kind: "text", id, content, timestamp: 1000 })
  const tail = [text("c"), text("d")]

  test("holds its rows for a still animation frame past the bounce, a finger, and scrolling, while the rows on screen stay live", () => {
    const mounted = mountToolGroup(tail)
    try {
      mounted.publish({ startBlockIndex: 2 })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      const ids = () => mounted.rows().map(row => row.id)
      mounted.frame()
      viewport.scrollTop = -14
      const page = [text("a"), text("b"), ...tail]
      mounted.publish({ blocks: page, startBlockIndex: 1000, windowGeneration: 1 })
      mounted.publish({ blocks: [...page, text("e")], startBlockIndex: 1000 })
      assert.deepEqual(ids(), ["text:c", "text:d", "text:e"], "the tail output shows while the older rows wait")
      mounted.frame()
      assert.deepEqual(ids(), ["text:c", "text:d", "text:e"], "the bounce is not over")
      viewport.scrollTop = 0
      viewport.dispatch("touchstart", { touches: [{}] })
      for (let step = 1; step <= 600; step += 1) {
        viewport.scrollTop = step
        scroll()
        mounted.publish({ blocks: [...page, text("e", `streamed ${step}`)], startBlockIndex: 1000 })
        mounted.frame()
      }
      assert.deepEqual(ids(), ["text:c", "text:d", "text:e"], "a finger and continuous scrolling keep the older rows waiting")
      assert.match(mounted.text(), /streamed 600/, "the streaming row stays live through the scrolling")
      mounted.frame()
      assert.deepEqual(ids(), ["text:c", "text:d", "text:e"], "a resting finger keeps the older rows waiting")
      viewport.dispatch("touchend", { touches: [] })
      mounted.frame()
      assert.deepEqual(ids(), ["text:a", "text:b", "text:c", "text:d", "text:e"])
    } finally { mounted.dispose() }
  })

  test("a restore reads the rows on screen, not a page that waits for a still frame", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const mounted = mountToolGroup(tail, { sessionId: "render-ownership", following: false, top: { index: 0, offset: 0 }, open: [] })
    try {
      mounted.publish({ startBlockIndex: 2, hasBefore: true })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      await settle()
      assert.equal(mounted.pageRequests(), 1, "the saved place lies before the window")
      viewport.dispatch("touchstart", { touches: [{}] })
      mounted.publish({ blocks: [text("a"), text("b"), ...tail], startBlockIndex: 0, hasBefore: false })
      mounted.settlePage(true)
      await settle()
      mounted.mutate()
      await settle()
      assert.equal(mounted.awayFromTail(), true, "the waiting page does not send the reader to the tail")
      assert.equal(mounted.pageRequests(), 1, "the waiting page is not read again")
      viewport.dispatch("touchend", { touches: [] })
      mounted.frame()
      mounted.mutate()
      await settle()
      assert.equal(mounted.rows()[0]?.id, "text:a")
      assert.equal(mounted.awayFromTail(), true, "the reader lands on the saved row")
      assert.notEqual(viewport.scrollTop, 5000)
    } finally { mounted.dispose() }
  })
})

describe("a restored reading place", () => {
  const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 1000 })

  test("holds the reader's row through a layout change that lands before the first scroll", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const mounted = mountToolGroup([text("a"), text("b"), text("c")], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: [] })
    try {
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      viewport.scrollTop = 500
      const row = (id: string) => {
        const found = mounted.rows().find(entry => entry.id === id)?.node
        assert.ok(found)
        return found
      }
      row("text:a").properties.rectTop = -500
      row("text:a").properties.rectHeight = 500
      row("text:b").properties.rectHeight = 1000
      await settle()
      assert.equal(viewport.scrollTop, 500, "the saved row lands at its saved offset")
      // Content above the reader changes size, as a turn folding at rest does,
      // before the reader has scrolled at all.
      row("text:a").properties.rectHeight = 800
      row("text:b").properties.rectTop = 300
      mounted.mutate()
      assert.equal(viewport.scrollTop, 800, "the reader's row keeps its place on screen")
    } finally { mounted.dispose() }
  })

  test("keeps the reader's rows mounted and in place while a background script writes rows before and inside the window", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const mounted = mountToolGroup([text("a"), text("b"), text("c")], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: [] })
    try {
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      viewport.scrollTop = 500
      const row = (id: string) => {
        const found = mounted.rows().find(entry => entry.id === id)?.node
        assert.ok(found)
        return found
      }
      const nodes = ["text:a", "text:b", "text:c"].map(row)
      row("text:a").properties.rectTop = -500
      row("text:a").properties.rectHeight = 500
      row("text:b").properties.rectHeight = 1000
      await settle()
      assert.equal(viewport.scrollTop, 500)
      // Rows before the window move only its start.
      for (let start = 1; start <= 5; start += 1) mounted.publish({ startBlockIndex: start, hasBefore: true })
      mounted.mutate()
      assert.equal(viewport.scrollTop, 500)
      // A row above the reader pushes the reader's row down by its height.
      mounted.publish({ blocks: [text("a"), text("call"), text("b"), text("c")] })
      row("text:b").properties.rectTop = 120
      mounted.mutate()
      assert.equal(viewport.scrollTop, 620, "the reader's row keeps its place on screen")
      assert.match(mounted.text(), /call/)
      assert.deepEqual(["text:a", "text:b", "text:c"].map(row), nodes)
    } finally { mounted.dispose() }
  })

  // PI-INTERACTION-149, PI-INTERACTION-098
  test("keeps the call that the reader looks at in place when a failed script's row joins the open group above it", async () => {
    const script = { ...tool("script"), name: "code", presentation: { name: "Code", detail: "const a = 1" }, showsCalls: true as const }
    const calls = ["first", "second", "third"].map(tool)
    const mounted = mountToolGroup([{ ...script, status: "pending" }, ...calls], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: ["toolGroup:tool:script"] })
    try {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      const viewport = mounted.viewport()
      const group = mounted.rows()[0]?.node
      assert.ok(viewport && group)
      viewport.scrollHeight = 5000
      viewport.clientHeight = 400
      const partOf = (id: string) => {
        const part = mounted.elements().find(node => node.properties["data-find-block"] === `tool:${id}`)
        assert.ok(part)
        return part
      }
      const place = (tops: { readonly [id: string]: number }, rise = 0) => {
        for (const [id, top] of Object.entries(tops)) Object.assign(partOf(id).properties, { offsetTop: top + 500, rectTop: top + rise, rectHeight: 30 })
      }
      const head = mounted.elements().find(node => String(node.properties.class).includes("tool-head"))
      assert.ok(head)
      Object.assign(group.properties, { rectTop: -500, rectHeight: 1000 })
      Object.assign(head.properties, { rectTop: -500, rectHeight: 30 })
      place({ first: -40, second: -10, third: 20 })
      viewport.scrollTop = 500
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      viewport.scrollTop = 480
      scroll()
      assert.deepEqual(mounted.reading()?.top, { index: 1, offset: -500 }, "a saved place names the group by its own position")
      const second = partOf("second")
      assert.equal(mounted.elements().some(node => node.properties["data-find-block"] === "tool:script"), false)

      mounted.publish({ blocks: [{ ...script, status: "error", errorMessage: "Boom" }, ...calls] })
      assert.ok(partOf("script"))
      assert.equal(partOf("second"), second, "the calls stay mounted")
      place({ script: -470, first: 10, second: 40, third: 70 }, 4)
      mounted.mutate()
      assert.equal(viewport.scrollTop, 530, "the call that the reader looks at keeps its place on screen")
    } finally { mounted.dispose() }
  })

  test("keeps the restored row when a scroll near the tail arrives before the older page lands", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const tail = [text("c"), text("d")]
    const mounted = mountToolGroup(tail, { sessionId: "render-ownership", following: false, top: { index: 0, offset: 0 }, open: [] })
    try {
      mounted.publish({ startBlockIndex: 2, hasBefore: true })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      await settle()
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      // A clamp or a stray scroll near the tail while the older page is on its way.
      viewport.scrollTop = 4990
      scroll()
      mounted.publish({ blocks: [text("a"), text("b"), ...tail], startBlockIndex: 0, hasBefore: false })
      mounted.settlePage(true)
      await settle()
      mounted.frame()
      mounted.frame()
      const rowA = mounted.rows().find(row => row.id === "text:a")?.node
      assert.ok(rowA)
      rowA.properties.rectTop = -viewport.scrollTop
      mounted.mutate()
      await settle()
      mounted.publish({ blocks: [text("a"), text("b"), ...tail, text("e")], startBlockIndex: 0, hasBefore: false })
      mounted.mutate()
      await settle()
      assert.equal(mounted.awayFromTail(), true, "the restored reader is not following the tail")
      assert.equal(viewport.scrollTop, 0, "live output leaves the reader on the restored row")
    } finally { mounted.dispose() }
  })
})
