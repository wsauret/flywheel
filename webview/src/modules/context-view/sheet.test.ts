import assert from "node:assert/strict"
import { test } from "node:test"

import type { ContextRequest, ContextText, ContextView } from "../../../../src/protocol/modules/context-view.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const { lostRead, mountContext }: typeof import("./sheet-fixture.js") = await buildMemoryHostFixture(new URL("sheet-fixture.tsx", import.meta.url))

const request = (fields: Partial<ContextRequest> = {}): ContextRequest => ({
  requestId: "r1", model: "a-model", sentAt: 0, total: 10_000, exact: true,
  groups: [
    { id: "system", parts: [
      { id: "section:publishing", name: "Commit and push", tokens: 600, section: { switch: "publishing" } },
      { id: "section:identity", name: "Identity", tokens: 400, section: { because: "Every agent needs it." } },
    ] },
    { id: "tools", parts: [{ id: "tool:read", name: "read", tokens: 2_000 }] },
    { id: "added", parts: [{ id: "engine:0", name: "Engine text", tokens: null, missing: { extent: "all", reason: "The record holds the name only." } }] },
    { id: "conversation", parts: [{ id: "message:0", name: "You", tokens: 7_000 }] },
  ],
  ...fields,
})
const view = (fields: Partial<ContextView> = {}): ContextView => ({ reading: 10_000, resetSince: false, request: request(), own: [], ...fields })
const whole = ({ part }: { readonly part: string }) => ({ text: `text of ${part}`, next: null })

test("the first read brings closed groups with sizes, and a text comes only when its row opens", async () => {
  const ui = mountContext({ request: () => view(), text: whole })
  try {
    ui.setReading(10_000)
    await ui.settle()
    assert.deepEqual(ui.rows(), ["System prompt | 1,000 · 10%", "Tools | 2,000 · 20%", "Added by Flywheel | size not recorded", "Conversation | 7,000 · 70%"])
    assert.match(ui.text(), /a-model.* · 10,000 tokensSizes are estimates that add up to the total\./)
    ui.toggle("System prompt")
    ui.toggle("Added by Flywheel")
    ui.toggle("Engine text")
    await ui.settle()
    assert.deepEqual(ui.rows().slice(1, 3), ["Commit and push | 600 · 6%", "Identity | 400 · 4%"])
    assert.match(ui.text(), /The record holds the name only\./)
    assert.deepEqual(ui.reads(), ["latest"], "names, sizes, and a part without a text read nothing")
    ui.toggle("Identity")
    await ui.settle()
    assert.equal(ui.passage(), "text of section:identity")
    assert.match(ui.text(), /No switch\. Every agent needs it\./)
    assert.deepEqual(ui.reads(), ["latest", "r1/section:identity@0"])
  } finally { ui.dispose() }
})

test("a section opens its switch over the view, and the way back finds the view as it was", async () => {
  const ui = mountContext({ request: () => view(), text: whole })
  try {
    await ui.settle()
    ui.toggle("System prompt")
    ui.toggle("Commit and push")
    await ui.settle()
    assert.match(ui.text(), /Turned off by the switch Commit and push\./)
    const box = ui.box()
    ui.click("Open the switch")
    await ui.settle()
    assert.deepEqual(ui.titles(), ["Context", "Built-in instructions"])
    ui.click("Back to Context")
    assert.deepEqual(ui.titles(), ["Context"])
    assert.ok(box)
    assert.equal(ui.box(), box)
  } finally { ui.dispose() }
})

test("a newer request changes nothing but one line, and shows only when the person asks, with the open rows still open", async () => {
  let latest = view()
  const newer = Promise.withResolvers<ContextText>()
  const ui = mountContext({ request: () => latest, text: ({ requestId }) => requestId === "r1" ? { text: "text of r1", next: null } : newer.promise })
  try {
    ui.setReading(10_000)
    await ui.settle()
    ui.toggle("Conversation")
    ui.toggle("You")
    await ui.settle()
    assert.equal(ui.status(), "")
    const shown = ui.elements()
    const [group, part] = [ui.row("Conversation"), ui.row("You")]
    const reads = ui.reads().length
    latest = view({ reading: 20_000, request: request({ requestId: "r2", total: 20_000, groups: [{ id: "conversation", parts: [{ id: "message:0", name: "You", tokens: 12_000 }, { id: "message:1", name: "Agent", tokens: 8_000 }] }] }) })
    ui.setReading(20_000)
    await ui.settle()
    assert.equal(ui.status(), "The context changed after this reading.")
    assert.deepEqual(ui.elements().filter((node) => node.tag !== undefined), shown.filter((node) => node.tag !== undefined), "no row comes, goes, or remounts")
    assert.equal(ui.passage(), "text of r1")
    assert.equal(ui.reads().length, reads, "the header's reading reads nothing")
    ui.click("Show the latest request")
    await ui.settle()
    assert.deepEqual(ui.rows(), ["Conversation | 20,000 · 100%", "You | 12,000 · 60%", "Agent | 8,000 · 40%"])
    assert.deepEqual([ui.row("Conversation"), ui.row("You")], [group, part])
    assert.equal(ui.passage(), "text of r1", "the text stays until the new one is here")
    assert.equal(ui.updating(), "Updating…")
    newer.resolve({ text: "text of r2", next: null })
    await ui.settle()
    assert.equal(ui.passage(), "text of r2")
    assert.equal(ui.status(), "")
  } finally { ui.dispose() }
})

