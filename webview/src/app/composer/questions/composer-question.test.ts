import assert from "node:assert/strict"
import { test } from "node:test"
import { textContent } from "../../../test-support/render-ownership-host-fixture.js"
import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

test("a question in a kept window keeps its dock while settlement waits for a current window", async () => {
  const mounted = mountComposerSubmission()
  try {
    const block = {
      kind: "question" as const, toolUseId: "draft", timestamp: 1,
      questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option" as const, choiceId: "file", label: "a.ts", requiresText: true }, { kind: "freeform" as const, label: "Other" }] }],
    }
    const footer = mounted.elements().find(node => node.properties.class === "composer")!
    footer.offsetHeight = 212
    mounted.publishQuestionBlock(block)
    assert.equal(mounted.paneHeight(), "212px", "docking clears the panel before ResizeObserver runs")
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
    const answer = mounted.elements().find((node) => node.properties["aria-label"] === "Answer")
    assert.equal(answer?.properties["aria-disabled"], "true")
    assert.equal(answer?.properties.title, "Waiting for the latest messages")
    assert.equal(skip()?.properties.title, "Waiting for the latest messages")
    mounted.clickQuestion("Answer")
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 1, "held Answer must not submit a local pick")
    mounted.merged()
    assert.equal(mounted.questionAnswers.length, 1, "the merge sends no pick by itself")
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

const ONE_OF_TWO = (toolUseId = "ask"): FrontendQuestionBlock => ({
  kind: "question", toolUseId, timestamp: 1,
  questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option", choiceId: "a", label: "a.ts" }, { kind: "option", choiceId: "b", label: "b.ts" }, { kind: "freeform", label: "Other" }] }],
})

test("one pick is on its way once, holds every other control, and a refusal says why and keeps the pick", async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  const row = (title: string) => mounted.elements().find((node) => node.properties.class === "question-choice-row" && textContent(node).includes(title))
  try {
    mounted.hold()
    mounted.clickQuestion("a.ts")
    assert.match(textContent(row("a.ts")!), /Sending/)
    assert.equal(row("a.ts")?.properties["aria-busy"], true)
    mounted.clickQuestion("a.ts")
    mounted.clickQuestion("b.ts")
    mounted.pressOutside("2", false)
    mounted.clickQuestion("Skip")
    mounted.pressOutside("Escape", false)
    assert.equal(mounted.questionField("Your own answer: Which file?").properties.readOnly, true)
    mounted.refuseQuestion("This question was already answered.")
    await mounted.answer()
    assert.deepEqual(mounted.questionAnswers.map((sent) => sent.answers), [{ "Which file?": { kind: "choice", selections: [{ choiceId: "a" }], text: "a.ts" } }])
    assert.deepEqual(mounted.questionSkips, [])
    assert.match(mounted.reports.at(-1) ?? "", /This question was already answered\./)
    assert.equal(row("a.ts")?.properties["aria-checked"], true)
    assert.equal(row("a.ts")?.properties["aria-busy"], undefined)
  } finally { mounted.dispose() }
})

test("the question covers the message box, and folding or settling returns the same box with its draft and files (PI-INTERACTION-312)", async () => {
  const mounted = mountComposerSubmission()
  try {
    const box = mounted.field()
    mounted.type("half a message")
    await mounted.attach("notes.txt")
    mounted.publishQuestionBlock(ONE_OF_TWO())
    assert.equal(mounted.boxShown(), false)
    assert.equal(mounted.field(), box)

    mounted.clickQuestion("Minimize question")
    assert.equal(mounted.boxShown(), true)
    assert.equal(mounted.field(), box)
    assert.equal(mounted.text(), "half a message")
    assert.equal(mounted.attachmentCount(), 1)
    mounted.send()
    assert.deepEqual(mounted.sent.map((message) => message.text), ["half a message\n[File #1 notes.txt]"])
    assert.equal(mounted.question(), true, "the question still waits")
    assert.equal(mounted.questionAnswers.length, 0)

    mounted.type("next")
    mounted.elements().find((node) => node.properties.class === "question-collapsed")?.click()
    assert.equal(mounted.boxShown(), false)
    mounted.publishQuestionBlock(undefined)
    assert.equal(mounted.boxShown(), true)
    assert.equal(mounted.field(), box)
    assert.equal(mounted.text(), "next")
  } finally { mounted.dispose() }
})

test("a question that arrives in the middle of a message starts folded and leaves the keyboard in the box (PI-INTERACTION-312)", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.field().focus()
    mounted.type("meet at ")
    mounted.publishQuestionBlock(ONE_OF_TWO())
    assert.equal(mounted.question(), true)
    assert.equal(mounted.boxShown(), true)
    assert.equal(mounted.field().ownerDocument.activeElement, mounted.field())
    mounted.elements().find((node) => node.properties.class === "question-collapsed")?.click()
    assert.equal(mounted.boxShown(), false, "the person opens it when the message is done")

    mounted.publishQuestionBlock(undefined)
    mounted.field().blur()
    mounted.publishQuestionBlock(ONE_OF_TWO("away"))
    assert.equal(mounted.boxShown(), false, "a draft without the keyboard does not hide a question")
  } finally { mounted.dispose() }
})

