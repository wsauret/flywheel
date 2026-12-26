import assert from "node:assert/strict"
import { test } from "node:test"

import type { ContextRequest, ContextText, ContextView } from "../../../../src/protocol/modules/context-view.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const { mountContext }: typeof import("./sheet-fixture.js") = await buildMemoryHostFixture(new URL("sheet-fixture.tsx", import.meta.url))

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
    assert.doesNotMatch(ui.text(), /text of r1/, "the text of one request never stands under the heading of another")
    assert.match(ui.text(), /Reading…/)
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
    assert.match(ui.text(), /first second .*Could not read the text: The read took too long\./)
    fails = false
    ui.click("Try again")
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
    assert.equal(ui.status(), "Could not read the request: The read took too long.")
    assert.deepEqual(ui.rows(), rows)
  } finally { ui.dispose() }
})