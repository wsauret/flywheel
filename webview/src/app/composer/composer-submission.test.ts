import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"
import { fakeSessionSummary } from "../client-context-fixture.js"
import { textContent } from "../../test-support/render-ownership-host-fixture.js"

test("shell input names the host and both directories, keeps the selection on Escape, and runs once outside a busy turn", async () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "active-model", effort: "high" } })
  const copy = () => mounted.elements().find(node => node.tag === "footer")?.textContent
  const button = (label: string) => mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === label)
  try {
    const field = mounted.field()
    mounted.work()
    assert.equal(field.properties.autocapitalize, "off")
    assert.equal(field.properties.autocorrect, "off")
    assert.equal(field.properties.spellcheck, false)
    assert.equal(button("Autocorrect"), undefined, "a fine pointer keeps the prompt's traits and has no Autocorrect control")
    field.focus()
    mounted.type("! git status")
    assert.equal(field.ownerDocument.activeElement, field)
    assert.equal(field.properties.enterkeyhint, "go")
    assert.match(copy() ?? "", /Bash.*Run in \/work\/store/)
    assert.doesNotMatch(copy() ?? "", /Agent in/)
    const run = button("Run")
    assert.ok(run)
    mounted.publish({ projectShell: "PowerShell", executionCwd: "/work/store/.worktrees/cart", interruptible: true })
    assert.equal(mounted.field(), field)
    assert.equal(button("Run"), run)
    assert.match(copy() ?? "", /PowerShell.*Agent in \/work\/store\/.worktrees\/cart/)
    assert.match(String(mounted.model()), /active-model/)
    const paths = mounted.elements().filter(node => node.tag === "button" && node.textContent.includes("/work/store"))
    assert.equal(paths.length, 2)
    for (const path of paths) {
      assert.equal(path.properties["aria-expanded"], false)
      path.click()
      assert.equal(path.properties["aria-expanded"], true)
    }
    mounted.publish({ interruptible: false })
    assert.ok(paths.every(node => mounted.elements().includes(node) && node.properties["aria-expanded"] === true))
    mounted.selectText(6, 12)
    mounted.key("Escape")
    assert.equal(mounted.text(), "git status")
    assert.equal(mounted.field(), field)
    assert.equal(field.ownerDocument.activeElement, field)
    assert.equal(field.properties.enterkeyhint, "send")
    assert.equal(field.properties.autocorrect, "off")
    assert.deepEqual(mounted.selection(), [4, 10])
    assert.deepEqual(mounted.interrupts, [])
    mounted.type("! git status")
    button("Back to session")?.click()
    assert.equal(mounted.text(), "git status")
    mounted.type("! ! test -f file")
    mounted.key("Escape")
    assert.equal(button("Run"), undefined, "a shell negation must not leave another live command")
    assert.equal(String(mounted.text()).trimStart(), "! test -f file")
    mounted.type("!  echo @host  ")
    mounted.key("Enter", true)
    assert.deepEqual(mounted.shells, [])
    mounted.hold()
    button("Run")?.click()
    mounted.enter()
    assert.deepEqual(mounted.shells, [{ type: "bash.run", sessionId: "chat", command: " echo @host  " }])
    mounted.openChat("other")
    mounted.type("another draft")
    await mounted.answer()
    assert.equal(mounted.text(), "another draft")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "")
    assert.deepEqual(mounted.sent, [])
    mounted.hold()
    mounted.type("! pwd")
    mounted.enter()
    mounted.type("! pwd -P")
    await mounted.answer()
    assert.equal(mounted.text(), "! pwd -P", "an edit during launch stays intact")
  } finally { mounted.dispose() }
})

test("shell refusal, stale state, files, malformed input and agent views never turn a command into a message", async () => {
  const mounted = mountComposerSubmission()
  try {
    for (const text of ["! ", "! \t", "! one\ntwo", "! echo \0"]) {
      mounted.type(text)
      mounted.enter()
      assert.equal(mounted.text(), text)
    }
    mounted.type("! ls")
    await mounted.attach("note.txt")
    mounted.enter()
    mounted.remove("note.txt")
    await mounted.attach("binary.bin", "application/octet-stream")
    mounted.enter()
    mounted.type("! ls")
    mounted.unmerged()
    mounted.enter()
    mounted.merged()
    mounted.openSubagent()
    mounted.type("! ls")
    mounted.enter()
    mounted.openChat("chat")
    assert.equal(mounted.text(), "! ls")
    await mounted.settle()
    assert.deepEqual(mounted.shells, [])
    mounted.shellFailure("Write refused")
    mounted.enter()
    await mounted.settle()
    assert.match(mounted.reports.at(-1) ?? "", /Write refused/)
    assert.equal(mounted.text(), "! ls")
    mounted.publish({ projectShell: undefined })
    mounted.enter()
    mounted.publish({ projectShell: "Bash" })
    mounted.disableShell()
    mounted.enter()
    await mounted.settle()
    assert.equal(mounted.shells.length, 1)
    assert.deepEqual(mounted.sent, [])
  } finally { mounted.dispose() }
})

