import { describe, expect, it, mock } from "bun:test"
import type { testRender } from "../../../../helpers/tui-render.js"
import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { cursorAt, frameRow, headedQuestion, question, renderQuestionDock, theme, twoQuestionBlock } from "./question-dock-fixture.js"

describe("QuestionDock collapse", () => {
  const dockRows = (result: Awaited<ReturnType<typeof testRender>>) => result.captureCharFrame().split("\n").filter((line) => line.startsWith("┃"))
  async function press(result: Awaited<ReturnType<typeof testRender>>, text: string) {
    const lines = result.captureCharFrame().split("\n")
    const y = lines.findIndex((line) => line.includes(text))
    const x = lines[y]?.indexOf(text) ?? -1
    expect(x).toBeGreaterThanOrEqual(0)
    await result.mockMouse.pressDown(x, y)
    await result.mockMouse.release(x, y)
    await result.renderOnce()
    await result.renderOnce()
  }

  it("folds to one row with Ctrl+T and reopens on Enter with the picks, text, and caret kept", async () => {
    const { result, input, onAnswer } = await renderQuestionDock({ docked: true })
    try {
      input.input({ name: "down" })
      for (const char of "Amber") input.input({ name: char.toLowerCase(), sequence: char, raw: char })
      input.input({ name: "left" })
      await result.renderOnce()
      expect(cursorAt(result)).toEndWith("2  Ambe")
      const open = result.captureCharFrame()
      expect(frameRow(result, "▾")).toContain("▾ Choose a color")
      expect(frameRow(result, "▾").trimEnd()).toEndWith("ctrl+t hide")

      expect(input.input({ name: "t", ctrl: true })).toBe(true)
      await result.renderOnce()
      await result.renderOnce()
      expect(dockRows(result)).toHaveLength(1)
      expect(dockRows(result)[0]).toContain("▸ Choose a color")
      expect(dockRows(result)[0]?.trimEnd()).toEndWith("ctrl+t")
      expect(result.captureCharFrame()).not.toContain("Amber")
      expect(result.renderer.getCursorState().visible).toBe(false)

      // The hidden form takes no answer keys, pastes, or view keys.
      for (const key of [{ name: "x", sequence: "x", raw: "x" }, { name: "1" }, { name: "space" }, { name: "up" }, { name: "v" }]) expect(input.input(key)).toBe(false)
      input.paste(" pasted")
      await result.renderOnce()
      expect(onAnswer).not.toHaveBeenCalled()

      expect(input.input({ name: "return" })).toBe(true)
      await result.renderOnce()
      await result.renderOnce()
      expect(result.captureCharFrame()).toBe(open)
      expect(cursorAt(result)).toEndWith("2  Ambe")
      expect(onAnswer).not.toHaveBeenCalled()

      // Enter on the reopened form acts on it again.
      input.input({ name: "return" })
      expect(onAnswer).toHaveBeenCalledWith({ "Choose a color": { kind: "freeform", text: "Amber" } })
    } finally {
      result.renderer.destroy()
    }
  })

  it("leaves the shell's keys alone while folded, and Escape still skips", async () => {
    const { result, input, onCancel } = await renderQuestionDock()
    try {
      input.input({ name: "t", ctrl: true })
      for (const key of [{ name: "pageup" }, { name: "f", ctrl: true }, { name: "tab" }, { name: "2", ctrl: true }]) expect(input.input(key)).toBe(false)
      expect(input.input({ name: "escape" })).toBe(true)
      expect(onCancel).toHaveBeenCalledTimes(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("folds and reopens from a click on its header row, and keeps the scroll place of a tall question", async () => {
    const patch = Array.from({ length: 60 }, (_, index) => `-removed line ${index}`).join("\n")
    const block = headedQuestion("Patch", `Apply?\n\n\`\`\`diff\n${patch}\n\`\`\``)
    const { result, setQuestion } = await renderQuestionDock({ docked: true, question: block })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("1  Red")
      for (let i = 0; i < 10; i++) await result.mockMouse.scroll(5, 10, "up")
      await result.renderOnce()
      const open = result.captureCharFrame()
      expect(open).not.toContain("1  Red")
      expect(open).not.toContain("Patch")

      await press(result, "▾")
      setQuestion(structuredClone(block))
      await result.renderOnce()
      expect(dockRows(result)).toHaveLength(1)
      expect(dockRows(result)[0]).toContain("Apply? ")
      expect(result.captureCharFrame()).toContain("Transcript")
      const lines = result.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("Apply?"))
      await result.mockMouse.moveTo(lines[y]!.indexOf("Apply?"), y)
      await result.renderOnce()
      const hovered = result.captureSpans().lines[y]?.spans.find((span) => span.text.includes("Apply?"))
      expect(hovered?.bg.equals(theme.backgroundElement)).toBe(true)

      await press(result, "Apply?")
      await result.renderOnce()
      expect(result.captureCharFrame()).toBe(open)
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows the single question without a separate tab label", async () => {
    const wide = await renderQuestionDock({ question: headedQuestion("Deploy", "When should we deploy?") })
    try {
      wide.input.input({ name: "t", ctrl: true })
      await wide.result.renderOnce()
      expect(frameRow(wide.result, "▸")).toContain("▸ When should we deploy?")
    } finally {
      wide.result.renderer.destroy()
    }

    // A 36-column terminal: the shell still lays out 40 columns.
    const phone = await renderQuestionDock({ width: 40, terminalWidth: 36, question: headedQuestion("Deploy", "When should we deploy?") })
    try {
      expect(frameRow(phone.result, "▾").trimEnd()).toMatch(/▾ When should we deploy\? +ctrl\+t$/)
      phone.input.input({ name: "t", ctrl: true })
      await phone.result.renderOnce()
      await phone.result.renderOnce()
      expect(frameRow(phone.result, "▸").trimEnd()).toMatch(/▸ When should we deploy\? +ctrl\+t$/)
    } finally {
      phone.result.renderer.destroy()
    }
  })

  it("gives spare rows back to the transcript when a narrow folded panel reopens at a wider size", async () => {
    const long: QuestionBlock = { ...question, questions: [{
      question: "When should we deploy?",
      choices: [
        { kind: "option", label: "Tonight", choiceId: "a", description: "The lowest traffic is after the nightly report, but nobody is on call for another two hours." },
        { kind: "option", label: "Tomorrow", choiceId: "b", description: "Support can monitor the release during business hours and help customers through checkout." },
        { kind: "freeform", label: "Other" },
      ],
      multiSelect: false,
    }] }
    const { result, input } = await renderQuestionDock({ docked: true, question: long, width: 36 })
    try {
      result.resize(36, 14)
      await result.flush()
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      result.resize(102, 32)
      await result.flush()
      expect(dockRows(result)).toHaveLength(1)
      input.input({ name: "return" })
      await result.flush()
      expect(dockRows(result).at(-2)).toContain("esc skip")
    } finally {
      result.renderer.destroy()
    }
  })

  it("cuts a long folded question to the phone width and keeps its key hint", async () => {
    const { result, input } = await renderQuestionDock({ width: 40, terminalWidth: 36, question: headedQuestion("Deploy", "When should we deploy the checkout update to every region?") })
    try {
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      await result.renderOnce()
      const row = frameRow(result, "▸").trimEnd()
      expect(row).toMatch(/▸ When should we deploy.*… ctrl\+t$/)
      expect(row).not.toContain("Deploy ·")
    } finally {
      result.renderer.destroy()
    }
  })

  it("counts questions and previews the first on the folded row", async () => {
    const block: QuestionBlock = { ...twoQuestionBlock, questions: [{ ...twoQuestionBlock.questions[0]!, header: "Color" }, twoQuestionBlock.questions[1]!] }
    const { result, input } = await renderQuestionDock({ question: block })
    try {
      input.input({ name: "1" })
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      expect(frameRow(result, "▸")).toContain("▸ 2 questions · Choose a color")
      input.input({ name: "return" })
      await result.renderOnce()
      expect(frameRow(result, "▾")).toContain("● Color  ● Q2")
      // The reopened form is still on the second question.
      expect(result.captureCharFrame()).toContain("Continue?")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the active title when several question names cannot fit on a phone", async () => {
    const block = { ...question, questions: ["Environment", "Storage", "Retention", "History", "Privacy"].map(header => ({
      ...question.questions[0]!, header, question: `Choose the ${header.toLowerCase()} setting.`,
    })) }
    const { result, input } = await renderQuestionDock({ question: block, terminalWidth: 36 })
    try {
      for (let i = 0; i < 4; i++) input.input({ name: "1" })
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      expect(frameRow(result, "▸")).toContain("5 questions")
      input.input({ name: "return" })
      await result.renderOnce()
      expect(frameRow(result, "▾")).toContain("5/5 Privacy")
      expect(result.captureCharFrame()).toContain("Choose the privacy setting.")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the other chats that need the person on the folded row as their own control", async () => {
    const onOpenSessions = mock(() => {})
    const { result, input, setNeedsYouCount } = await renderQuestionDock({ width: 40, terminalWidth: 36, onOpenSessions })
    try {
      setNeedsYouCount(2)
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      await result.renderOnce()
      const row = frameRow(result, "▸")
      expect(row).toContain("▸ Choose a color")
      expect(row.trimEnd()).toEndWith("2 need you")
      await press(result, "2 need you")
      expect(onOpenSessions).toHaveBeenCalledTimes(1)
      expect(frameRow(result, "▸")).toContain("▸ Choose a color")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps each chat's fold across tab switches and opens a different question unfolded", async () => {
    const { result, input, setQuestion, setSessionId } = await renderQuestionDock()
    const other: QuestionBlock = { ...question, toolUseId: "tool-other", questions: [{ ...question.questions[0]!, question: "Pick a size" }] }
    try {
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      expect(frameRow(result, "▸")).toContain("Choose a color")

      setSessionId("session-b")
      setQuestion(other)
      await result.renderOnce()
      await result.renderOnce()
      expect(frameRow(result, "Pick a size")).not.toContain("▸")
      expect(result.captureCharFrame()).toContain("1  Red")

      setSessionId("session-a")
      setQuestion(question)
      await result.renderOnce()
      expect(frameRow(result, "▸")).toContain("Choose a color")
      expect(result.captureCharFrame()).not.toContain("1  Red")
    } finally {
      result.renderer.destroy()
    }
  })

  it("remounts a folded question as its one row on the first frame", async () => {
    const draftCache = createDraftCache()
    const first = await renderQuestionDock({ draftCache })
    first.input.input({ name: "down" })
    first.input.input({ name: "t", ctrl: true })
    first.result.renderer.destroy()
    expect(draftCache.questions.get("session-a", question.toolUseId)?.collapsed).toBe(true)

    const second = await renderQuestionDock({ draftCache, docked: true, firstFrame: true })
    try {
      expect(dockRows(second.result)).toHaveLength(1)
      expect(dockRows(second.result)[0]).toContain("▸ Choose a color")
      second.input.input({ name: "return" })
      for (let frame = 0; frame < 3; frame++) await second.result.renderOnce()
      expect(second.result.captureCharFrame()).toContain("1  Red")
      expect(cursorAt(second.result)).toEndWith("2  ")
    } finally {
      second.result.renderer.destroy()
    }
  })
})
