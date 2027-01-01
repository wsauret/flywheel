import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerPair, mountComposerSubmission } from "../composer-submission-loader-fixture.js"
import { textContent } from "../../../test-support/render-ownership-host-fixture.js"
import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import { decodeInputReloadCheckpoint } from "../../../client/input/input-reload-checkpoint.js"
import { createSessionDrafts } from "../../../client/session/workspace/session-drafts.js"

test("an inactive nonresident draft settles and transfers once through its owner", async () => {
  const drafts = createSessionDrafts({ orphaned: () => false })
  const parent = { text: "parent draft", attachments: [] }
  drafts.edit("parent", parent)
  drafts.edit("child", { text: "sent" })
  const sending = drafts.send("child", "sent", () => Promise.resolve(true))
  drafts.edit("child", { text: "sent edits" })
  await sending
  assert.deepEqual(drafts.read("parent"), parent)
  let moved = 0
  const hand = () => { drafts.hand("child", "parent", () => { moved++ }) }
  hand()
  hand()
  assert.equal(moved, 1)
  assert.equal(drafts.read("parent").text, "parent draft\n\n edits")
  assert.equal(drafts.holds("child"), false)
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

for (const timing of ["before", "after"] as const) {
  test(`replacement remembers whether a child draft was written ${timing} completion`, () => {
    const original = mountComposerSubmission()
    let checkpoint: ReturnType<typeof original.capture>
    try {
      original.type("parent draft")
      original.openSubagent()
      if (timing === "after") original.completeSubagent()
      original.type("child draft")
      original.openChat("chat")
      const bytes = JSON.stringify({ version: 1, scope: "project", composer: original.capture() })
      const saved = decodeInputReloadCheckpoint(JSON.parse(bytes), "project")
      assert.ok(saved?.composer)
      checkpoint = saved.composer
    } finally { original.dispose() }

    const successor = mountComposerSubmission({ checkpoint })
    try {
      successor.completeSubagent()
      successor.openChat("child")
      assert.equal(successor.placeholder(), "New assignment")
      assert.equal(successor.text(), timing === "before" ? "" : "child draft")
      successor.completeSubagent()
      successor.openChat("chat")
      assert.equal(successor.text(), timing === "before" ? "parent draft\n\nchild draft" : "parent draft")
    } finally { successor.dispose() }
  })
}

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
      const box = mounted.field()
      if (inactive) mounted.openChat("chat")
      mounted.completeSubagent()
      if (inactive) mounted.openChat("child")
      assert.equal(mounted.text(), "")
      const notice = mounted.elements().find(node => node.properties.class === "composer-finished-notice")
      assert.ok(notice)
      assert.match(textContent(notice), /Unread messages stay in the parent session/)
      assert.notEqual(notice.parent?.properties.class, "composer-field")
      assert.equal(mounted.field(), box)
      assert.deepEqual(box.parent?.properties.style, { display: undefined })
      assert.equal(mounted.placeholder(), "New assignment")
      assert.equal(mounted.resumeOffered(), false)
      mounted.type("next task")
      mounted.completeSubagent()
      if (inactive) {
        mounted.openChat("chat")
        mounted.openChat("child")
        assert.equal(mounted.text(), "next task")
      }
      mounted.send()
      await mounted.refuse("handoff")
      assert.equal(mounted.text(), "next task")
      mounted.send()
      await mounted.accept()
      assert.equal(mounted.sent.at(-1)?.text, "next task")
      assert.equal(mounted.text(), "")
      mounted.openChat("chat")
      assert.equal(mounted.text(), "parent draft\n\n edits")
    } finally { mounted.dispose() }
  })
}

