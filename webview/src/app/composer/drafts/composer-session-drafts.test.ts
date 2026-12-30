import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"
import { textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { createComposerDrafts } from "./composer-drafts.js"

test("an inactive nonresident draft settles and transfers once through its owner", () => {
  const drafts = createComposerDrafts(new Map(), "child")
  const parent = { text: "parent draft", attachments: [] }
  drafts.move("parent", { text: "sent edits", attachments: [] }, false)
  assert.deepEqual(drafts.settle("child", "sent", parent), parent)
  const result = drafts.finish("child", "parent", parent)
  assert.equal(result.moved, true)
  assert.equal(result.active.text, "parent draft\n\n edits")
  assert.equal(drafts.move("child", result.active, false), undefined)
})

for (const runOutcome of ["failed", "partial"] as const) {
  test(`a ${runOutcome} child keeps its draft for Resume with no question or editable prompt`, () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.publishQuestion(true)
      assert.equal(mounted.question(), true)
      mounted.openSubagent()
      mounted.type("keep for Resume")
      mounted.openStoppedSubagent(runOutcome)
      assert.equal(mounted.question(), false)
      assert.equal(mounted.editable(), false)
      assert.equal(mounted.resumeOffered(), true)
      assert.equal(mounted.text(), "keep for Resume")
      assert.equal(mounted.elements().some(node => textContent(node).includes("finished.")), false)
      // Partial says so, and Resume continues it.
      const notice = mounted.elements().find(node => node.properties.class === "composer-finished-notice")
      assert.equal(notice === undefined ? undefined : textContent(notice), runOutcome === "partial" ? "Partial: this subagent stopped before its work was done. Resume continues it." : undefined)
      mounted.openSubagent()
      assert.equal(mounted.text(), "keep for Resume")
    } finally { mounted.dispose() }
  })
}

test("each session keeps its own unsent words and files, and a session with none opens empty", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("for the chat")
    await mounted.attach("removed.txt")
    await mounted.attach("notes.txt")
    mounted.remove("removed.txt")
    mounted.openChat("other")
    assert.equal(mounted.text(), "")
    assert.equal(mounted.attachmentCount(), 0)
    mounted.type("for the other")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "for the chat")
    assert.equal(mounted.attachmentCount(), 1)
    const saved = mounted.capture()
    assert.equal(saved.active.attachments[0]?.marker, "[File #2 notes.txt]")
    mounted.openChat("other")
    assert.equal(mounted.text(), "for the other")
    assert.equal(mounted.attachmentCount(), 0)
  } finally { mounted.dispose() }
})

test("a child's draft and model survive refresh and a visit to a nested child with no model reading", async () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "session-model", effort: "low" } })
  try {
    assert.equal(mounted.model(), "Model: session-model, low effort")
    mounted.type("parent draft")
    mounted.openSubagent()
    assert.equal(mounted.text(), "")
    assert.equal(mounted.model(), "Model: child-model, medium effort")
    assert.equal(mounted.placeholder(), "Message this subagent")
    const field = mounted.field()
    mounted.type("child draft")
    mounted.appendInput("chat", "returned words")
    for (let pass = 0; pass < 2; pass++) mounted.refresh()
    assert.equal(mounted.field(), field)
    assert.equal(mounted.text(), "child draft")
    mounted.openSubagent("nested")
    assert.equal(mounted.model(), "Model: child-model, medium effort", "the last label stays while the seat is not read")
    assert.equal(mounted.modelButton()?.properties["aria-disabled"], true)
    mounted.type("nested draft")
    mounted.openSubagent()
    assert.equal(mounted.text(), "child draft")
    assert.equal(mounted.model(), "Model: child-model, medium effort")
    mounted.send()
    await mounted.accept()
    assert.equal(mounted.sent.at(-1)?.text, "child draft")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "parent draft\n\nreturned words")
  } finally { mounted.dispose() }
})

test("a finished child's unsent draft goes to the chat that its view was opened over, and a returned message to the chat that owns the child", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publish({ rootSessionId: "chat", chatSessionId: "fork" })
    mounted.openSubagent()
    mounted.type("unsent words")
    mounted.appendInput("chat", "returned words")
    mounted.completeSubagent()
    mounted.openChat("chat")
    assert.equal(mounted.text(), "returned words")
    mounted.openChat("fork")
    assert.equal(mounted.text(), "unsent words")
  } finally { mounted.dispose() }
})

for (const next of [undefined, "review"]) {
  test(`a completed workflow agent's unsent draft goes to the chat that its view was opened over${next ? ", also when the view follows its item to the next agent in the same update" : ""}`, () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.publish({ rootSessionId: "chat", chatSessionId: "fork" })
      mounted.openWorkflow(true)
      mounted.openAgent("json")
      mounted.type("unsent words")
      for (const state of ["parked", "failed", "running"] as const) mounted.openAgent("json", state)
      assert.equal(mounted.text(), "unsent words", "an agent that can still run keeps its draft")
      if (next) mounted.openAgent(next, "running", "json")
      else mounted.openAgent("json", "done")
      assert.equal(mounted.text(), "")
      assert.deepEqual(mounted.reports, ["The agent finished. Your unsent draft is in the session's composer."])
      mounted.closeWorkflow()
      assert.equal(mounted.text(), "", "the chat that launched the workflow gets nothing")
      mounted.openChat("fork")
      assert.equal(mounted.text(), "unsent words")
    } finally { mounted.dispose() }
  })
}

