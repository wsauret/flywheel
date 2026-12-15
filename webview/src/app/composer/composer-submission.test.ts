import assert from "node:assert/strict"
import { test } from "node:test"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"
import { textContent } from "../../test-support/render-ownership-host-fixture.js"

test("an ordinary workflow-agent conversation shows its own live transcript status", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openWorkflow(true)
    mounted.publishActivity("thinking")
    assert.match(mounted.activityText(), /Thinking/)
    mounted.publishActivity("generating")
    assert.match(mounted.activityText(), /Generating/)
    mounted.publishActivity("executing_tools")
    assert.match(mounted.activityText(), /Executing/)
  } finally { mounted.dispose() }
})

test("Enter in the attachment menu opens the chooser without sending the focused composer's draft", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("keep these words")
    mounted.openAttachments()
    assert.equal(mounted.attachmentMenuOpen(), true)
    mounted.enter()
    assert.equal(mounted.filePicks(), 1)
    assert.equal(mounted.attachmentMenuOpen(), false)
    assert.deepEqual(mounted.sent, [])
    assert.equal(mounted.text(), "keep these words")
  } finally { mounted.dispose() }
})

test("a send into an open session clears the composer at once, and Up takes a failed one back with its files", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("  message this workflow  ")
    await mounted.attach("draft.txt")
    mounted.send()
    assert.equal(typeof mounted.paneHeight(), "string")
    assert.equal(mounted.wrapperHeight(), undefined)
    assert.equal(mounted.text(), "")
    assert.equal(mounted.attachmentCount(), 0)
    assert.equal(mounted.disabled(), true)
    mounted.type("next thought")
    await mounted.refuse()
    assert.deepEqual(mounted.reports, ["Flywheel could not complete that action: This workflow cannot accept the message"])
    assert.equal(mounted.text(), "next thought")
    mounted.type("")
    mounted.key("ArrowUp")
    assert.equal(mounted.text(), "message this workflow")
    assert.deepEqual(mounted.recalledEntries, [undefined], "Up takes back the newest failed message")
    assert.equal(mounted.attachmentCount(), 1)
    mounted.send()
    assert.equal(mounted.sent.length, 2)
    assert.equal(mounted.sent[1]?.text, mounted.sent[0]?.text)
    assert.equal(mounted.sent[1]?.attachments?.[0]?.name, "draft.txt")
    assert.equal(mounted.text(), "")
  } finally { mounted.dispose() }
})

test("Edit under a message that was not delivered takes back that message, not the newest", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("first thought")
    mounted.send()
    await mounted.refuse()
    mounted.edit("local-1")
    assert.deepEqual(mounted.recalledEntries, ["local-1"])
    assert.equal(mounted.text(), "first thought")
  } finally { mounted.dispose() }
})

test("a second message while the first is on its way is its own send", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("first")
    mounted.send()
    mounted.type("second")
    mounted.enter()
    assert.deepEqual(mounted.sent.map((entry) => entry.text), ["first", "second"])
    assert.equal(mounted.text(), "")
    await mounted.accept()
    assert.deepEqual(mounted.reports, [])
  } finally { mounted.dispose() }
})

test("with no session open, a send clears the composer at once and a second send is its own", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.leaveSession()
    mounted.type("  first chat  ")
    await mounted.attach("draft.txt")
    mounted.send()
    assert.equal(mounted.text(), "")
    assert.equal(mounted.attachmentCount(), 0)
    assert.equal(mounted.sent.length, 1)
    assert.equal(mounted.sent[0]?.attachments?.[0]?.name, "draft.txt")
    mounted.type("second")
    mounted.enter()
    assert.equal(mounted.sent.length, 2)
    assert.equal(mounted.sent[1]?.text, "second")
    assert.equal(mounted.text(), "")
  } finally { mounted.dispose() }
})

test("an ordinary member view names that member's model assignment", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    assert.equal(mounted.model(), "Model: gpt-6-luna, high effort")
  } finally { mounted.dispose() }
})

test("Escape in an agent view interrupts only that running agent and never falls back to its siblings", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    assert.deepEqual(mounted.controlTitles(), ["Interrupt this agent. Its work so far is kept and it can resume."])
    mounted.type("/")
    assert.ok(mounted.labels().some(label => label.includes("Interrupt")))
    mounted.type("")
    mounted.key("Escape")
    await mounted.answer()
    assert.deepEqual(mounted.interruptTargets, [undefined])
    assert.deepEqual(mounted.interrupts, ["member-json"])
    mounted.interruptCommand()
    await mounted.answer()
    assert.deepEqual(mounted.interruptTargets, [undefined, undefined])
    mounted.openAgent("json", "parked")
    assert.deepEqual(mounted.controlTitles(), ["Resume this agent from where it stopped"])
    mounted.key("Escape")
    await mounted.answer()
    mounted.openAgent(undefined, "done")
    mounted.key("Escape")
    await mounted.answer()
    mounted.interruptCommand()
    await mounted.answer()
    assert.deepEqual(mounted.interruptTargets, [undefined, undefined])
  } finally { mounted.dispose() }
})