test("an accepted child send takes its files with it, and a refused one keeps them", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openSubagent()
    mounted.type("first")
    await mounted.attach("a.txt")
    mounted.send()
    await mounted.refuse("handoff")
    assert.deepEqual([mounted.text(), mounted.attachmentCount()], ["first", 1])
    mounted.send()
    await mounted.attach("b.txt")
    await mounted.accept()
    assert.deepEqual([mounted.text(), mounted.attachmentCount()], ["", 1], "a file added during the send stays")
    mounted.type("second")
    mounted.send()
    mounted.completeSubagent()
    await mounted.accept()
    assert.deepEqual(mounted.sent.map(({ text, attachments }) => [text, attachments?.map((file) => file.name)]), [
      ["first\n[File #1 a.txt]", ["a.txt"]], ["first\n[File #1 a.txt]", ["a.txt"]], ["second\n[File #2 b.txt]", ["b.txt"]],
    ])
    mounted.openChat("chat")
    assert.deepEqual([mounted.text(), mounted.attachmentCount()], ["", 0], "nothing unsent was left for the parent")
  } finally { mounted.dispose() }
})

test("a file goes to a child without words, by Send and by Enter", async () => {
  const mounted = mountComposerSubmission({ inputScope: "machine:files-alone" })
  try {
    mounted.openSubagent()
    assert.equal(mounted.disabled(), true)
    for (const [name, send] of [["a.txt", mounted.send], ["b.txt", mounted.enter]] as const) {
      await mounted.attach(name)
      assert.equal(mounted.disabled(), false)
      send()
      await mounted.accept()
      assert.deepEqual([mounted.sent.at(-1)?.text, mounted.sent.at(-1)?.attachments?.map((file) => file.name)], [`[File #1 ${name}]`, [name]])
      assert.equal(mounted.attachmentCount(), 0)
    }
    assert.equal(mounted.sent.length, 2)
    mounted.openChat("chat")
    mounted.openAttachments()
    mounted.pickMenu("History")
    assert.doesNotMatch(mounted.menuItems().join(" "), /txt/)
  } finally { mounted.dispose() }
})

test("a recalled message sent to a child without an edit leaves the box empty", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openSubagent()
    mounted.publishSent(["old sent message"])
    mounted.key("ArrowUp")
    mounted.send()
    assert.equal(mounted.text(), "old sent message")
    await mounted.accept()
    assert.equal(mounted.text(), "")
  } finally { mounted.dispose() }
})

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

test("opening a child that finished while away returns only the previous assignment's draft, even after closing its composer", async () => {
  const pair = await mountComposerPair()
  try {
    pair.center.type("parent draft")
    pair.beside.type("old clarification")
    pair.closeBeside()
    await pair.completeChild()
    const field = pair.center.field()
    await pair.center.view.select("child")
    await pair.settle()
    assert.equal(pair.center.field(), field)
    assert.equal(pair.center.text(), "")
    pair.center.type("next assignment")
    await pair.center.view.select("chat")
    assert.equal(pair.center.text(), "parent draft\n\nold clarification")
    await pair.center.view.select("child")
    assert.equal(pair.center.text(), "next assignment")
    assert.deepEqual(pair.reports, ["The agent finished. Your unsent draft is in the session's composer."])
  } finally { pair.dispose() }
})

test("the words of a finished child join the draft of its chat at once in the composer beside it, and stay through the next switch", async () => {
  const pair = await mountComposerPair()
  try {
    pair.center.type("parent draft")
    pair.beside.type("child words")
    await pair.beside.attach("notes.txt")
    await pair.completeChild()
    assert.equal(pair.center.text(), "parent draft\n\nchild words")
    assert.deepEqual(pair.center.files(), ["notes.txt"])
    assert.equal(pair.beside.text(), "")
    assert.deepEqual(pair.reports, ["The agent finished. Your unsent draft is in the session's composer."])
    await pair.center.view.select("other")
    assert.equal(pair.center.text(), "")
    await pair.center.view.select("chat")
    assert.equal(pair.center.text(), "parent draft\n\nchild words")
  } finally { pair.dispose() }
})

test("a message returned to a session shows in the composer that shows it, whichever composer that is", async () => {
  const pair = await mountComposerPair()
  try {
    pair.beside.type("child draft")
    pair.workspace.drafts.append("child", { text: "from the nested agent" }, "\n\n")
    pair.workspace.drafts.append("chat", { text: "from the child" }, "\n\n")
    assert.deepEqual([pair.center.text(), pair.beside.text()], ["from the child", "child draft\n\nfrom the nested agent"])
  } finally { pair.dispose() }
})