test("words that a workflow agent refused return to that agent, and to the chat once it completed, never to another open chat", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publish({ rootSessionId: "chat", chatSessionId: "fork" })
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    mounted.type("refused words")
    mounted.send()
    mounted.closeWorkflow()
    await mounted.refuse("handoff")
    assert.equal(mounted.text(), "")
    mounted.openWorkflow(true)
    assert.equal(mounted.text(), "refused words")
    mounted.send()
    mounted.openAgent("json", "done")
    await mounted.refuse("handoff")
    assert.equal(mounted.text(), "")
    mounted.closeWorkflow()
    mounted.openChat("fork")
    assert.equal(mounted.text(), "refused words")
  } finally { mounted.dispose() }
})

test("a child that finishes during a send gives the refused words to the chat under its view, which was unknown at the send, also after the person moved on", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openSubagent()
    mounted.publish({ chatSessionId: undefined })
    mounted.type("refused words")
    mounted.send()
    mounted.completeSubagent()
    mounted.publish({ chatSessionId: "fork" })
    mounted.publish({ sessionId: "other", chatSessionId: "other" })
    assert.deepEqual(mounted.reports, [], "the send has not settled")
    await mounted.refuse("handoff")
    assert.equal(mounted.text(), "")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "")
    mounted.openChat("fork")
    assert.equal(mounted.text(), "refused words")
  } finally { mounted.dispose() }
})

test("a handoff refusal keeps the edited draft and returns it once when the subagent finishes", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("parent draft")
    mounted.openSubagent()
    mounted.type("refused words")
    mounted.send()
    mounted.type("refused words and edits")
    await mounted.refuse("handoff")
    assert.equal(mounted.text(), "refused words and edits")
    assert.deepEqual(mounted.reports, ["This agent has started its handoff and cannot read another message. Your draft was kept."])
    mounted.completeSubagent()
    mounted.openChat("chat")
    assert.equal(mounted.text(), "parent draft\n\nrefused words and edits")
    mounted.openSubagent()
    assert.equal(mounted.text(), "")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "parent draft\n\nrefused words and edits")
  } finally { mounted.dispose() }
})

for (const inactive of [false, true]) {
  test(`an accepted child send clears only its source draft before finish (inactive=${inactive})`, async () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.type("parent draft")
      mounted.openSubagent()
      mounted.type("sent")
      mounted.send()
      mounted.type("sent edits")
      if (inactive) mounted.openChat("chat")
      await mounted.accept()
      if (inactive) {
        assert.equal(mounted.text(), "parent draft")
        mounted.openSubagent()
      }
      assert.equal(mounted.text(), " edits")
      mounted.completeSubagent()
      const notice = mounted.elements().find(node => node.properties.class === "composer-finished-notice")
      assert.ok(notice)
      assert.notEqual(notice.parent?.properties.class, "composer-field")
      const field = mounted.elements().find(node => node.properties.class === "composer-field")
      assert.deepEqual(field?.properties.style, { display: "none" }, "a finished viewer shows its notice, not composer controls")
      mounted.openChat("chat")
      assert.equal(mounted.text(), "parent draft\n\n edits")
    } finally { mounted.dispose() }
  })
}

test("a recalled message sent to a child sends as shown, and a Send while that send is pending keeps the held draft", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openSubagent()
    mounted.publishSent(["old sent message"])
    mounted.type("held words")
    mounted.key("ArrowUp")
    mounted.send()
    assert.deepEqual(mounted.sent.map((sent) => sent.text), ["old sent message"])
    mounted.type("fresh unsent words")
    mounted.key("ArrowUp")
    assert.equal(mounted.text(), "old sent message")
    mounted.send()
    assert.equal(mounted.sent.length, 1)
    mounted.key("ArrowDown")
    assert.equal(mounted.text(), "fresh unsent words")
    await mounted.accept()
    assert.equal(mounted.text(), "fresh unsent words")
  } finally { mounted.dispose() }
})

for (const accepted of [false, true]) {
  test(`a child receipt settles after finish and navigation without touching the selected draft (accepted=${accepted})`, async () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.type("parent draft")
      mounted.openSubagent()
      mounted.type("sent")
      mounted.send()
      mounted.type("sent edits")
      mounted.completeSubagent()
      mounted.openChat("other")
      mounted.type("other draft")
      if (accepted) await mounted.accept()
      else await mounted.refuse()
      assert.equal(mounted.text(), "other draft")
      mounted.openChat("chat")
      assert.equal(mounted.text(), `parent draft\n\n${accepted ? " edits" : "sent edits"}`)
    } finally { mounted.dispose() }
  })
}
