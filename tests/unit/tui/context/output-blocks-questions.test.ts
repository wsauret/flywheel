import { describe, it, expect } from "bun:test";
import { safeParse } from "../../../helpers/schema-assertions.js";
import { QuestionBlockSchema } from "../../../../src/protocol/transcript/transcript-protocol-schemas.js";
import type { QuestionBlock } from "../../../../src/infra/substrate/events/output-blocks";
import { adaptQuestionHistoryRows } from "../../../../src/tui/transcript/output-blocks/tools/question-history-format.js";

describe("QuestionBlockSchema", () => {
  it("validates headers, multiSelect and empty choices in a multi-question block", () => {
    const block: QuestionBlock = {
      kind: "question",
      toolUseId: "tool_q2",
      questions: [
        {
          question: "Which framework?",
          header: "Framework",
          choices: [
            { kind: "option", choiceId: "choice-1", label: "React", recommended: true },
            { kind: "option", choiceId: "choice-2", label: "Vue" },
            { kind: "freeform", label: "Other" },
          ],
          multiSelect: false,
        },
        {
          question: "Select features",
          header: "Features",
          choices: [
            { kind: "option", choiceId: "choice-1", label: "Dark mode" },
            { kind: "option", choiceId: "choice-2", label: "Auto-save" },
            { kind: "freeform", label: "Other" },
          ],
          multiSelect: true,
        },
        { question: "Anything else?", choices: [], multiSelect: false },
      ],
      answers: { "Which framework?": "React", "Select features": "Dark mode, Auto-save" },
      cancelled: false,
      timestamp: 2000,
    };
    expect(safeParse(QuestionBlockSchema, block)).toMatchObject({ success: true, data: block });
  });

  it("rejects missing required questions field", () => {
    const result = safeParse(QuestionBlockSchema, {
      kind: "question",
      toolUseId: "tool_q3",
      timestamp: 1000,
    });
    expect(result.success).toBe(false);
  });

  it("rejects question entry missing choices", () => {
    const result = safeParse(QuestionBlockSchema, {
      kind: "question",
      toolUseId: "tool_q4",
      questions: [{ question: "Pick one", multiSelect: false }],
      timestamp: 1000,
    });
    expect(result.success).toBe(false);
  });

  it("rejects missing required toolUseId field", () => {
    const result = safeParse(QuestionBlockSchema, {
      kind: "question",
      questions: [{ question: "Pick one", choices: [{ kind: "option", label: "A" }], multiSelect: false }],
      timestamp: 1000,
    });
    expect(result.success).toBe(false);
  });

});

describe("compact Q&A history rendering", () => {
  function entry(question: string, optionLabels: string[], header?: string): QuestionBlock["questions"][number] {
    return {
      question,
      ...(header !== undefined ? { header } : {}),
      choices: [
        ...optionLabels.map((label, index) => ({ kind: "option" as const, choiceId: `choice-${index + 1}`, label })),
        { kind: "freeform" as const, label: "Other" },
      ],
      multiSelect: false,
    }
  }

  it("keeps answered rows in order with the actual question and marks only skipped rows", () => {
    const firstQuestion = "Which framework?"
    const secondQuestion = "Which store?"
    const block: QuestionBlock = {
      kind: "question",
      toolUseId: "tool_mq",
      questions: [
        entry(firstQuestion, ["React"], "Framework"),
        entry(secondQuestion, ["SQLite"]),
        entry("Continue?", ["Yes"], "Scope"),
      ],
      answers: {
        [firstQuestion]: "React",
        [secondQuestion]: "SQLite",
      },
      timestamp: 1000,
    }

    const rows = adaptQuestionHistoryRows(block)

    expect(rows).toEqual([
      { name: firstQuestion, detail: "React", answered: true },
      { name: secondQuestion, detail: "SQLite", answered: true },
      { name: "Continue?", detail: "Skipped", answered: false },
    ])
  })

  it("shows a skip instead of a tool failure", () => {
    const block: QuestionBlock = {
      kind: "question",
      toolUseId: "tool_err",
      questions: [entry("Continue?", ["Yes"], "Scope")],
      cancelled: true,
      timestamp: 1000,
    }

    const rows = adaptQuestionHistoryRows(block)

    expect(rows[0]).toEqual({ name: "Continue?", detail: "Skipped", answered: false })
  })

  it("marks a pending question as unanswered without an error", () => {
    const block: QuestionBlock = {
      kind: "question",
      toolUseId: "tool_gap",
      questions: [entry("Continue?", ["Yes"], "Scope")],
      timestamp: 1000,
    }

    const rows = adaptQuestionHistoryRows(block)

    expect(rows[0]).toEqual({ name: "Continue?", detail: "No answer", answered: false })
  })

  it("keeps completed answers and marks skipped rows in a cancelled block", () => {
    const block: QuestionBlock = {
      kind: "question",
      toolUseId: "tool_partial",
      questions: [
        entry("First?", ["Yes"], "One"),
        entry("Second?", ["Yes"], "Two"),
      ],
      answers: { "First?": "Yes" },
      cancelled: true,
      timestamp: 1000,
    }

    const rows = adaptQuestionHistoryRows(block)

    expect(rows[0]).toEqual({ name: "First?", detail: "Yes", answered: true })
    expect(rows[1]).toEqual({ name: "Second?", detail: "Skipped", answered: false })
  })
})