test("a slash command shows at the composer that it runs until it answers, and a repeat joins it", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.hold()
    mounted.type("/compact now")
    mounted.enter()
    assert.equal(mounted.text(), "")
    assert.equal(mounted.placeholder(), "Running /compact…")
    assert.equal(mounted.sendWorking(), true)
    mounted.type("/compact now")
    mounted.enter()
    assert.equal(mounted.commands.length, 1)
    await mounted.answer()
    assert.equal(mounted.placeholder(), "Type your task here")
    assert.equal(mounted.sendWorking(), false)
  } finally { mounted.dispose() }
})

test("a running command shows at the composer only in the chat it runs in", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.hold()
    mounted.type("/compact now")
    mounted.enter()
    assert.equal(mounted.placeholder(), "Running /compact…")
    mounted.openChat("other")
    assert.equal(mounted.placeholder(), "Type your task here")
    assert.equal(mounted.sendWorking(), false)
    mounted.openChat("chat")
    assert.equal(mounted.placeholder(), "Running /compact…")
    await mounted.answer()
  } finally { mounted.dispose() }
})

test("Up recalls the queued message under one action that shows at the composer, and a repeat joins it", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.work()
    mounted.hold()
    mounted.key("ArrowUp")
    assert.equal(mounted.placeholder(), "Recalling the queued message…")
    mounted.key("ArrowUp")
    assert.equal(mounted.recalls(), 1)
    await mounted.answer()
    assert.equal(mounted.text(), "queued words")
  } finally { mounted.dispose() }
})

test("a question in a kept window keeps its dock while settlement waits for a current window", async () => {
  const mounted = mountComposerSubmission()
  try {
    const block = {
      kind: "question" as const, toolUseId: "draft", timestamp: 1,
      questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option" as const, choiceId: "file", label: "a.ts", requiresText: true }, { kind: "freeform" as const, label: "Other" }] }],
    }
    mounted.publishQuestionBlock(block)
    mounted.clickQuestion("a.ts")
    await mounted.settle()
    const field = mounted.elements().find((node) => node.properties["aria-label"] === "a.ts: Which file?")
    assert.ok(field)
    const input = field.properties.onInput
    const keydown = field.properties.onKeyDown
    assert.equal(typeof input, "function")
    assert.equal(typeof keydown, "function")
    if (typeof input === "function") input({ currentTarget: Object.assign(field, { value: "a.ts" }) })
    mounted.unmerged()
    if (typeof keydown === "function") keydown({ key: "Enter", shiftKey: false, preventDefault() {} })
    mounted.clickQuestion("Skip")
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 0)
    assert.equal(mounted.questionSkips.length, 0)
    const skip = () => mounted.elements().find((node) => node.tag === "button" && textContent(node) === "Skip")
    mounted.merged()
    assert.equal(mounted.question(), true)
    if (typeof keydown === "function") keydown({ key: "Enter", shiftKey: false, preventDefault() {} })
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 1)
    mounted.publishQuestionBlock({ ...block, toolUseId: "skip" })
    mounted.unmerged()
    mounted.clickQuestion("Skip")
    await mounted.settle()
    assert.equal(mounted.questionSkips.length, 0)
    mounted.merged()
    mounted.clickQuestion("Skip")
    await mounted.settle()
    assert.deepEqual(mounted.questionSkips, ["skip"])
    mounted.publishQuestionBlock({
      ...block, toolUseId: "pick",
      questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option", choiceId: "file", label: "a.ts" }, { kind: "freeform", label: "Other" }] }],
    })
    mounted.unmerged()
    mounted.clickQuestion("a.ts")
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 1)
    const row = mounted.elements().find((node) => node.properties.class === "question-choice-row")
    assert.equal(row?.properties["aria-checked"], true, "a held window keeps local picks editable")
    assert.equal(skip()?.properties["aria-disabled"], "true", "held actions must not use native disabled")
    const answer = mounted.elements().find((node) => node.tag === "button" && textContent(node) === "Answer")
    assert.equal(answer?.properties["aria-disabled"], "true")
    assert.equal(answer?.properties.title, "Waiting for the latest messages")
    assert.equal(skip()?.properties.title, "Waiting for the latest messages")
    mounted.clickQuestion("Answer")
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 1, "held Answer must not submit a local pick")
    mounted.merged()
    assert.equal(mounted.questionAnswers.length, 1, "a local pick waits for explicit submission")
    mounted.clickQuestion("Answer")
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 2)
    assert.equal(mounted.questionAnswers[1]?.toolUseId, "pick")
  } finally { mounted.dispose() }
})

test("a question settled through a path the transcript never received leaves the dock", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publishQuestion(true)
    assert.equal(mounted.question(), true)
    mounted.settleOutsideTranscript()
    assert.equal(mounted.question(), false, "the dock follows the question projection, not the transcript's block")
  } finally { mounted.dispose() }
})