test("the keyboard moves to the card with the box and comes back when the question settles", async () => {
  const mounted = mountComposerSubmission()
  const active = () => mounted.field().ownerDocument.activeElement
  try {
    mounted.key("ArrowLeft")
    mounted.field().focus()
    mounted.publishQuestionBlock(ONE_OF_TWO())
    assert.equal(active(), mounted.elements().find((node) => node.properties.class === "command-panel question-panel"))
    mounted.publishQuestionBlock(undefined)
    await mounted.settle()
    assert.equal(active(), mounted.field())

    mounted.field().blur()
    mounted.publishQuestionBlock(ONE_OF_TWO("next"))
    mounted.publishQuestionBlock(undefined)
    await mounted.settle()
    assert.equal(active(), null, "a card without the keyboard gives it to nobody")
  } finally { mounted.dispose() }
})

test("page keys act on the question while it covers the box, and on the box once it is folded (PI-INTERACTION-010)", async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  const active = () => mounted.field().ownerDocument.activeElement
  try {
    const own = mounted.questionField("Your own answer: Which file?")
    mounted.pressOutside("9", false)
    mounted.pressOutside("3", false)
    assert.equal(active(), own, "the last number is the own answer")
    own.blur()
    mounted.pressOutside("/", false)
    assert.equal(active(), own, "any other printable key starts the own answer")
    assert.equal(mounted.questionAnswers.length, 0)
    own.blur()
    mounted.pressOutside("2", false)
    await mounted.settle()
    assert.deepEqual(mounted.questionAnswers.map((sent) => sent.answers), [{ "Which file?": { kind: "choice", selections: [{ choiceId: "b" }], text: "b.ts" } }])

    mounted.publishQuestionBlock(ONE_OF_TWO("escape"))
    mounted.pressOutside("Escape", false)
    await mounted.settle()
    assert.deepEqual(mounted.questionSkips, ["escape"])

    mounted.publishQuestionBlock(ONE_OF_TWO("folded"))
    mounted.clickQuestion("Minimize question")
    mounted.pressOutside("1", false)
    assert.equal(active(), mounted.field())
    mounted.field().blur()
    mounted.pressOutside("Escape", false)
    await mounted.settle()
    assert.equal(mounted.questionAnswers.length, 1)
    assert.deepEqual(mounted.questionSkips, ["escape"])
  } finally { mounted.dispose() }
})