test("a session switch in one view leaves the words of the other view, and each view's words return with its session", async () => {
  const pair = await mountComposerPair()
  const texts = () => [pair.center.text(), pair.beside.text()]
  try {
    pair.center.type("for the chat")
    pair.beside.type("for the child")
    await pair.center.view.select("other")
    assert.deepEqual(texts(), ["", "for the child"])
    pair.center.type("for the other")
    // The view that opens a session shows the words that the other one holds for it.
    await pair.center.view.select("child")
    assert.deepEqual(texts(), ["for the child", "for the child"])
    await pair.beside.view.select("nested")
    assert.deepEqual(texts(), ["for the child", ""])
    await pair.beside.view.select("chat")
    await pair.center.view.select("other")
    assert.deepEqual(texts(), ["for the other", "for the chat"])
  } finally { pair.dispose() }
})

for (const [words, closed] of [["not sent yet", false], ["not sent yet", true], ["", true]] as const) {
  test(`a new session ${words ? "with words stays" : "without words goes"} when another one opens, with the composer beside it ${closed ? "closed" : "open and empty"} (PI-INTERACTION-012)`, async () => {
    const pair = await mountComposerPair()
    try {
      await pair.center.view.openNew()
      await pair.settle()
      if (words) pair.center.type(words)
      if (closed) pair.closeBeside()
      await pair.center.view.select("other")
      await pair.settle()
      assert.deepEqual(pair.workspace.sessions.map(({ id }) => id), ["chat", "other", ...(words ? ["new-1"] : [])])
    } finally { pair.dispose() }
  })
}

test("a file that still loads joins the draft that it was added to, also when the runtime creates the chat or another session opens meanwhile", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.leaveSession()
    const first = mounted.attach("first.txt")
    mounted.openCreated("fresh")
    await first
    assert.equal(mounted.attachmentCount(), 1)
    const second = mounted.attach("second.txt")
    mounted.openChat("other")
    await second
    assert.equal(mounted.attachmentCount(), 0)
    mounted.openChat("fresh")
    assert.equal(mounted.attachmentCount(), 2)
  } finally { mounted.dispose() }
})

test("replacement keeps the words, files, picks and focus of two composers", async () => {
  const question: FrontendQuestionBlock = {
    kind: "question", toolUseId: "ask", timestamp: 1,
    questions: [{ question: "Which file?", multiSelect: true, choices: [{ kind: "option", choiceId: "a", label: "a.ts" }, { kind: "option", choiceId: "b", label: "b.ts" }] }],
  }
  const original = await mountComposerPair({ question })
  let saved: ReturnType<typeof original.save>
  try {
    original.center.type("for the chat")
    original.center.pick("b.ts")
    original.beside.type("for the child")
    await original.beside.attach("notes.txt")
    original.beside.field().focus()
    saved = original.save()
  } finally { original.dispose() }
  const successor = await mountComposerPair({ question, saved })
  try {
    assert.deepEqual([successor.center.text(), successor.center.files(), successor.center.picked()], ["for the chat", [], ["b.ts"]])
    assert.deepEqual([successor.beside.text(), successor.beside.files()], ["for the child", ["notes.txt"]])
    assert.deepEqual([successor.center.hasFocus(), successor.beside.hasFocus()], [false, true])
    successor.blur()
    successor.press("h")
    assert.equal(successor.beside.hasFocus(), true, "the restored focus also decides where the next key goes")
  } finally { successor.dispose() }
})

test("two composers on one session share its words but no focus key, so a reload finds the control that had the keyboard", async () => {
  const pair = await mountComposerPair({ beside: "chat" })
  try {
    const keys = new Set(pair.center.focusKeys())
    assert.ok(keys.has(JSON.stringify(["composer", "chat", "text", null])), "the center keeps the keys that the checkpoint of an earlier page names")
    assert.deepEqual(pair.beside.focusKeys().filter((key) => keys.has(key)), [])
    pair.beside.type("one draft")
    assert.equal(pair.center.text(), "one draft")
  } finally { pair.dispose() }
})
