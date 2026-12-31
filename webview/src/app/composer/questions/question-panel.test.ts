import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import type { QuestionImageQuery, QuestionImageResult } from "../../../../../src/protocol/session/question-protocol-types.js"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("question-panel-fixture.tsx", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  format: "esm",
  plugins: [{
    name: "question-panel-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]client-context\.ts$/ }, () => ({
        contents: "export function useClient() { return Reflect.get(globalThis, '__flywheelQuestionPanelTestClient') }",
        loader: "js",
      }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((candidate) => candidate.kind === "entry-point")
if (!output) throw new Error("Question panel fixture build produced no JavaScript")
const fixture: typeof import("./question-panel-fixture.js") =
  await importBuiltModule(output)

const OWN = "Your own answer"
const COLOR_AND_FRUIT: FrontendQuestionBlock["questions"] = [
  {
    question: "Which color do you prefer?", header: "Color", multiSelect: false,
    choices: [{ kind: "option", choiceId: "red", label: "Red" }, { kind: "option", choiceId: "blue", label: "Blue" }, { kind: "freeform", label: "Other" }],
  },
  {
    question: "Which fruit do you prefer?", header: "Fruit", multiSelect: false,
    choices: [{ kind: "option", choiceId: "apple", label: "Apple" }, { kind: "freeform", label: "Other" }],
  },
]

test("the own answer keeps the pick until the person types there", () => {
  const mounted = fixture.mountQuestionPanel(COLOR_AND_FRUIT)
  try {
    mounted.pick("Red")
    mounted.press(mounted.own())
    assert.equal(mounted.checked("Red"), true)
    assert.equal(mounted.mark(OWN).checked, false)

    mounted.type(OWN, "teal")
    assert.equal(mounted.checked("Red"), false)
    assert.equal(mounted.mark(OWN).checked, true)
  } finally {
    mounted.dispose()
  }
})

test("a pick keeps the person's own words, which answer again only when the person returns to them", () => {
  const mounted = fixture.mountQuestionPanel(COLOR_AND_FRUIT)
  try {
    const announced = () => mounted.field(OWN).properties["aria-description"]
    assert.equal(announced(), undefined)
    mounted.type(OWN, "teal")
    assert.equal(announced(), "Selected")
    mounted.pick("Red")
    assert.equal(announced(), "Not selected")
    assert.equal(mounted.checked("Red"), true)
    assert.equal(mounted.mark(OWN).checked, false)
    assert.equal(mounted.undoCleared(), 0)
    mounted.settleWith("Skip")
    assert.equal(mounted.undoCleared(), 1, "a skip leaves nothing to undo (PI-INTERACTION-310)")
    assert.deepEqual(mounted.answers, [{ "Which color do you prefer?": { kind: "choice", selections: [{ choiceId: "red" }], text: "Red" } }], "the kept text does not replace the pick")

    assert.equal(mounted.field(OWN).properties.value, "teal")
    mounted.press(mounted.own())
    assert.equal(announced(), "Selected")
    assert.equal(mounted.checked("Red"), false)
    assert.equal(mounted.mark(OWN).checked, true)
    mounted.pick("Apple")
    mounted.settleWith("Answer")
    assert.equal(mounted.undoCleared(), 2, "an answer leaves nothing to undo (PI-INTERACTION-310)")
    assert.deepEqual(mounted.answers.at(-1), {
      "Which color do you prefer?": { kind: "freeform", text: "teal" },
      "Which fruit do you prefer?": { kind: "choice", selections: [{ choiceId: "apple" }], text: "Apple" },
    })
  } finally {
    mounted.dispose()
  }
})

for (const multiSelect of [false, true]) {
  test(`a ${multiSelect ? "multi-select" : "single-select"} question keeps its rows and marks through equal updates and new picks`, async () => {
    const questions = [{ ...COLOR_AND_FRUIT[0]!, multiSelect }, COLOR_AND_FRUIT[1]!]
    const mounted = fixture.mountQuestionPanel(questions)
    try {
      const labels = ["Red", "Blue", OWN]
      const rowOf = (label: string) => label === OWN ? mounted.own() : mounted.row(label)
      const original = labels.map((label) => ({ label, row: rowOf(label), mark: mounted.mark(label).node }))
      const expectChecked = async (step: string, expected: readonly string[]) => {
        mounted.publish(structuredClone(questions))
        await mounted.settle()
        for (const { label, row, mark } of original) {
          assert.ok(rowOf(label) === row, `${step} must keep the ${label} row`)
          assert.ok(mounted.mark(label).node === mark, `${step} must keep the ${label} mark`)
        }
        assert.deepEqual(labels.filter((label) => mounted.mark(label).checked), expected, `${step} must show its checks`)
        assert.deepEqual(labels.filter((label) => label !== OWN && mounted.checked(label)), expected.filter((label) => label !== OWN), `${step} must announce its checks`)
      }
      await expectChecked("an equal update", [])
      mounted.pick("Red")
      await expectChecked("a pick", ["Red"])
      mounted.pick("Blue")
      await expectChecked("a second pick", multiSelect ? ["Red", "Blue"] : ["Blue"])
      mounted.type(OWN, "teal")
      await expectChecked("an own answer", [OWN])
    } finally {
      mounted.dispose()
    }
  })
}

test("a multi-select question opens with its recommended choices picked", () => {
  const mounted = fixture.mountQuestionPanel([{
    question: "Which sections do you want to review?", header: "Review", multiSelect: true,
    choices: [{ kind: "option", choiceId: "none", label: "None" }, { kind: "option", choiceId: "objective", label: "Objective", recommended: true }, { kind: "freeform", label: "Other" }],
  }])
  try {
    assert.ok(mounted.text().startsWith("Which sections do you want to review?"))
    assert.equal(mounted.checked("None"), false)
    assert.equal(mounted.checked("Objective"), true)
  } finally {
    mounted.dispose()
  }
})

for (const multiSelect of [false, true]) {
  test(`the shade of a ${multiSelect ? "multi-select" : "single-select"} question shows the person's choice in place of the recommended one`, () => {
    const mounted = fixture.mountQuestionPanel([{
      question: "Which color do you prefer?", header: "Color", multiSelect,
      choices: [{ kind: "option", choiceId: "red", label: "Red", recommended: true }, { kind: "option", choiceId: "blue", label: "Blue" }, { kind: "freeform", label: "Other" }],
    }, COLOR_AND_FRUIT[1]!])
    try {
      assert.deepEqual(mounted.shaded(), ["Red"])
      mounted.pick("Blue")
      assert.deepEqual(mounted.shaded(), multiSelect ? ["Red", "Blue"] : ["Blue"])
      if (multiSelect) mounted.pick("Red")
      assert.deepEqual(mounted.shaded(), ["Blue"])
      assert.ok(mounted.rowText(mounted.row("Red")).includes("Recommended"))
      mounted.type(OWN, "teal")
      assert.deepEqual(mounted.shaded(), [])
    } finally {
      mounted.dispose()
    }
  })
}

test("a text entry is a field that wraps and grows with what is typed", async () => {
  const mounted = fixture.mountQuestionPanel([{
    question: "How should it deploy?", header: "Deploy", multiSelect: false,
    choices: [{ kind: "option", choiceId: "custom", label: "Custom", requiresText: true }, { kind: "option", choiceId: "default", label: "Default" }, { kind: "freeform", label: "Other" }],
  }])
  try {
    mounted.pick("Custom")
    await mounted.settle()
    const field = mounted.field("Custom")
    assert.equal(field.tag, "textarea")
    Object.assign(field, { scrollHeight: 120, offsetHeight: 34, clientHeight: 32 })
    mounted.type("Custom", "a long answer ".repeat(20))
    assert.equal(field.style.height, "122px")
  } finally {
    mounted.dispose()
  }
})

test("a minimized panel of several questions counts them", () => {
  const mounted = fixture.mountQuestionPanel(COLOR_AND_FRUIT)
  try {
    assert.ok(mounted.text().includes("0 of 2 answered"))
    mounted.pick("Red")
    assert.ok(mounted.text().includes("1 of 2 answered"))
    mounted.minimize()
    assert.equal(mounted.collapsedStrip(), "1 of 2 answeredColor · Fruit")
  } finally {
    mounted.dispose()
  }
})

test("a folded panel of one question names it", () => {
  const mounted = fixture.mountQuestionPanel([COLOR_AND_FRUIT[0]!])
  try {
    mounted.minimize()
    assert.equal(mounted.collapsedStrip(), "Which color do you prefer?")
  } finally {
    mounted.dispose()
  }
})

test("one pick answers a single question, and a choice that needs text or a question that takes several waits for the send (PI-INTERACTION-313)", async () => {
  const color = COLOR_AND_FRUIT[0]!
  const single = fixture.mountQuestionPanel([color])
  try {
    single.pick("Blue")
    assert.deepEqual(single.answers, [{ [color.question]: { kind: "choice", selections: [{ choiceId: "blue" }], text: "Blue" } }])
  } finally {
    single.dispose()
  }
  const multiple = fixture.mountQuestionPanel([{ ...color, multiSelect: true }])
  try {
    multiple.settleWith("Answer")
    assert.deepEqual(multiple.answers, [], "nothing is picked yet")
    multiple.pick("Red")
    multiple.pick("Blue")
    assert.deepEqual(multiple.answers, [])
    multiple.settleWith("Answer")
    assert.deepEqual(multiple.answers, [{ [color.question]: { kind: "choice", selections: [{ choiceId: "red" }, { choiceId: "blue" }], text: "Red, Blue" } }])
  } finally {
    multiple.dispose()
  }
  const worded = fixture.mountQuestionPanel([{ ...color, choices: [{ kind: "option", choiceId: "mix", label: "Mix", requiresText: true }, { kind: "freeform", label: "Other" }] }])
  try {
    worded.pick("Mix")
    worded.settleWith("Answer")
    worded.type("Mix", "red and blue")
    assert.deepEqual(worded.answers, [])
    worded.settleWith("Answer")
    assert.deepEqual(worded.answers, [{ [color.question]: { kind: "choice", selections: [{ choiceId: "mix", text: "red and blue" }], text: "Mix: red and blue" } }])
  } finally {
    worded.dispose()
  }
})

test("the own answer row shows the label and placeholder that the agent gave, and its own words without them", () => {
  const color = COLOR_AND_FRUIT[0]!
  const rowOf = (choice: { label: string; placeholder?: string }, label: string) => {
    const mounted = fixture.mountQuestionPanel([{ ...color, choices: [color.choices[0]!, { kind: "freeform", ...choice }] }])
    try {
      return [mounted.rowText(mounted.own()), mounted.field(label).properties.placeholder]
    } finally {
      mounted.dispose()
    }
  }
  assert.deepEqual(rowOf({ label: "Other" }, OWN), ["2", "Type your own answer"])
  assert.deepEqual(rowOf({ label: "Another color", placeholder: "#RRGGBB" }, "Another color"), ["2Another color", "#RRGGBB"])
})

const MOCKUPS: FrontendQuestionBlock["questions"] = [{
  question: "Which mockup do you prefer?", header: "Mockup", multiSelect: false,
  choices: [
    { kind: "option", choiceId: "light", label: "Light", image: { mediaType: "image/png", width: 800, height: 600 } },
    { kind: "option", choiceId: "dark", label: "Dark" },
    { kind: "freeform", label: "Other" },
  ],
}]

/** Holds each image read until the test answers it. */
function heldImageReads() {
  const reads: { readonly query: QuestionImageQuery; readonly answer: (result: QuestionImageResult) => void }[] = []
  return {
    reads,
    read: (query: QuestionImageQuery) => new Promise<QuestionImageResult>((resolve) => { reads.push({ query, answer: resolve }) }),
  }
}

test("a choice's image holds its size before the bytes arrive, opens the viewer, and leaves the pick to the choice's row", async () => {
  const held = heldImageReads()
  const mounted = fixture.mountQuestionPanel(MOCKUPS, held.read)
  try {
    await mounted.settle()
    const box = mounted.preview("Light")
    assert.deepEqual(held.reads.map((read) => read.query), [{ type: "questionImage", sessionId: "chat", toolUseId: "question", question: 0, choiceId: "light" }])
    assert.deepEqual(box.properties.style, { "aspect-ratio": "800 / 600", "--question-image-width": "800px", "--question-image-ratio": `${800 / 600}` })
    assert.equal(box.children.some((node) => node.tag === "img"), false)
    assert.equal(box.properties["aria-disabled"], "true")

    held.reads[0]!.answer({ kind: "image", mediaType: "image/png", data: "AAAA" })
    await mounted.settle()
    assert.equal(mounted.preview("Light"), box, "the bytes fill the box that was already there")
    assert.equal(box.children.find((node) => node.tag === "img")?.properties.src, "data:image/png;base64,AAAA")
    assert.equal(box.properties["aria-label"], "View image: Light")

    mounted.press(box)
    await mounted.settle()
    const viewer = mounted.viewer()
    assert.equal(viewer?.label, "Light")
    assert.equal(viewer?.src, "data:image/png;base64,AAAA")
    assert.equal(mounted.checked("Light"), false, "looking at the image does not pick the choice")

    // Escape in the viewer bubbles through the dialog to the panel unless the
    // dialog stops it; the browser then cancels the dialog, which closes it.
    let stopped = false
    let prevented = false
    const escape = { key: "Escape", stopPropagation() { stopped = true }, preventDefault() { prevented = true } }
    const keyDown = (node: { properties: { [name: string]: unknown } }) => {
      const handler = node.properties.onKeyDown
      if (typeof handler === "function") handler(escape)
    }
    keyDown(viewer!.dialog)
    if (!stopped) keyDown(mounted.panel())
    assert.equal(prevented, false, "the browser still sends the dialog its cancel")
    const cancel = viewer!.dialog.properties.onCancel
    if (typeof cancel === "function") cancel({ preventDefault() {} })
    await mounted.settle()
    assert.equal(mounted.viewer(), undefined)
    assert.deepEqual(mounted.cancels, [], "closing the viewer leaves the question pending")
    assert.deepEqual(mounted.answers, [], "looking at the image sends nothing")
    mounted.pick("Light")
    assert.equal(mounted.checked("Light"), true)
    assert.throws(() => mounted.preview("Dark"), /No image of Dark/)
  } finally {
    mounted.dispose()
  }
})

test("a missing image stays an empty box that says so and opens no viewer", async () => {
  const held = heldImageReads()
  const mounted = fixture.mountQuestionPanel([{ ...MOCKUPS[0]!, image: { mediaType: "image/png", width: 400, height: 100 } }], held.read)
  try {
    await mounted.settle()
    assert.deepEqual(held.reads.map((read) => read.query.choiceId), [undefined, "light"])
    const question = mounted.preview("Mockup")
    assert.deepEqual(question.properties.style, { "aspect-ratio": "400 / 100", "--question-image-width": "400px", "--question-image-ratio": "4" })
    for (const read of held.reads) read.answer({ kind: "missing" })
    await mounted.settle()
    assert.equal(mounted.preview("Mockup"), question)
    assert.equal(question.children.some((node) => node.tag === "img"), false)
    assert.equal(question.properties["aria-label"], "Image unavailable: Mockup")
    mounted.press(question)
    mounted.press(mounted.preview("Light"))
    await mounted.settle()
    assert.equal(mounted.viewer(), undefined)
  } finally {
    mounted.dispose()
  }
})
