/** @jsxImportSource @opentui/solid */

import { describe, expect, it, mock } from "bun:test"
import { createSignal, For, Show } from "solid-js"
import { testRender } from "../../../../helpers/tui-render.js"
import { createTextAttributes, TextRenderable, type Renderable } from "@opentui/core"

import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { QuestionInputProvider } from "../../../../../src/tui/shell/question/question-input.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { QuestionDock } from "../../../../../src/tui/shell/question/question-dock.js"
import { cursorAt, frameRow, headedQuestion, question, renderQuestionDock, theme, twoQuestionBlock } from "./question-dock-fixture.js"

const textQuestion: QuestionBlock = {
  ...question,
  questions: [{
    question: "Describe the change",
    choices: [
      { kind: "option", choiceId: "revise", label: "Revise", description: "Name the revision", recommended: true, requiresText: true },
      { kind: "freeform", label: "Other" },
    ],
    multiSelect: false,
  }],
}

describe("QuestionDock", () => {
  it("names the other chats that need the person at the right end of the hint row, and a click opens Sessions", async () => {
    const onOpenSessions = mock(() => {})
    const { result, setNeedsYouCount } = await renderQuestionDock({ onOpenSessions })
    try {
      const hintRow = () => result.captureCharFrame().split("\n").find((line) => line.includes("esc skip")) ?? ""
      const alone = hintRow()
      expect(result.captureCharFrame()).not.toContain("need you")

      setNeedsYouCount(2)
      await result.renderOnce()
      const row = hintRow()
      expect(row.trimEnd()).toEndWith("2 need you")
      expect(row.slice(0, row.indexOf("esc skip"))).toBe(alone.slice(0, alone.indexOf("esc skip")))
      const label = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("2 need you"))
      expect(label?.fg.equals(theme.warning)).toBe(true)

      const lines = result.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("2 need you"))
      const x = lines[y]?.indexOf("2 need you") ?? -1
      await result.mockMouse.pressDown(x, y)
      await result.mockMouse.release(x, y)
      expect(onOpenSessions).toHaveBeenCalledTimes(1)

      setNeedsYouCount(0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("need you")
      expect(hintRow()).toBe(alone)
    } finally {
      result.renderer.destroy()
    }
  })

  it("retains choice renderables and continues an unsent draft after an equal question reread", async () => {
    const { result, input, setQuestion } = await renderQuestionDock({ question: textQuestion })
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    try {
      const choices = descendants(result.renderer.root).filter(node => node instanceof TextRenderable && /Revise|Type your own answer/.test(node.plainText))
      expect(choices.length).toBe(2)
      input.paste("draft")
      await result.renderOnce()
      setQuestion(structuredClone(textQuestion))
      await result.renderOnce()
      expect(choices.every(row => descendants(result.renderer.root).includes(row))).toBe(true)
      expect(result.captureCharFrame()).toContain("draft")
      input.paste(" continued")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("draft continued")
      input.input({ name: "left" })
      input.input({ name: "t", ctrl: true })
      setQuestion(structuredClone(textQuestion))
      await result.renderOnce()
      expect(frameRow(result, "\u25B8")).toContain("Describe the change")
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      await result.renderOnce()
      expect(cursorAt(result)).toEndWith("draft continue")
    } finally { result.renderer.destroy() }
  })

  it("keeps the choices in the frame when the question is taller than the frame", async () => {
    const patch = Array.from({ length: 60 }, (_, index) => `-removed line ${index}`).join("\n")
    const { result } = await renderQuestionDock({ question: { ...question, questions: [{ ...question.questions[0]!, question: `Apply?\n\n\`\`\`diff\n${patch}\n\`\`\`` }] } })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("1  Red")
      expect(frame).toContain("esc skip")
    } finally {
      result.renderer.destroy()
    }
  })

  it("restores an own answer after the question dock remounts", async () => {
    const draftCache = createDraftCache()
    const first = await renderQuestionDock({ draftCache })

    first.input.input({ name: "down" })
    for (const character of "Amber") first.input.input({ name: character.toLowerCase(), sequence: character, raw: character })
    await first.result.renderOnce()
    first.result.renderer.destroy()

    const second = await renderQuestionDock({ draftCache })
    try {
      expect(second.result.captureCharFrame()).toContain("2  Amber")
    } finally {
      second.result.renderer.destroy()
    }
  })

  it("shows a sending state while a final answer is in flight", async () => {
    const response = Promise.withResolvers<boolean>()
    const { result, input } = await renderQuestionDock({ onAnswer: mock(() => response.promise) })
    try {
      input.input({ name: "1" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Sending response...")
      expect(result.captureCharFrame()).not.toContain("esc skip")
      response.resolve(false)
      await response.promise
      await Promise.resolve()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("esc skip")
    } finally {
      result.renderer.destroy()
    }
  })

  it("validates the own answer inline and tracks the caret as the person corrects the draft", async () => {
    const { result, input } = await renderQuestionDock()

    try {
      const initialFrame = result.captureCharFrame()
      expect(initialFrame).toContain("Choose a color")
      const red = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("Red"))
      expect(red?.bg.equals(theme.backgroundElement)).toBe(true)
      expect((red?.attributes ?? 0) & createTextAttributes({ bold: true })).not.toBe(0)
      expect(initialFrame).toContain("2  Type your own answer")
      expect(initialFrame).toContain("enter or 1-2 select")

      input.input({ name: "down" })
      input.input({ name: "return" })
      await result.renderOnce()

      const invalidFrame = result.captureCharFrame()
      expect(cursorAt(result)).toEndWith("2  ")
      expect(invalidFrame).toContain("Enter a response")
      expect(invalidFrame).toContain("shift+enter newline · enter submit")
      expect(invalidFrame).not.toContain("enter or 1-2 select")

      for (const char of "abc") input.input({ name: char, sequence: char, raw: char })
      await result.renderOnce()

      expect(result.captureCharFrame()).toContain("2  abc")
      expect(cursorAt(result)).toEndWith("2  abc")

      input.input({ name: "left" })
      await result.renderOnce()

      // The cursor covers the letter it inserts before and adds no cell.
      expect(result.captureCharFrame()).toContain("2  abc")
      expect(cursorAt(result)).toEndWith("2  ab")

      input.input({ name: "up" })
      await result.renderOnce()

      expect(result.renderer.getCursorState().visible).toBe(false)
    } finally {
      result.renderer.destroy()
    }
  })

  it("puts typed text after the title, the description under it, and Recommended at the row's end", async () => {
    const { result, input } = await renderQuestionDock({ question: textQuestion })
    try {
      expect(cursorAt(result)).toEndWith("1  Revise ")
      const titled = result.captureCharFrame().split("\n")
      const title = titled.findIndex((line) => line.includes("1  Revise"))
      expect(titled[title]?.trimEnd()).toEndWith("Recommended")
      expect(titled[title + 1]?.indexOf("Name the revision")).toBe(titled[title]?.indexOf("Revise"))
      expect(titled[title + 2]).toMatch(/^┃ +─+ *$/)
      expect(titled[title + 3]).toContain("2  Type your own answer")

      input.input({ name: "return" })
      input.input({ name: "return" })
      await result.renderOnce()

      const lines = result.captureCharFrame().split("\n")
      const message = lines.findIndex((line) => line.includes("Enter a response"))
      const choice = lines.findIndex((line) => line.includes("1  Revise"))
      expect(choice).toBeGreaterThanOrEqual(0)
      expect(message).toBeGreaterThan(choice)
      expect(message).toBeLessThan(lines.findIndex((line) => line.includes("2  Type your own answer")))
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the recommended choice shaded, but weaker than the choice under the cursor", async () => {
    const { result, input } = await renderQuestionDock({ question: textQuestion })
    const ground = (text: string) => {
      const span = result.captureSpans().lines.flatMap((line) => line.spans).find((candidate) => candidate.text.includes(text))
      if (!span) throw new Error(`No ${text} span`)
      return span.bg
    }
    try {
      expect(ground("Revise").equals(theme.backgroundElement)).toBe(true)

      input.input({ name: "down" })
      await result.renderOnce()
      expect(ground("Type your own answer").equals(theme.backgroundElement)).toBe(true)
      expect(ground("Revise").equals(theme.backgroundElement)).toBe(false)
      expect(ground("Revise").equals(ground("Describe the change"))).toBe(false)
    } finally {
      result.renderer.destroy()
    }
  })

  it("moves Recommended under the title when the row leaves typed text no room", async () => {
    const { result } = await renderQuestionDock({ width: 29, question: textQuestion })
    try {
      const lines = result.captureCharFrame().split("\n")
      const first = lines.findIndex(line => line.includes("Revise"))
      const column = lines[first]!.indexOf("Revise")
      expect(lines.slice(first, first + 3).map(line => line.slice(column).trimEnd())).toEqual(["Revise", "Recommended", "Name the revision"])
      expect(cursorAt(result)).toEndWith("Revise ")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the selected single-choice glyph when focus moves", async () => {
    const { result, input } = await renderQuestionDock({ question: twoQuestionBlock })
    try {
      input.input({ name: "1" })
      input.input({ name: "left" })
      input.input({ name: "down" })
      await result.renderOnce()

      const frame = result.captureCharFrame()
      expect(frame).toContain("1  ● Red")
      expect(frame).toContain("2  ○ Type your own answer")
    } finally {
      result.renderer.destroy()
    }
  })

  it("wraps the complete pasted Other draft and settles the dock height", async () => {
    const { result, input, onAnswer } = await renderQuestionDock({ width: 80, docked: true })
    const answer = "This answer must remain fully visible through the final words. ".repeat(5) + "End."

    try {
      for (let frame = 0; frame < 6; frame++) await result.renderOnce()
      input.input({ name: "down" })
      input.paste(answer)
      for (let frame = 0; frame < 6; frame++) await result.renderOnce()

      const frame = result.captureCharFrame()
      expect(frame).toContain("This answer must remain")
      expect(frame).toContain("End.")
      for (let nextFrame = 0; nextFrame < 6; nextFrame++) {
        await result.renderOnce()
        expect(result.captureCharFrame()).toBe(frame)
      }
      input.input({ name: "return" })
      expect(onAnswer).toHaveBeenCalledWith({ "Choose a color": { kind: "freeform", text: answer } })
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the first Other character visible when the label fills the row", async () => {
    const { result, input } = await renderQuestionDock({ width: 18 })

    try {
      input.input({ name: "down" })
      for (const char of "abc") input.input({ name: char, sequence: char, raw: char })
      await result.renderOnce()

      expect(result.captureCharFrame()).toContain("abc")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the terminal cursor on the visible caret line of a tall answer", async () => {
    const { result, input } = await renderQuestionDock({ docked: true })

    try {
      input.input({ name: "down" })
      input.paste(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"))
      for (let frame = 0; frame < 6; frame++) await result.renderOnce()

      expect(cursorAt(result)).toEndWith("line 29")
      expect(result.renderer.getCursorState().color.equals(theme.primary)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("hides the terminal cursor while an overlay covers the dock", async () => {
    const [captureFocus, setCaptureFocus] = createSignal(true)
    const { result, input } = await renderQuestionDock({ captureFocus })

    try {
      input.input({ name: "down" })
      await result.renderOnce()
      expect(result.renderer.getCursorState().visible).toBe(true)

      setCaptureFocus(false)
      await result.renderOnce()
      expect(result.renderer.getCursorState().visible).toBe(false)

      setCaptureFocus(true)
      await result.renderOnce()
      expect(cursorAt(result)).toEndWith("2  ")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders Shift+Enter as a new editable row", async () => {
    const onAnswer = mock(() => {})
    const { result, input } = await renderQuestionDock({ width: 42, onAnswer })

    try {
      input.input({ name: "down" })
      for (const char of "first") input.input({ name: char, sequence: char, raw: char })
      input.input({ name: "return", shift: true })
      for (const char of "second") input.input({ name: char, sequence: char, raw: char })
      await result.renderOnce()

      const lines = result.captureCharFrame().split("\n")
      const firstRow = lines.findIndex((line) => line.includes("first"))
      const secondRow = lines.findIndex((line) => line.includes("second"))
      expect(firstRow).toBeGreaterThanOrEqual(0)
      expect(secondRow).toBe(firstRow + 1)
      expect(lines[secondRow]!.indexOf("second")).toBe(lines[firstRow]!.indexOf("first"))

      input.input({ name: "return" })
      expect(onAnswer).toHaveBeenCalledWith({
        "Choose a color": { kind: "freeform", text: "first\nsecond" },
      })
    } finally {
      result.renderer.destroy()
    }
  })

  it("places the Other caret from a click on a wrapped row", async () => {
    const onAnswer = mock(() => {})
    const { result, input } = await renderQuestionDock({ width: 42, onAnswer })
    const answer = "alpha beta gamma delta epsilon zeta eta theta"

    try {
      input.input({ name: "down" })
      input.paste(answer)
      await result.renderOnce()

      const lines = result.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("epsilon"))
      const x = y < 0 ? -1 : (lines[y]?.indexOf("epsilon") ?? -1)
      expect(x).toBeGreaterThanOrEqual(0)
      await result.mockMouse.pressDown(x, y)
      await result.mockMouse.release(x, y)
      input.input({ name: "x", sequence: "X", raw: "X" })
      input.input({ name: "return" })

      expect(onAnswer).toHaveBeenCalledWith({
        "Choose a color": { kind: "freeform", text: "alpha beta gamma delta Xepsilon zeta eta theta" },
      })
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders the shared editor selection colors inside the wrapped Other row", async () => {
    const { result, input } = await renderQuestionDock({ width: 42 })

    try {
      input.input({ name: "down" })
      input.paste("alpha beta gamma delta epsilon zeta eta gamma")
      for (let index = 0; index < 5; index++) input.input({ name: "left", shift: true })
      await result.renderOnce()

      const selected = result.captureSpans().lines
        .flatMap((line) => line.spans)
        .filter((span) => span.bg.equals(theme.selectionBackground))
      expect(selected.map((span) => span.text).join("")).toContain("gamma")
      expect(selected.every((span) => span.fg.equals(theme.selectionForeground))).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("leads with the single question only once", async () => {
    const titled = await renderQuestionDock({ question: headedQuestion("Workflow", "Choose a color") })
    try {
      const titleLine = titled.result.captureCharFrame().split("\n").map((line) => line.replace("┃", "").trim()).find((line) => line.length > 0)
      expect(titleLine).toMatch(/^\u25BE Choose a color +ctrl\+t hide$/)
      expect(titled.result.captureCharFrame().match(/Choose a color/g)).toHaveLength(1)
      expect(titled.result.captureCharFrame()).not.toContain("Workflow")
    } finally {
      titled.result.renderer.destroy()
    }
  })

  it("names what Enter does on each question and drops question navigation inside a text row", async () => {
    const block: QuestionBlock = {
      ...question,
      questions: [
        { question: "Features?", choices: [{ kind: "option", choiceId: "dark", label: "Dark mode" }, { kind: "freeform", label: "Other" }], multiSelect: true },
        { question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }], multiSelect: true },
      ],
    }
    const { result, input } = await renderQuestionDock({ question: block, width: 140 })
    try {
      expect(result.captureCharFrame()).toContain("↑↓ move · space or 1-2 toggle · enter next · ←→ question")
      const hints = result.captureSpans().lines.flatMap(line => line.spans).filter(span => span.text.includes("space or 1-2 toggle"))
      expect(hints.length).toBeGreaterThan(0)
      for (const hint of hints) {
        expect(hint.fg).toEqual(theme.textMuted)
        expect(hint.attributes & createTextAttributes({ dim: true })).toBe(0)
      }

      input.input({ name: "down" })
      await result.renderOnce()
      const textRow = result.captureCharFrame()
      expect(textRow).toContain("shift+enter newline · enter next")
      expect(textRow).not.toContain("←→ question")

      input.input({ name: "up" })
      input.input({ name: "right" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("space or 1-2 toggle · enter submit")
    } finally {
      result.renderer.destroy()
    }
  })

  it("fits whole shortcuts in the first visible dock frame, including beside the Sessions control", async () => {
    const block: QuestionBlock = {
      ...question,
      questions: [{
        question: "Features?",
        choices: ["Dark mode", "Search", "Sync", "History"].map(label => ({ kind: "option", choiceId: label, label })),
        multiSelect: true,
      }, ...twoQuestionBlock.questions],
    }
    for (const width of [110, 60, 44]) {
      const { result, setNeedsYouCount } = await renderQuestionDock({ question: block, width, docked: true })
      try {
        const footer = () => result.captureCharFrame().split("\n").filter(line => /move|toggle|next|←→|skip/.test(line)).map(line => line.slice(1).trim())
        const first = footer()
        expect(first).toHaveLength(width === 110 ? 1 : 2)
        expect(first.join(" · ")).toBe("↑↓ move · space or 1-4 toggle · enter next · ←→ question · esc skip")
        const height = () => result.captureCharFrame().split("\n").filter(line => line.startsWith("┃")).length
        const initialHeight = height()
        await result.renderOnce()
        expect(height()).toBe(initialHeight)
        if (width === 44) {
          setNeedsYouCount(2)
          await result.renderOnce()
          await result.renderOnce()
          expect(footer()).toEqual([expect.stringMatching(/^↑↓ move +2 need you$/), "space or 1-4 toggle", "enter next · ←→ question", "esc skip"])
        }
      } finally {
        result.renderer.destroy()
      }
    }
  })

  // The shell gives the transcript only the rows the prompt area leaves, so a
  // dock frame taller than its content blanks the whole transcript.
  it("takes no rows until measured, then takes its content height in one step", async () => {
    const [docked, setDocked] = createSignal(false)
    const transcript = Array.from({ length: 60 }, (_, index) => `transcript line ${index}`)
    const result = await testRender(() => (
      <ThemeProvider mode="dark">
        <QuestionInputProvider>
          <box height="100%" flexDirection="column">
            <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" justifyContent="flex-end" overflow="hidden">
              <For each={transcript}>{(line) => <text>{line}</text>}</For>
            </box>
            <box flexShrink={1} minHeight={0}>
              <Show when={docked()}>
                <QuestionDock sessionId="session-a" question={question} draftCache={createDraftCache()} width={100} captureFocus={() => true} needsYouCount={0} onOpenSessions={() => {}} onAnswer={async () => true} onCancel={async () => true} />
              </Show>
            </box>
          </box>
        </QuestionInputProvider>
      </ThemeProvider>
    ), { width: 100, height: 40 })
    const rows = () => {
      const lines = result.captureCharFrame().split("\n")
      return {
        transcript: lines.filter((line) => line.startsWith("transcript line")).length,
        dock: lines.filter((line) => line.startsWith("┃")).length,
      }
    }
    try {
      await result.renderOnce()
      const heights = [rows().transcript]
      setDocked(true)
      for (let frame = 0; frame < 4; frame++) {
        await result.renderOnce()
        const frameRows = rows()
        expect(frameRows.transcript).toBeGreaterThan(20)
        heights.push(frameRows.transcript)
      }
      expect(heights.filter((height, frame) => frame > 0 && height !== heights[frame - 1])).toHaveLength(1)
      expect(result.captureCharFrame()).toContain("1  Red")
      expect(rows().dock).toBeLessThan(12)
    } finally {
      result.renderer.destroy()
    }
  })

  it("wraps a long option description instead of cutting it", async () => {
    const block: QuestionBlock = {
      ...question,
      questions: [{
        question: "Launch?",
        choices: [
          { kind: "option", choiceId: "launch", label: "Launch", description: "Start the implement workflow with the confirmed specification" },
          { kind: "freeform", label: "Other" },
        ],
        multiSelect: false,
      }],
    }
    const { result } = await renderQuestionDock({ question: block, width: 40 })
    try {
      const flat = result.captureCharFrame().replace(/[\s\u2503]+/g, " ")
      const description = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("Start"))
      const lines = result.captureCharFrame().split("\n")
      const first = lines.findIndex(line => line.includes("1  Launch"))
      expect(lines[first + 1]!.search(/[^┃ ]/)).toBe(lines[first]!.indexOf("Launch"))
      expect(description?.fg.equals(theme.textMuted)).toBe(true)
      expect(flat).toContain("Start the implement workflow with the confirmed specification")
    } finally {
      result.renderer.destroy()
    }
  })
})
