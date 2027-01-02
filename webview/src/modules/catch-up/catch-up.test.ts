import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"

import type { CatchUpContent, CatchUpView } from "../../../../src/protocol/modules/catch-up/index.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { loadTranscriptFixture } from "../../app/transcript/transcript-fixture-build.js"

const { mountCatchUp }: typeof import("./catch-up-fixture.js") = await loadTranscriptFixture(fileURLToPath(new URL("catch-up-fixture.ts", import.meta.url)))

const text = (id: string, timestamp: number): FrontendOutputBlock => ({ kind: "text", id, content: `Words of ${id}`, timestamp })
const bash = (id: string, timestamp: number): FrontendOutputBlock => ({
  kind: "tool", id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: id }, timestamp, status: "completed", content: "", filetype: "ts",
})
const content: CatchUpContent = {
  headline: "Two of three changes are live.",
  needsYou: [{ text: "Choose the color.", source: { kind: "message", entryId: "entry-1" } }],
  done: [{ text: "The list is live.", source: { kind: "session", sessionId: "child" } }],
  open: [{ text: "The release waits.", source: { kind: "workflow", workflowId: "flow" } }],
}
const writing: CatchUpView = { id: "one", since: 0, anchor: { entryId: "b", at: 200 } }
const ready: CatchUpView = { ...writing, content }
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }
const conversation = [text("a", 100), text("b", 200), text("c", 300)]

