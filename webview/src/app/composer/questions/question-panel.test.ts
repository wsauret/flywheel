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

test("opening Other keeps the pick until the person types there", async () => {
  const mounted = fixture.mountQuestionPanel([COLOR_AND_FRUIT[0]!])
  try {
    assert.ok(!mounted.text().includes("Answer in your own words"))
    mounted.pick("Red")
    mounted.pick("Other")
    await mounted.settle()
    assert.equal(mounted.checked("Red"), true)
    assert.equal(mounted.checked("Other"), false)

    mounted.type("Other", "teal")
    assert.equal(mounted.checked("Red"), false)
    assert.equal(mounted.checked("Other"), true)
  } finally {
    mounted.dispose()
  }
})

test("a pick keeps the text typed into Other, which answers again only when Other reopens", async () => {
  const mounted = fixture.mountQuestionPanel(COLOR_AND_FRUIT)
  try {
    mounted.pick("Other")
    mounted.type("Other", "teal")
    mounted.pick("Red")
    assert.equal(mounted.checked("Red"), true)
    assert.equal(mounted.checked("Other"), false)
    assert.equal(mounted.undoCleared(), 0)
    mounted.settleWith("Skip")
    assert.equal(mounted.undoCleared(), 1, "a skip leaves nothing to undo (PI-INTERACTION-310)")
    assert.deepEqual(mounted.answers, [{ "Which color do you prefer?": { kind: "choice", selections: [{ choiceId: "red" }], text: "Red" } }], "the kept text does not replace the pick")

    mounted.pick("Other")
    await mounted.settle()
    assert.equal(mounted.field("Other").properties.value, "teal")
    assert.equal(mounted.checked("Red"), false)
    assert.equal(mounted.checked("Other"), true)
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
    const questions = [{ ...COLOR_AND_FRUIT[0]!, multiSelect }]
    const mounted = fixture.mountQuestionPanel(questions)
    try {
      const labels = ["Red", "Blue", "Other"]
      const original = labels.map((label) => ({ label, row: mounted.row(label), mark: mounted.mark(label).node }))
      const expectChecked = async (step: string, expected: readonly string[]) => {
        mounted.publish(structuredClone(questions))
        await mounted.settle()
        for (const { label, row, mark } of original) {
          assert.ok(mounted.row(label) === row, `${step} must keep the ${label} row`)
          assert.ok(mounted.mark(label).node === mark, `${step} must keep the ${label} mark`)
        }
        assert.deepEqual(labels.filter((label) => mounted.mark(label).checked), expected, `${step} must show its checks`)
        assert.deepEqual(labels.filter(mounted.checked), expected, `${step} must announce its checks`)
      }
      await expectChecked("an equal update", [])
      mounted.pick("Red")
      await expectChecked("a pick", ["Red"])
      mounted.pick("Blue")
      await expectChecked("a second pick", multiSelect ? ["Red", "Blue"] : ["Blue"])
      mounted.pick("Other")
      mounted.type("Other", "teal")
      await expectChecked("an Other answer", ["Other"])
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

test("a minimized panel of several questions counts them, and a notification tap expands it again", async () => {
  const mounted = fixture.mountQuestionPanel(COLOR_AND_FRUIT)
  try {
    assert.ok(mounted.text().includes("0 of 2 answered"))
    mounted.pick("Red")
    assert.ok(mounted.text().includes("1 of 2 answered"))
    mounted.minimize()
    assert.equal(mounted.collapsedStrip(), "1 of 2 answeredColor · Fruit")
    mounted.attend()
    await mounted.settle()
    assert.equal(mounted.collapsedStrip(), undefined)
    mounted.minimize()
    mounted.attend()
    await mounted.settle()
    assert.equal(mounted.collapsedStrip(), undefined)
  } finally {
    mounted.dispose()
  }
})

test("a minimized panel of one question names its header and its text", () => {
  const mounted = fixture.mountQuestionPanel([COLOR_AND_FRUIT[0]!])
  try {
    mounted.minimize()
    assert.equal(mounted.collapsedStrip(), "ColorWhich color do you prefer?")
  } finally {
    mounted.dispose()
  }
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
