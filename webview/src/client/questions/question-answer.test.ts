import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { questionRecordRows, type FrontendQuestionBlock } from "./question-answer.js"

const block = (answers: FrontendQuestionBlock["answers"], cancelled?: boolean): FrontendQuestionBlock => ({
  kind: "question",
  toolUseId: "tu1",
  timestamp: 0,
  questions: [
    { question: "Which approach?", header: "Approach", choices: [{ kind: "freeform", label: "Other" }], multiSelect: false },
    { question: "Keep the tests?", choices: [{ kind: "freeform", label: "Other" }], multiSelect: false },
  ],
  ...(answers === undefined ? {} : { answers }),
  ...(cancelled === undefined ? {} : { cancelled }),
})

describe("question record rows", () => {
  test("the title shows the actual question, even with a header", () => {
    assert.deepEqual(questionRecordRows(block({ "Which approach?": "A" })), [
      { id: "tu1#q0", question: 0, title: "Which approach?", detail: "A", answered: true, status: "completed", images: [] },
      { id: "tu1#q1", question: 1, title: "Keep the tests?", detail: "Skipped", answered: false, status: "completed", images: [] },
    ])
  })

  test("hides the generated Other prefix but preserves it in a selected label", () => {
    const answers = { "Which approach?": "Other: named", "Keep the tests?": "Other: Other: typed" }
    const rows = questionRecordRows({ ...block(answers), chosen: { "Which approach?": ["a"] } })
    assert.deepEqual(rows.map(row => row.detail), ["Other: named", "Other: typed"])
  })

  test("shows skipped questions without a tool error", () => {
    const rows = questionRecordRows(block(undefined, true))
    assert.deepEqual(rows.map((row) => [row.detail, row.status]), [["Skipped", "completed"], ["Skipped", "completed"]])
  })

  test("an answered row carries the images of the picked choices in pick order, and none for choices without one", () => {
    const image = (width: number) => ({ mediaType: "image/png", width, height: 100 })
    const rows = questionRecordRows({
      kind: "question", toolUseId: "tu2", timestamp: 0,
      questions: [{ question: "Which mockups?", multiSelect: true, choices: [
        { kind: "option", choiceId: "a", label: "A", image: image(1) },
        { kind: "option", choiceId: "b", label: "B", image: image(2) },
        { kind: "option", choiceId: "c", label: "C" },
        { kind: "option", choiceId: "d", label: "D", image: image(4) },
      ] }],
      answers: { "Which mockups?": "B, A, C" },
      chosen: { "Which mockups?": ["b", "a", "c"] },
    })
    assert.deepEqual(rows[0]?.images, [{ choiceId: "b", label: "B", image: image(2) }, { choiceId: "a", label: "A", image: image(1) }])
  })
})
