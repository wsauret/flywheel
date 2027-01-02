/** @jsxImportSource @opentui/solid */

import { expect, mock } from "bun:test"
import { createSignal } from "solid-js"
import { testRender } from "../../../../helpers/tui-render.js"

import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { QuestionInputProvider, type QuestionInputContext, useQuestionInput } from "../../../../../src/tui/shell/question/question-input.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { QuestionDock } from "../../../../../src/tui/shell/question/question-dock.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"

export const theme = resolveTheme(flywheelTheme, "dark")

export const question: QuestionBlock = {
  kind: "question",
  toolUseId: "tool-question",
  questions: [{
    question: "Choose a color",
    choices: [
      { kind: "option", choiceId: "choice-1", label: "Red" },
      { kind: "freeform", label: "Other" },
    ],
    multiSelect: false,
  }],
  timestamp: 1,
}
export const twoQuestionBlock: QuestionBlock = {
  ...question,
  questions: [
    question.questions[0]!,
    { question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }], multiSelect: false },
  ],
}

/** The frame text left of the visible terminal cursor, on the cursor's row. */
export function cursorAt(result: Awaited<ReturnType<typeof testRender>>): string {
  const cursor = result.renderer.getCursorState()
  expect(cursor.visible).toBe(true)
  // Terminal cursor coordinates are one-based.
  return result.captureCharFrame().split("\n")[cursor.y - 1]?.slice(0, cursor.x - 1) ?? ""
}

/** Mounts the dock with the shell input registry. Destroy the renderer after use. */
export async function renderQuestionDock(options: {
  width?: number
  docked?: boolean
  onAnswer?: ReturnType<typeof mock>
  question?: QuestionBlock
  draftCache?: ReturnType<typeof createDraftCache>
  captureFocus?: () => boolean
  onOpenSessions?: () => void
  /** The terminal's columns, when the shell gives the dock a wider line
   *  width than the terminal has, as it does below 40 columns. */
  terminalWidth?: number
  /** Renders only the frame the dock mounts on. */
  firstFrame?: boolean
} = {}) {
  const [current, setCurrent] = createSignal(options.question ?? question)
  const [sessionId, setSessionId] = createSignal("session-a")
  const [needsYouCount, setNeedsYouCount] = createSignal(0)
  let questionInput: QuestionInputContext | undefined
  const onAnswer = options.onAnswer ?? mock(() => {})
  const onCancel = mock(async () => true)
  const width = options.width ?? 100
  const draftCache = options.draftCache ?? createDraftCache()

  function Harness() {
    questionInput = useQuestionInput()
    return (
      <QuestionDock
        sessionId={sessionId()}
        question={current()}
        draftCache={draftCache}
        width={width}
        captureFocus={options.captureFocus ?? (() => true)}
        needsYouCount={needsYouCount()}
        onOpenSessions={options.onOpenSessions ?? (() => {})}
        onAnswer={async (answers) => (await onAnswer(answers)) !== false}
        onCancel={onCancel}
      />
    )
  }

  const result = await testRender(() => (
    <ThemeProvider mode="dark">
      <QuestionInputProvider>
        {options.docked
          ? <box height="100%" flexDirection="column"><box flexGrow={1}><text>Transcript</text></box><Harness /></box>
          : <Harness />}
      </QuestionInputProvider>
    </ThemeProvider>
  ), { width: options.terminalWidth ?? width, height: 24 })
  // The dock measures its content on its first frame and takes its rows on the next.
  await result.renderOnce()
  if (!options.firstFrame) await result.renderOnce()
  const input = questionInput
  if (!input) throw new Error("question input did not mount")
  return { result, input, onAnswer, onCancel, setQuestion: setCurrent, setSessionId, setNeedsYouCount }
}

export const frameRow = (result: Awaited<ReturnType<typeof testRender>>, text: string) => result.captureCharFrame().split("\n").find((line) => line.includes(text)) ?? ""
export const headedQuestion = (header: string, asked: string): QuestionBlock => ({ ...question, questions: [{ ...question.questions[0]!, header, question: asked }] })