test("a long text comes in pages, and a page that failed can be read again", async () => {
  let fails = false
  const ui = mountContext({ request: () => view(), text: ({ offset }) => {
    if (fails) throw new Error("The read took too long.")
    return offset === 0 ? { text: "first ", next: 6 } : offset === 6 ? { text: "second ", next: 13 } : { text: "third", next: null }
  } })
  try {
    await ui.settle()
    ui.toggle("Tools")
    ui.toggle("read")
    await ui.settle()
    assert.equal(ui.passage(), "first ")
    ui.click("Show more")
    await ui.settle()
    assert.equal(ui.passage(), "first second ")
    fails = true
    ui.button("Show more")?.focus()
    ui.click("Show more")
    await ui.settle()
    assert.match(ui.text(), /first second .*Not updated: The read took too long\./)
    fails = false
    ui.click("Retry")
    await ui.settle()
    assert.equal(ui.passage(), "first second third")
    assert.deepEqual(ui.reads().slice(1), ["r1/tool:read@0", "r1/tool:read@6", "r1/tool:read@13", "r1/tool:read@13"])
    assert.equal(ui.button("Show more"), undefined)
    assert.equal(ui.box()?.ownerDocument.activeElement, ui.box(), "the focus of the button that went stays with the text")
  } finally { ui.dispose() }
})

test("the requests that Flywheel sent by itself stand under their own heading, and one is read when it opens", async () => {
  const own = { requestId: "title", purpose: "session-title", model: "small-model", sentAt: 0, tokens: 900 } as const
  const title = request({ requestId: "title", purpose: "session-title", total: 900, exact: false, groups: [{ id: "conversation", parts: [{ id: "message:0", name: "Message", tokens: 900 }] }] })
  const ui = mountContext({ request: ({ requestId }) => requestId === "title" ? view({ request: title }) : view({ resetSince: true, own: [own] }), text: whole })
  try {
    await ui.settle()
    assert.match(ui.text(), /The context was reset after this request\./)
    assert.match(ui.text(), /Conversation7,000 · 70%Sent by Flywheel▸Titlesmall-model · .*900/)
    assert.deepEqual(ui.reads(), ["latest"])
    ui.toggle("Title")
    await ui.settle()
    assert.deepEqual(ui.reads(), ["latest", "title"])
    assert.match(ui.text(), /does not match the record of the request exactly\.▸Conversation900 · 100%/)
  } finally { ui.dispose() }
})

test("a chat that sent nothing says so, and offers its first request", async () => {
  let latest = view({ reading: 0, request: null })
  const ui = mountContext({ request: () => latest, text: whole })
  try {
    await ui.settle()
    assert.match(ui.text(), /This session has not sent a request yet\./)
    latest = view()
    ui.setReading(10_000)
    assert.equal(ui.status(), "The context changed after this reading.")
    ui.click("Show the latest request")
    await ui.settle()
    assert.equal(ui.rows().length, 4)
    ui.noChat()
    assert.match(ui.text(), /This session has not sent a request yet\./)
    assert.equal(ui.reads().length, 2)
  } finally { ui.dispose() }
})

test("a failed read says why, keeps what it showed, and can run again", async () => {
  let fails = true
  const ui = mountContext({ request: () => { if (fails) throw new Error("The read took too long."); return view() }, text: whole })
  try {
    await ui.settle()
    assert.match(ui.text(), /Could not read the request: The read took too long\./)
    fails = false
    ui.click("Show the latest request")
    await ui.settle()
    const rows = ui.rows()
    assert.equal(rows.length, 4)
    fails = true
    ui.click("Show the latest request")
    await ui.settle()
    assert.match(ui.text(), /Not updated: The read took too long\./)
    assert.deepEqual(ui.rows(), rows)
  } finally { ui.dispose() }
})