test("the number of the own answer makes its kept words the answer again", async () => {
  const [entry] = ONE_OF_TWO().questions
  const mounted = mountComposerSubmission({ question: { ...ONE_OF_TWO(), questions: [{ ...entry!, multiSelect: true }] } })
  try {
    mounted.typeQuestion("Your own answer: Which file?", "custom")
    mounted.clickQuestion("a.ts")
    mounted.pressOutside("3", false)
    mounted.clickQuestion("Answer")
    await mounted.settle()
    assert.deepEqual(mounted.questionAnswers.map((sent) => sent.answers), [{ "Which file?": { kind: "freeform", text: "custom" } }])
  } finally { mounted.dispose() }
})

for (const other of ["no question", "a question"]) test(`a card keeps its keyboard place through a switch to a session with ${other}`, async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  const label = "Your own answer: Which file?"
  const active = () => mounted.field().ownerDocument.activeElement
  const visit = async () => {
    mounted.openChat("other")
    if (other === "a question") mounted.publishQuestionBlock(ONE_OF_TWO("other"))
    await mounted.settle()
    mounted.openChat("chat")
    await mounted.settle()
  }
  const row = mounted.outside
  try {
    mounted.typeQuestion(label, "abc")
    mounted.questionField(label).focus()
    Object.assign(mounted.questionField(label), { selectionStart: 1, selectionEnd: 2 })
    await visit()
    assert.equal(active(), mounted.questionField(label), "the field had the keyboard at the switch")
    assert.deepEqual(mounted.questionField(label).properties.selection, [1, 2])

    row.focus()
    await visit()
    assert.equal(active(), mounted.questionField(label), "a click on a session row took it")

    row.properties.focusVisible = true
    row.focus()
    mounted.openChat("other")
    row.focus()
    mounted.openChat("chat")
    await mounted.settle()
    assert.equal(active(), row, "a person who moves through the sessions with the keyboard keeps it")
    assert.equal(mounted.questionAnswers.length, 0)
  } finally { row.blur(); mounted.dispose() }
})

test("a question keeps its words when the reading of a dropped session answers after its window, until a current reading replaces or settles it", async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  const label = "Your own answer: Which file?"
  const words = () => mounted.questionField(label).properties.value
  const returnTo = (block: FrontendQuestionBlock) => {
    mounted.openChat("other")
    mounted.returnToDropped()
    mounted.merged()
    mounted.publishQuestionBlock(block)
  }
  try {
    mounted.typeQuestion(label, "both")
    returnTo(ONE_OF_TWO())
    assert.equal(words(), "both")

    mounted.settleOutsideTranscript()
    mounted.publishQuestionBlock(ONE_OF_TWO())
    assert.equal(words(), "", "a settlement after the question was seen again retires the words")

    mounted.typeQuestion(label, "both")
    returnTo(ONE_OF_TWO("next"))
    mounted.publishQuestionBlock(ONE_OF_TWO())
    assert.equal(words(), "", "another question retires the words of the one before it")
  } finally { mounted.dispose() }
})

test("a notification tap opens a folded question once, also when the question arrives after the tap (PI-REMOTE-028)", async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  const returnTo = (tapped: boolean) => {
    mounted.openChat("other")
    mounted.returnToDropped()
    if (tapped) mounted.attend()
    mounted.merged()
    mounted.publishQuestionBlock(ONE_OF_TWO())
  }
  try {
    mounted.clickQuestion("Minimize question")
    returnTo(true)
    assert.equal(mounted.boxShown(), false, "the tap opens the question that arrives after it")

    mounted.clickQuestion("Minimize question")
    returnTo(false)
    assert.equal(mounted.boxShown(), true, "the tap before it does not open the question again")

    mounted.attend()
    assert.equal(mounted.boxShown(), false, "a new tap opens the question on screen")
  } finally { mounted.dispose() }
})

