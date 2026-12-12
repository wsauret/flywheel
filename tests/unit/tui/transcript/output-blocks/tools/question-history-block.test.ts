import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createComponent } from "solid-js/web"
import type { QuestionBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { questionImageReads, type QuestionImageAddress, type QuestionImageReads } from "../../../../../../src/protocol/client/chat/questions/question-images.js"
import { twoColorPng } from "../../../../../helpers/image.js"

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

async function renderQuestionHistory(block: QuestionBlock, width = 100, images?: { sessionId: string; reads: QuestionImageReads }): Promise<string> {
  const [{ QuestionHistoryBlock }, { ThemeProvider }, { TickPoolProvider }, { BlockDisclosureProvider, createBlockDisclosureChannel }, { QuestionImagesProvider }] = await Promise.all([
    import("../../../../../../src/tui/transcript/output-blocks/tools/question-history-block.js"),
    import("../../../../../../src/tui/context/theme.js"),
    import("../../../../../../src/tui/context/tick-pool-context.js"),
    import("../../../../../../src/tui/context/transcript/block-disclosure.js"),
    import("../../../../../../src/tui/context/attachment-images.js"),
  ])

  const result = await testRender(
    () =>
      createComponent(BlockDisclosureProvider, {
        value: createBlockDisclosureChannel(),
        get children() {
          return createComponent(TickPoolProvider, {
            get children() {
              return createComponent(ThemeProvider, {
                mode: "dark",
                get children() {
                  return images
                    ? createComponent(QuestionImagesProvider, {
                      value: images.reads,
                      get children() { return createComponent(QuestionHistoryBlock, { block, sessionId: images.sessionId }) },
                    })
                    : createComponent(QuestionHistoryBlock, { block })
                },
              })
            },
          })
        },
      }),
    { width, height: images ? 30 : 14 },
  )

  try {
    await result.renderOnce()
    // Multi-line rows need a second pass: the first layout measures the list
    // width, the second re-lays-out rows whose content grew taller.
    await result.renderOnce()
    if (images) {
      // The image read settles, then the preview decodes its bytes and lays out.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await result.renderOnce()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await result.renderOnce()
      await result.renderOnce()
    }
    return result.captureCharFrame()
  } finally {
    result.renderer.destroy()
  }
}

describe("QuestionHistoryBlock", () => {
  it("renders an Ask User heading with one railed row per answered question", async () => {
    const frame = await renderQuestionHistory({
      kind: "question",
      toolUseId: "tool_mq",
      questions: [
        entry("Which store should hold the cache?", ["SQLite", "Memory"], "Store scope"),
        entry("Which unit source should we use?", ["Mart", "History"], "Unit source"),
      ],
      answers: {
        "Which store should hold the cache?": "SQLite",
        "Which unit source should we use?": "Mart",
      },
      timestamp: 1000,
    })

    expect(frame).toContain("Ask User")
    expect(frame).toContain("├ Store scope SQLite")
    expect(frame).toContain("└ Unit source Mart")
  })

  it("wraps a long freeform answer in full under the rail", async () => {
    const question = "What should we do when the border cannot be represented exactly?"
    const answer = "Use a normal border until OpenTUI exposes per-edge border width controls, then revisit the thickening behavior."
    const frame = await renderQuestionHistory({
      kind: "question",
      toolUseId: "tool_freeform",
      questions: [entry(question, ["Skip thickening"], "Border")],
      answers: { [question]: `Other: ${answer}` },
      timestamp: 1000,
    }, 60)

    const flat = frame.split("\n").map((line) => line.trim()).join(" ").replace(/\s+/g, " ")
    expect(frame).toContain("└ Border Other: Use a normal border")
    expect(flat).toContain("then revisit the thickening behavior.")
    expect(frame).not.toContain("…")
  })

  it("renders a cancelled unanswered question with the Cancelled marker", async () => {
    const frame = await renderQuestionHistory({
      kind: "question",
      toolUseId: "tool_err",
      questions: [entry("Continue?", ["Yes"], "Scope")],
      cancelled: true,
      timestamp: 1000,
    })

    expect(frame).toContain("└ Scope Cancelled")
  })

  it("shows the image of the chosen choice only, with the rail running beside it to the next question", async () => {
    const image = { mediaType: "image/png", width: 32, height: 16 }
    const question = "Which mockup?"
    const asked: QuestionImageAddress[] = []
    const query = async ({ type: _type, ...address }: QuestionImageAddress & { type: "questionImage" }) => {
      asked.push(address)
      return { kind: "image" as const, mediaType: "image/png", data: twoColorPng(32, 16) }
    }
    const frame = await renderQuestionHistory({
      kind: "question",
      toolUseId: "tool_mockups",
      questions: [{
        question,
        header: "Mockup",
        image,
        choices: [
          { kind: "option", choiceId: "mockup-a", label: "Mockup A", image },
          { kind: "option", choiceId: "mockup-b", label: "Mockup B", image },
          { kind: "freeform", label: "Other" },
        ],
        multiSelect: false,
      }, entry("Ship it?", ["Yes"], "Ship")],
      answers: { [question]: "Mockup B", "Ship it?": "Yes" },
      chosen: { [question]: ["mockup-b"], "Ship it?": ["choice-1"] },
      timestamp: 1000,
    }, 100, {
      sessionId: "session-a",
      reads: questionImageReads({ query, onLane: (listener) => { listener(1); return () => {} } }),
    })

    expect(asked).toEqual([{ sessionId: "session-a", toolUseId: "tool_mockups", question: 0, choiceId: "mockup-b" }])
    const lines = frame.split("\n")
    const answer = lines.findIndex((line) => line.includes("├ Mockup Mockup B"))
    const next = lines.findIndex((line) => line.includes("└ Ship Yes"))
    expect(answer).toBeGreaterThanOrEqual(0)
    expect(next).toBeGreaterThan(answer + 1)
    expect(lines[answer + 1]).toContain("\u2588")
    const rail = lines[answer]?.indexOf("├") ?? -1
    for (const line of lines.slice(answer + 1, next)) expect(line[rail]).toBe("│")
  })
})