test("a part, its group and an own request show what was read when they open again", async () => {
  const own = { requestId: "title", purpose: "session-title", model: "small-model", sentAt: 0, tokens: 900 } as const
  const title = request({ requestId: "title", purpose: "session-title", total: 900, groups: [{ id: "conversation", parts: [{ id: "message:9", name: "Message", tokens: 900 }] }] })
  const ui = mountContext({
    request: ({ requestId }) => requestId === "title" ? view({ request: title }) : view({ own: [own], request: request({ groups: [{ id: "tools", parts: [{ id: "tool:read", name: "read", tokens: 2_000 }] }] }) }),
    text: ({ part, offset }) => part === "tool:read" ? offset === 0 ? { text: "first ", next: 6 } : { text: "second", next: null } : { text: "title text", next: null },
  })
  try {
    await ui.settle()
    ui.toggle("Tools"); ui.toggle("read")
    await ui.settle()
    ui.click("Show more")
    await ui.settle()
    const box = ui.box()
    assert.equal(ui.passage(), "first second")
    const reads = ui.reads().length
    for (const label of ["read", "Tools"]) {
      ui.toggle(label)
      assert.ok(!ui.shown(box), `${label} closes`)
      ui.toggle(label)
      assert.equal(ui.box(), box)
      assert.ok(ui.shown(box))
      assert.equal(ui.passage(), "first second")
    }
    assert.equal(ui.reads().length, reads)
    ui.toggle("Tools"); ui.toggle("Title")
    await ui.settle()
    ui.toggle("Conversation"); ui.toggle("Message")
    await ui.settle()
    const message = ui.row("Message")
    ui.toggle("Title"); ui.toggle("Title")
    assert.equal(ui.row("Message"), message)
    assert.match(ui.text(), /title text/)
    assert.equal(ui.reads().length, reads + 2)
  } finally { ui.dispose() }
})

test("the text of an open part stays through a newer request, with as many pages, and a closed one waits", async () => {
  let latest = view()
  const pages = [Promise.withResolvers<ContextText>(), Promise.withResolvers<ContextText>()]
  const ui = mountContext({ request: () => latest, text: ({ requestId, part, offset }) => {
    if (part !== "tool:read") return { text: `${requestId} ${part}`, next: null }
    if (requestId === "r1") return offset === 0 ? { text: "first ", next: 6 } : { text: "second ", next: 13 }
    return pages[offset === 0 ? 0 : 1]!.promise
  } })
  try {
    await ui.settle()
    ui.toggle("Tools"); ui.toggle("read"); ui.toggle("Conversation"); ui.toggle("You")
    await ui.settle()
    ui.toggle("You")
    ui.click("Show more")
    await ui.settle()
    const box = ui.box()
    box?.focus()
    latest = view({ request: request({ requestId: "r2" }) })
    ui.click("Show the latest request")
    await ui.settle()
    assert.equal(ui.box(), box)
    assert.equal(ui.passage(), "first second ")
    assert.equal(box?.ownerDocument.activeElement, box)
    assert.equal(ui.updating(), "Updating…")
    const asked = ui.reads()
    assert.ok(!asked.includes("r2/message:0@0"), "a closed part reads when it opens")
    ui.click("Show more")
    await ui.settle()
    assert.deepEqual(ui.reads(), asked, "a page of the earlier request is not read for the new one")
    pages[0]!.resolve({ text: "newer ", next: 6 })
    await ui.settle()
    assert.equal(ui.passage(), "first second ", "the pages come together")
    pages[1]!.resolve({ text: "text", next: null })
    await ui.settle()
    assert.equal(ui.passage(), "newer text")
    assert.equal(ui.box(), box)
    assert.equal(ui.updating(), "")
    ui.toggle("You")
    await ui.settle()
    assert.match(ui.text(), /r2 message:0/)
  } finally { ui.dispose() }
})