test("a returning card gives the keyboard to its last control, not to the open text field of a pick", async () => {
  const [entry] = ONE_OF_TWO().questions
  const mounted = mountComposerSubmission({ question: { ...ONE_OF_TWO(), questions: [
    { ...entry!, choices: [{ kind: "option", choiceId: "mix", label: "Mix", requiresText: true }, { kind: "freeform", label: "Other" }] },
    { ...entry!, question: "And then?" },
  ] } })
  const own = () => mounted.questionField("Your own answer: And then?")
  try {
    mounted.clickQuestion("Mix")
    await mounted.settle()
    assert.equal(own().ownerDocument.activeElement, mounted.questionField("Mix: Which file?"))
    own().focus()
    mounted.openChat("other")
    mounted.openChat("chat")
    await mounted.settle()
    assert.equal(own().ownerDocument.activeElement, own())
  } finally { mounted.dispose() }
})

test("numbers fill the first unanswered question, and stay in a question that takes several choices, also after a session switch", async () => {
  const choices = (...labels: string[]) => [...labels.map((label) => ({ kind: "option" as const, choiceId: label, label })), { kind: "freeform" as const, label: "Other" }]
  const mounted = mountComposerSubmission({ question: { kind: "question", toolUseId: "ask", timestamp: 1, questions: [
    { question: "Size?", multiSelect: false, choices: choices("Small", "Large") },
    { question: "Parts?", multiSelect: true, choices: choices("Lid", "Box") },
    { question: "Extras?", multiSelect: true, choices: choices("Tape", "Label") },
  ] } })
  const picked = () => mounted.elements().filter((node) => node.properties["aria-checked"] === true).map((node) => textContent(node))
  try {
    for (const key of ["2", "1"]) mounted.pressOutside(key, false)
    // A reload finds the focused question by this key.
    assert.ok(mounted.field().ownerDocument.activeElement?.dataset.inputFocus)
    mounted.openChat("other")
    mounted.openChat("chat")
    await mounted.settle()
    mounted.pressOutside("2", false)
    assert.deepEqual(picked(), ["Large", "Lid", "Box"])
    mounted.pressOutside("1", false)
    assert.deepEqual(picked(), ["Large", "Box"])
    assert.equal(mounted.questionAnswers.length, 0)
  } finally { mounted.dispose() }
})

for (const touch of [false, true]) test(`Return in an answer field ${touch ? "adds a line on a phone" : "sends with a real keyboard"} (PI-INTERACTION-058)`, async () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO(), touch })
  try {
    const label = "Your own answer: Which file?"
    mounted.typeQuestion(label, "both")
    const press = mounted.questionField(label).properties.onKeyDown
    let taken = false
    if (typeof press === "function") press({ key: "Enter", shiftKey: false, preventDefault() { taken = true } })
    assert.equal(taken, !touch)
    assert.equal(mounted.questionField(label).properties.enterkeyhint, touch ? "enter" : "send")
    assert.equal(mounted.questionAnswers.length, touch ? 0 : 1)
    if (touch) mounted.clickQuestion("Answer")
    assert.deepEqual(mounted.questionAnswers.map((sent) => sent.answers), [{ "Which file?": { kind: "freeform", text: "both" } }])
    await mounted.settle()
  } finally { mounted.dispose() }
})

test("words put into the covered box, and a command typed as the question arrives, bring the box back", () => {
  const mounted = mountComposerSubmission({ question: ONE_OF_TWO() })
  try {
    mounted.insertText("a selection")
    assert.equal(mounted.boxShown(), true)
    assert.equal(mounted.text(), "a selection")

    mounted.publishQuestionBlock(undefined)
    mounted.type("/")
    mounted.publishQuestionBlock(ONE_OF_TWO("later"))
    assert.equal(mounted.boxShown(), true, "the open command menu keeps the box")
    mounted.type("/model")
    mounted.type("/model fast")
    assert.equal(mounted.boxShown(), true, "the question does not take the box in the middle of a command")
  } finally { mounted.dispose() }
})