describe("the catch-up in the conversation", () => {
  test("stands below its anchor, and newer output stands below it", () => {
    const mounted = mountCatchUp(conversation.slice(0, 2), ready)
    try {
      assert.deepEqual(mounted.order(), ["text:a", "text:b", "catch-up"])
      const box = mounted.box()
      mounted.publish({ blocks: conversation })
      assert.deepEqual(mounted.order(), ["text:a", "text:b", "catch-up", "text:c"])
      assert.equal(mounted.box(), box, "new output keeps the box's node")
      mounted.publishView({ ...ready, id: "two", anchor: { entryId: "older", at: 50 } })
      assert.deepEqual(mounted.order(), ["catch-up", "text:a", "text:b", "text:c"], "an anchor before the window puts it above the first row")
      mounted.publishView({ ...ready, id: "three", anchor: { entryId: "newer", at: 900 } })
      assert.equal(mounted.order().at(-1), "catch-up")
      mounted.publish({ atTail: false })
      assert.equal(mounted.box(), undefined, "an anchor after the window has no place in it")
    } finally { mounted.dispose() }
  })

  test("splits a tool group at its anchor, and the group is one again once it goes", () => {
    const mounted = mountCatchUp([bash("first", 100), bash("second", 200)], { ...ready, anchor: { entryId: "second", at: 200 } })
    try {
      assert.deepEqual(mounted.order(), ["toolGroup:tool:first", "catch-up"])
      const group = mounted.rows()[0]?.node
      mounted.publish({ blocks: [bash("first", 100), bash("second", 200), bash("third", 300)] })
      assert.deepEqual(mounted.order(), ["toolGroup:tool:first", "catch-up", "toolGroup:tool:third"])
      assert.equal(mounted.rows()[0]?.node, group, "the group above keeps its node")
      mounted.publishView(null)
      assert.deepEqual(mounted.order(), ["toolGroup:tool:first"])
      assert.equal(mounted.rows()[0]?.node, group)
    } finally { mounted.dispose() }
  })

  test("stands below the folded turn that holds its anchor", () => {
    const person: FrontendOutputBlock = { kind: "userMessage", id: "person", content: "Do it", timestamp: 50, pending: false, injected: false }
    const mounted = mountCatchUp([person, bash("work", 100), text("answer", 200)], { ...ready, anchor: { entryId: "work", at: 100 } })
    try {
      mounted.publish({ activity: "idle", interruptible: false })
      assert.deepEqual(mounted.order(), ["userMessage:person", "turnFold:text:answer", "toolGroup:tool:work", "catch-up", "text:answer"])
      mounted.toggleFold()
      assert.deepEqual(mounted.order(), ["userMessage:person", "turnFold:text:answer", "catch-up", "text:answer"])
    } finally { mounted.dispose() }
  })

  test("late text fills the held box with its first sentence, and the control shows the rest", () => {
    const mounted = mountCatchUp(conversation, writing)
    try {
      const box = mounted.box()
      assert.equal(mounted.stage(), "writing")
      assert.match(mounted.boxText() ?? "", /^Since .* · Writing a summary…$/)
      const rows = mounted.rows().map(({ node }) => node)
      mounted.publishView(ready)
      assert.equal(mounted.box(), box)
      assert.equal(mounted.stage(), "headline")
      assert.match(mounted.boxText() ?? "", /Two of three changes are live\.Show 3 details$/)
      assert.deepEqual(mounted.rows().map(({ node }) => node), rows, "no row is drawn again")
      mounted.remount()
      assert.equal(mounted.stage(), "headline", "the transcript that mounts again knows that the text came late")
      mounted.more()?.click()
      assert.equal(mounted.stage(), "whole")
      assert.match(mounted.boxText() ?? "", /Needs youChoose the color\.DoneThe list is live\.Still openThe release waits\.$/)
      assert.equal(mounted.more(), undefined)
      const line = mounted.lines()[0]
      mounted.publishView(structuredClone(ready))
      assert.ok(line !== undefined && mounted.lines()[0] === line, "a repeated publication keeps the lines")
      mounted.remount()
      assert.equal(mounted.stage(), "whole")
    } finally { mounted.dispose() }
  })

  test("text that was ready on first sight shows whole, without the empty groups", () => {
    const mounted = mountCatchUp(conversation, { ...ready, content: { ...content, needsYou: [], open: [] } })
    try {
      assert.equal(mounted.stage(), "whole")
      assert.match(mounted.boxText() ?? "", /live\.DoneThe list is live\.$/)
    } finally { mounted.dispose() }
  })

  test("the x removes it at once and for good, and a refusal brings it back", async () => {
    const mounted = mountCatchUp(conversation, ready)
    try {
      mounted.close()?.click()
      assert.equal(mounted.box(), undefined)
      assert.deepEqual(mounted.mutations, [{ type: "catch-up.dismiss", sessionId: "render-ownership", id: "one" }])
      await settle()
      mounted.publishView(structuredClone(ready))
      assert.equal(mounted.box(), undefined, "a publication from before the dismissal brings nothing back")
      mounted.publishView({ ...ready, id: "two" })
      assert.ok(mounted.box(), "the next catch-up shows")
      mounted.answerWith({ ok: false, error: "The store is busy" })
      mounted.close()?.click()
      assert.equal(mounted.box(), undefined)
      await settle()
      assert.ok(mounted.box())
    } finally { mounted.dispose() }
  })

  test("a line opens the message, the agent or the workflow it came from", async () => {
    const mounted = mountCatchUp(conversation, ready)
    try {
      const [message, session, workflow] = mounted.lines()
      assert.ok(message && session && workflow)
      message.click()
      await settle()
      assert.deepEqual(mounted.watchRequests(), ["entry-1"])
      assert.deepEqual(mounted.marked, ["tool:entry-1"])
      session.click()
      assert.deepEqual(mounted.linked, [{ sessionId: "child", link: { label: undefined, parentSessionId: "render-ownership" } }])
      workflow.click()
      assert.deepEqual(mounted.targets, [{ kind: "workflow", workflowId: "flow" }])
    } finally { mounted.dispose() }
  })

  test("only a session of the person shows it, and only while the module is on", () => {
    const child = mountCatchUp(conversation, ready, "subagent")
    try { assert.equal(child.box(), undefined) } finally { child.dispose() }
    const mounted = mountCatchUp(conversation, ready)
    try {
      mounted.setModules([])
      assert.equal(mounted.box(), undefined)
      mounted.setModules(["catch-up"])
      assert.ok(mounted.box())
    } finally { mounted.dispose() }
  })
})