test("another session's request takes the place of the last one in the same sheet, and its texts are its own", async () => {
  const late = new Map<string, PromiseWithResolvers<ContextView>>()
  const sessions: string[] = []
  const ui = mountContext({
    request: ({ sessionId }) => {
      if (sessionId === "chat") return view()
      const read = Promise.withResolvers<ContextView>()
      late.set(sessionId, read)
      return read.promise
    },
    text: ({ sessionId }) => { sessions.push(sessionId); return { text: `text of ${sessionId}`, next: null } },
  })
  try {
    await ui.settle()
    ui.toggle("Tools"); ui.toggle("Conversation"); ui.toggle("You")
    await ui.settle()
    const nodes = [ui.row("Tools"), ui.elements().find((node) => String(node.properties.class).includes("sheet-body"))]
    ui.setReading(0, "b")
    await ui.settle()
    assert.deepEqual([ui.row("Tools"), ui.elements().find((node) => String(node.properties.class).includes("sheet-body"))], nodes)
    assert.equal(ui.passage(), "text of chat")
    assert.equal(ui.updating(), "Updating…")
    // A row of the chat that was left reads that chat, never the new one.
    ui.toggle("read")
    await ui.settle()
    assert.deepEqual(sessions, ["chat", "chat"])
    ui.setReading(0, "c")
    late.get("b")!.resolve(view({ request: request({ model: "b-model" }) }))
    await ui.settle()
    assert.doesNotMatch(ui.text(), /b-model/)
    late.get("c")!.resolve(view({ request: request({ requestId: "c1", model: "c-model" }) }))
    await ui.settle()
    assert.match(ui.text(), /c-model/)
    assert.deepEqual([ui.row("Tools"), ui.elements().find((node) => String(node.properties.class).includes("sheet-body"))], nodes)
    assert.doesNotMatch(ui.text(), /text of chat/, "a part of one session never stands under the heading of another")
    ui.setReading(0, "d")
    late.get("d")!.reject(new Error("The read took too long."))
    await ui.settle()
    assert.equal(ui.rows().length, 0)
    assert.match(ui.text(), /Could not read the request: The read took too long\./)
  } finally { ui.dispose() }
})

test("a new lane leaves the request that is read in place, and reads again only what was lost", async () => {
  let answer = (): ContextView => { throw lostRead() }
  const ui = mountContext({ request: () => answer(), text: ({ requestId }) => ({ text: `text of ${requestId}`, next: null }) })
  try {
    await ui.settle()
    assert.equal(ui.rows().length, 0)
    answer = () => view()
    ui.reconnect()
    await ui.settle()
    assert.equal(ui.rows().length, 4, "a first read that was lost comes with the next lane")
    ui.toggle("Conversation"); ui.toggle("You")
    await ui.settle()
    const [rows, box, reads] = [ui.rows(), ui.box(), ui.reads()]
    answer = () => view({ reading: 20_000, request: request({ requestId: "r2", total: 20_000 }) })
    ui.setReading(20_000)
    ui.reconnect()
    await ui.settle()
    assert.deepEqual(ui.reads(), reads)
    assert.deepEqual(ui.rows(), rows)
    assert.equal(ui.box(), box)
    assert.equal(ui.passage(), "text of r1")
    assert.equal(ui.status(), "The context changed after this reading.")
    const newer = answer
    answer = () => { throw lostRead() }
    ui.click("Show the latest request")
    await ui.settle()
    assert.deepEqual(ui.rows(), rows)
    assert.equal(ui.updating(), "Update delayed")
    answer = newer
    ui.reconnect()
    await ui.settle()
    assert.equal(ui.passage(), "text of r2", "the request that the person asked for comes with the next lane")
    assert.equal(ui.updating(), "")
  } finally { ui.dispose() }
})

test("an own request reads nothing and marks nothing while its row is closed, and is read once", async () => {
  const own = { requestId: "title", purpose: "session-title", model: "small-model", sentAt: 0, tokens: 900 } as const
  let reads: PromiseWithResolvers<ContextView>[] = []
  const ui = mountContext({ request: ({ requestId }) => {
    if (requestId !== "title") return view({ own: [own] })
    const read = Promise.withResolvers<ContextView>()
    reads = [...reads, read]
    return read.promise
  }, text: whole })
  try {
    await ui.settle()
    ui.toggle("Title")
    await ui.settle()
    ui.toggle("Title")
    reads[0]!.reject(lostRead())
    await ui.settle()
    ui.reconnect()
    await ui.settle()
    assert.equal(reads.length, 1, "a closed row does not read on a new lane")
    ui.toggle("Title")
    await ui.settle()
    assert.equal(reads.length, 2, "it reads when it opens")
    reads[1]!.resolve(view({ request: request({ requestId: "title", groups: [{ id: "conversation", parts: [{ id: "message:9", name: "Message", tokens: 900 }] }] }) }))
    await ui.settle()
    ui.toggle("Title")
    ui.reconnect()
    assert.equal(ui.updating(), "")
    await ui.settle()
    ui.toggle("Title")
    ui.reconnect()
    await ui.settle()
    assert.equal(reads.length, 2, "a request that was sent never changes, so its answer stays")
    assert.equal(ui.updating(), "")
    assert.equal(ui.notice(), "")
    assert.ok(ui.rows().some((row) => row.startsWith("Conversation | 900")))
  } finally { ui.dispose() }
})