test("a refused file holds back the command of the draft it was added to, across switches and late failures", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publish({ sessions: ["chat", "other"].map(id => fakeSessionSummary({ id, kind: "chat", title: id, admittedActions: [] })) })
    mounted.type("! pwd")
    await mounted.attach("binary.bin", "application/octet-stream")
    mounted.openChat("other")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "! pwd")
    mounted.enter()
    await mounted.settle()
    assert.deepEqual(mounted.shells, [], "a switch away and back is not an edit")
    mounted.type("! pwd")
    mounted.openChat("other")
    mounted.type("! ls")
    const late = mounted.attach("late.bin", "application/octet-stream")
    mounted.openChat("chat")
    await late
    mounted.enter()
    await mounted.settle()
    assert.deepEqual(mounted.shells, [{ type: "bash.run", sessionId: "chat", command: "pwd" }], "a late failure stays with its own draft")
    mounted.openChat("other")
    assert.equal(mounted.text(), "! ls")
    mounted.enter()
    await mounted.settle()
    assert.equal(mounted.shells.length, 1)
    mounted.type("! ls")
    mounted.enter()
    await mounted.settle()
    assert.deepEqual(mounted.shells.at(-1), { type: "bash.run", sessionId: "other", command: "ls" })
  } finally { mounted.dispose() }
})

test("an empty chat can finish opening on reconnect without launching the command", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.leaveSession()
    mounted.type("! pwd")
    mounted.hold()
    mounted.enter()
    mounted.reconnect()
    await mounted.answer()
    assert.deepEqual(mounted.shells, [])
    assert.equal(mounted.text(), "! pwd")
    assert.match(mounted.reports.at(-1) ?? "", /connection changed/)
  } finally { mounted.dispose() }
})

test("a restored command requires Enter and a blank pane opens a chat before dispatch", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.leaveSession()
    mounted.adopt({ ...mounted.capture(), active: { text: "! pwd", attachments: [] } })
    await mounted.settle()
    assert.deepEqual(mounted.shells, [])
    mounted.enter()
    await mounted.settle()
    assert.deepEqual(mounted.shells, [{ type: "bash.run", sessionId: "fresh", command: "pwd" }])
    assert.equal(mounted.text(), "")
    for (const text of ["!word", "!!", "![image](file)", " ! pwd"]) {
      mounted.type(text)
      mounted.enter()
      await mounted.accept()
    }
    assert.deepEqual(mounted.sent.map(entry => entry.text), ["!word", "!!", "![image](file)", "! pwd"])
  } finally { mounted.dispose() }
})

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