test("Escape skips the docked question from the panel or the composer, and interrupts only while no question waits", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publishQuestion(true)
    const panel = mounted.elements().find((node) => node.properties.class === "command-panel question-panel")
    const onKeyDown = panel?.properties.onKeyDown
    assert.equal(typeof onKeyDown, "function")
    if (typeof onKeyDown === "function") onKeyDown({ key: "Escape", shiftKey: false, preventDefault() {}, stopPropagation() {} })
    await mounted.settle()
    assert.deepEqual(mounted.questionSkips, ["ask"])
    mounted.work()
    mounted.key("Escape")
    await mounted.settle()
    assert.deepEqual(mounted.questionSkips, ["ask", "ask"])
    assert.deepEqual(mounted.interrupts, [])
  } finally { mounted.dispose() }
})

test("a selected child shows no question panel, and its composer messages it", async () => {
  const mounted = mountComposerSubmission()
  try {
    // The root chat's own question docks in its panel.
    mounted.publishQuestion(true)
    assert.equal(mounted.question(), true)
    // A child asks its parent, never the person, so its pane has no panel.
    mounted.openWorkflow(true)
    mounted.openAgent("t1")
    assert.equal(mounted.question(), false)
    assert.equal(mounted.placeholder(), "Message item t1")
    mounted.type("check the tests")
    assert.equal(mounted.sendLabel(), "Send message")
  } finally { mounted.dispose() }
})

test("Resume in a kept window waits until the window is current", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openStoppedSubagent()
    assert.equal(mounted.resumeOffered(), true)
    mounted.unmerged()
    assert.equal(mounted.resumeOffered(), false, "the run may have resumed elsewhere while the lane was down")
    mounted.merged()
    assert.equal(mounted.resumeOffered(), true)
  } finally { mounted.dispose() }
})

test("words typed while the new chat is being created stay in the composer of the chat it creates", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.leaveSession()
    mounted.type("first message")
    mounted.send()
    mounted.type("second thought")
    mounted.openCreated("created")
    assert.equal(mounted.text(), "second thought")
    mounted.openChat("chat")
    mounted.leaveSession()
    assert.equal(mounted.text(), "", "the new chat's pane starts empty again")
  } finally { mounted.dispose() }
})

test("a member view sends ordinary session input and takes no file", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("t2")
    assert.equal(mounted.placeholder(), "Message item t2")
    mounted.type("Keep the old flag names.")
    mounted.send()
    await Promise.resolve()
    assert.deepEqual(mounted.sent, [{ text: "Keep the old flag names.", attachments: undefined }])
    assert.equal(mounted.text(), "")
    await mounted.attach("later.txt")
    assert.equal(mounted.attachmentCount(), 0)
    assert.equal(mounted.reports.at(-1), "This message takes words only, so the file was not added.")
    assert.equal(mounted.sent.length, 1)
  } finally { mounted.dispose() }
})

test("agent views run transcript commands and open surfaces but refuse unknown and chat-only commands", () => {
  const mounted = mountComposerSubmission({ catalog: { revision: 1, offCommands: [], builtInCommands: [
    { id: "compact", title: "Compact conversation", description: "", aliases: [] },
    { id: "status", title: "Status", description: "", aliases: [], opens: "status" },
    { id: "persistent", title: "Persistent", description: "", aliases: [], target: { kind: "transcript-in-view" } },
  ] } })
  try {
    for (const [open, view] of [[() => { mounted.openWorkflow(true); mounted.openAgent("t2") }, "workflow agent"], [() => { mounted.closeAgent(); mounted.closeWorkflow(); mounted.openSubagent() }, "subagent"]] as const) {
      open()
      mounted.type("/xyzzy")
      mounted.send()
      assert.equal(mounted.text(), "/xyzzy")
      assert.equal(mounted.reports.at(-1), UNKNOWN_COMMAND_NOTICE)
      // A command the runtime runs on a chat is refused before dispatch
      // under the command's own token, and the draft stays. Enter on an exact token picks its command menu row, which
      // refuses the same way as the send control.
      mounted.type("/compact")
      assert.deepEqual(mounted.selected(), ["Compact conversation"])
      for (const [typed, named] of [["/compact", "compact"], ["/compact x", "compact"]] as const) {
        for (const submit of [mounted.send, mounted.enter]) {
          mounted.type(typed)
          submit()
          assert.equal(mounted.text(), typed)
          assert.equal(mounted.reports.at(-1), `/${named} works in a chat, not in this ${view}`)
        }
      }
      mounted.type("/status ")
      mounted.send()
      assert.equal(mounted.opened.at(-1), "status")
      assert.equal(mounted.text(), "")
      const before = mounted.commands.length
      mounted.type("/pers")
      assert.deepEqual(mounted.selected(), ["Persistent"])
      mounted.enter()
      assert.equal(mounted.text(), "")
      mounted.type("/persistent on")
      assert.deepEqual(mounted.labels(), [])
      mounted.enter()
      mounted.type("/persistent off")
      mounted.send()
      assert.equal(mounted.text(), "")
      assert.deepEqual(mounted.commands.slice(before), [
        { name: "persistent", args: undefined },
        { name: "persistent", args: "on" },
        { name: "persistent", args: "off" },
      ])
    }
    assert.deepEqual(mounted.sent, [])
    assert.deepEqual(mounted.commands.filter((command) => command.name === "compact"), [])
  } finally { mounted.dispose() }
})
