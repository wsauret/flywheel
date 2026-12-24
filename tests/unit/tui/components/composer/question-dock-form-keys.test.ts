import { describe, expect, it, mock } from "bun:test"
import { createRoot } from "solid-js"

import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { createQuestionForm } from "../../../../../src/tui/components/composer/question-dock-form.js"

function singleQuestion(prompt: string, labels: string[], multi = false): QuestionBlock["questions"][number] {
  return {
    question: prompt,
    choices: [
      ...labels.map((label, index) => ({ kind: "option" as const, choiceId: `choice-${index + 1}`, label })),
      { kind: "freeform" as const, label: "Other" },
    ],
    multiSelect: multi,
  }
}

describe("question dock Escape and number keys", () => {
  it("keeps explicit and recommended answers when Escape skips a later question", () => {
    createRoot((dispose) => {
      const onAnswer = mock(() => {})
      const onCancel = mock(() => {})
      const review = singleQuestion("Review which?", ["None", "Objective"], true)
      const block: QuestionBlock = {
        kind: "question",
        toolUseId: "tool-question",
        questions: [
          singleQuestion("Option?", ["A", "B"]),
          { ...review, choices: review.choices.map((choice) => choice.kind === "option" && choice.label === "Objective" ? { ...choice, recommended: true } : choice) },
          singleQuestion("Filename?", ["one.txt", "two.txt"]),
        ],
        timestamp: 1,
      }
      const form = createQuestionForm({ question: () => block, onAnswer, onCancel })

      form.handleKey({ name: "return" })
      expect(form.tab()).toBe(1)
      form.handleKey({ name: "right" })
      expect(form.tab()).toBe(2)
      form.handleKey({ name: "escape" })

      expect(onAnswer).toHaveBeenCalledWith({
        "Option?": { kind: "choice", selections: [{ choiceId: "choice-1" }], text: "A" },
        "Review which?": { kind: "choice", selections: [{ choiceId: "choice-2" }], text: "Objective" },
      })
      expect(onCancel).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("cancels the call when Escape skips the only question, even with a pick", () => {
    createRoot((dispose) => {
      const onAnswer = mock(() => {})
      const onCancel = mock(() => {})
      const block: QuestionBlock = {
        kind: "question",
        toolUseId: "tool-question",
        questions: [singleQuestion("Features?", ["Dark mode", "Auto-save"], true)],
        timestamp: 1,
      }
      const form = createQuestionForm({ question: () => block, onAnswer, onCancel })

      form.handleKey({ name: "space" })
      form.handleKey({ name: "escape" })

      expect(onCancel).toHaveBeenCalledTimes(1)
      expect(onAnswer).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("adds a line to a text answer on Ctrl+J and sends both lines on Enter (PI-INTERACTION-245)", () => {
    createRoot((dispose) => {
      const onAnswer = mock(() => {})
      const block: QuestionBlock = { kind: "question", toolUseId: "tool-question", questions: [singleQuestion("Name?", ["A"])], timestamp: 1 }
      const form = createQuestionForm({ question: () => block, onAnswer, onCancel: () => {} })
      form.handleKey({ name: "down" })
      form.handlePaste("one")
      form.handleKey({ name: "linefeed", sequence: "\n" })
      form.handlePaste("two")
      form.handleKey({ name: "j", ctrl: true, sequence: "j" })
      form.handlePaste("three")
      expect(onAnswer).not.toHaveBeenCalled()
      form.handleKey({ name: "return" })
      expect(onAnswer).toHaveBeenCalledWith({ "Name?": { kind: "freeform", text: "one\ntwo\nthree" } })
      dispose()
    })
  })

  it("types a digit as text into an empty focused text option", () => {
    createRoot((dispose) => {
      const onAnswer = mock(() => {})
      const block: QuestionBlock = {
        kind: "question",
        toolUseId: "tool-question",
        questions: [{
          question: "Remote?",
          choices: [
            { kind: "option", choiceId: "choice-1", label: "Provide remote URL", requiresText: true },
            { kind: "option", choiceId: "choice-2", label: "Leave uncommitted" },
            { kind: "freeform", label: "Other" },
          ],
          multiSelect: false,
        }],
        timestamp: 1,
      }
      const form = createQuestionForm({ question: () => block, onAnswer, onCancel: mock(() => {}) })

      form.handleKey({ name: "2", sequence: "2", raw: "2" })

      expect(form.editorPresentation(0).value).toBe("2")
      expect(form.cursor()).toBe(0)
      expect(onAnswer).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("types a digit as text once the focused text option holds text", () => {
    createRoot((dispose) => {
      const onAnswer = mock(() => {})
      const block: QuestionBlock = {
        kind: "question",
        toolUseId: "tool-question",
        questions: [singleQuestion("Port?", ["Default"])],
        timestamp: 1,
      }
      const form = createQuestionForm({ question: () => block, onAnswer, onCancel: mock(() => {}) })

      form.handleKey({ name: "down" })
      for (const char of "p1") form.handleKey({ name: char, sequence: char, raw: char })

      expect(form.currentFreeform()).toBe("p1")
      expect(onAnswer).not.toHaveBeenCalled()
      dispose()
    })
  })
})