test("on a phone, Return adds a line to a message, and still runs commands and takes suggestions (PI-INTERACTION-058)", async () => {
  const mounted = mountComposerSubmission({ touch: true })
  const returnLabel = () => mounted.field().properties.enterkeyhint
  try {
    mounted.type("first line")
    assert.equal(returnLabel(), "enter")
    assert.equal(mounted.enter(), false, "the browser adds the line")
    assert.equal(mounted.text(), "first line")
    mounted.type("first line\nsecond line")
    mounted.send()
    assert.deepEqual(mounted.sent.map(entry => entry.text), ["first line\nsecond line"])

    mounted.type("/compact now")
    assert.equal(returnLabel(), "send")
    assert.equal(mounted.enter(), true)
    assert.deepEqual(mounted.commands, [{ name: "compact", args: "now" }])
    mounted.type("/stat")
    assert.equal(mounted.enter(), true)
    assert.equal(mounted.opened.at(-1), "status")
    mounted.type("! pwd")
    assert.equal(returnLabel(), "go")
    assert.equal(mounted.enter(), true)
    await mounted.settle()
    assert.deepEqual(mounted.shells, [{ type: "bash.run", sessionId: "chat", command: "pwd" }])

    await mounted.attach("note.txt")
    mounted.type("/tmp holds the note")
    assert.equal(returnLabel(), "enter", "words with a file are a message, also after a slash")
    assert.equal(mounted.enter(), false)
    mounted.remove("note.txt")

    jest.useFakeTimers()
    mounted.type("read @app")
    jest.runOnlyPendingTimers()
    await mounted.settle()
    assert.equal(mounted.enter(), true)
    assert.equal(String(mounted.text()).trimEnd(), "read @src/app.ts")
    assert.equal(mounted.sent.length, 1)
  } finally {
    mounted.dispose()
    jest.useRealTimers()
  }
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

test("Edit passes the failed entry ID to recall and restores the returned words", async () => {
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

test("the page hears whether the box holds words or files, until the composer goes away", async () => {
  const mounted = mountComposerSubmission()
  try {
    assert.equal(mounted.composing(), false)
    mounted.type("h")
    assert.equal(mounted.composing(), true)
    mounted.type("")
    assert.equal(mounted.composing(), false)
    const adding = mounted.attach("draft.txt")
    assert.equal(mounted.composing(), true, "a file that still loads counts")
    await adding
    assert.equal(mounted.composing(), true)
  } finally { mounted.dispose() }
  assert.equal(mounted.composing(), undefined)
})

test("a new chat clears each send and keeps the unsent draft when the chat opens", async () => {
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
    mounted.type("next thought")
    mounted.openCreated("created")
    assert.equal(mounted.text(), "next thought")
    mounted.openChat("chat")
    mounted.leaveSession()
    assert.equal(mounted.text(), "", "the new chat's pane starts empty again")
  } finally { mounted.dispose() }
})

test("Escape in an agent view interrupts only that running agent and never falls back to its siblings", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    assert.deepEqual(mounted.actionLabels(), ["Interrupt", "Send message"])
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

test("a pending slash command stays with its chat and a repeat joins it", async () => {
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
    assert.deepEqual(mounted.commands, [{ name: "compact", args: "now" }])
    mounted.openChat("other")
    assert.equal(mounted.placeholder(), "Type your task here")
    assert.equal(mounted.sendWorking(), false)
    mounted.openChat("chat")
    assert.equal(mounted.placeholder(), "Running /compact…")
    await mounted.answer()
    assert.equal(mounted.placeholder(), "Type your task here")
    assert.equal(mounted.sendWorking(), false)
  } finally { mounted.dispose() }
})

test("Up leaves the box empty and says why when the agent already has the queued message (PI-INTERACTION-227)", async () => {
  const mounted = mountComposerSubmission({ caret: "end" })
  try {
    mounted.publishSent(["the sent message"])
    mounted.work()
    mounted.queue({ kind: "kept", notice: "The agent already has this message, so it cannot be recalled." })
    mounted.key("ArrowUp")
    await mounted.settle()
    assert.equal(mounted.text(), "")
    assert.deepEqual(mounted.reports, ["The agent already has this message, so it cannot be recalled."])
    // Only a recall that found nothing the page could not see opens history.
    mounted.queue({ kind: "history" })
    mounted.key("ArrowUp")
    await mounted.settle()
    assert.equal(mounted.text(), "the sent message")
  } finally { mounted.dispose() }
})

test("Up opens history in the same key press when nothing is queued, also while the agent works", () => {
  const mounted = mountComposerSubmission({ caret: "end" })
  try {
    mounted.publishSent(["an earlier message"])
    mounted.work()
    mounted.key("ArrowUp")
    assert.equal(mounted.text(), "an earlier message")
    assert.equal(mounted.recalls(), 0)
  } finally { mounted.dispose() }
})

test("Up recalls the queued message of an idle agent under one action that shows at the composer, and a repeat joins it", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.queue()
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

test("Escape skips the docked question from the panel or composer without interrupting the agent", async () => {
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

test("a workflow member hides the chat question and accepts words but not files", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.publishQuestion(true)
    assert.equal(mounted.question(), true)
    mounted.openWorkflow(true)
    mounted.openAgent("t2")
    assert.equal(mounted.question(), false)
    assert.equal(mounted.placeholder(), "Message item t2")
    mounted.type("Keep the old flag names.")
    assert.equal(mounted.sendLabel(), "Send message")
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
    { id: "compact", title: "Compact session", description: "", aliases: [] },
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
      assert.deepEqual(mounted.selected(), ["Compact session"])
      mounted.enter()
      assert.equal(mounted.text(), "/compact")
      assert.equal(mounted.reports.pop(), `/compact works in a session, not in this ${view}`)
      mounted.type("/compact x")
      mounted.send()
      assert.equal(mounted.text(), "/compact x")
      assert.equal(mounted.reports.pop(), `/compact works in a session, not in this ${view}`)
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
