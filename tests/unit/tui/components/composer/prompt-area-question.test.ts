import { describe, expect, it } from "bun:test"
import { batch, createSignal } from "solid-js"
import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { mountPrompt, typeAsHuman } from "./prompt-area-fixture.js"

describe("Question and prompt handoff", () => {
  it("keeps the prompt until the question dock replaces it in one frame, ignores keys meanwhile, and keeps the draft", async () => {
    const [question, setQuestion] = createSignal<QuestionBlock | undefined>()
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId: () => "chat-1", pendingQuestion: question })

    try {
      result.renderer.root.justifyContent = "flex-end"
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "before")
      // A keystroke schedules a frame, and a slow host can still be painting
      // it here. A question that docks while that frame is in flight is laid
      // out by it, so the next frame would already show the dock. Finish the
      // frames first, so the question docks on the frame that this test counts.
      await result.renderOnce()
      const screen = () => result.captureSpans().lines.map(({ spans }) => ({
        text: spans.map(span => span.text).join("").trimEnd(),
        painted: spans.some(span => span.bg.a > 0),
      }))
      const blank = { text: "", painted: false }
      expect(screen().at(-2)?.text).toStartWith("╰")
      expect(screen().at(-1)).toEqual(blank)
      setQuestion({
        kind: "question",
        toolUseId: "tool-question",
        questions: [{
          question: "Continue?",
          choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }],
          multiSelect: false,
        }],
        timestamp: 1,
      })
      await result.renderOnce()
      // A folded dock needs no measurement. The first frame already
      // replaces the prompt and must not expose the choices.
      expect(screen().at(-2)?.text).toContain("▸ Continue?")
      result.mockInput.pressBackspace()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Continue?")
      expect(result.captureCharFrame()).not.toContain("> before")
      const arrival = screen()
      expect(arrival.slice(-3)).toEqual([blank, { text: expect.stringContaining("┃  ▸ Continue?"), painted: true }, blank])
      await result.mockMouse.click(arrival.at(-2)!.text.indexOf("▸"), arrival.length - 2)
      await result.renderOnce()
      const open = screen()
      expect(open.at(-1)).toEqual(blank)
      expect(open.at(-2)?.text).toStartWith("┃")
      const title = open.findIndex(row => row.text.includes("▾"))
      await result.mockMouse.click(open[title]!.text.indexOf("▾"), title)
      await result.renderOnce()
      const folded = screen()
      expect(folded.slice(-3)).toEqual([blank, { text: expect.stringContaining("┃  ▸ Continue?"), painted: true }, blank])
      await result.mockMouse.click(folded.at(-2)!.text.indexOf("▸"), folded.length - 2)
      await result.renderOnce()
      expect(screen().at(-1)).toEqual(blank)
      expect(screen().at(-2)?.text).toStartWith("┃")
      setQuestion(undefined)
      await result.renderOnce()
      await typeAsHuman(result.mockInput, " after")
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("before after")
      expect(result.captureCharFrame()).toContain("before after")
    } finally {
      result.renderer.destroy()
    }
  })

  it("opens questions on an empty prompt and when a waiting question loads after its chat's draft", async () => {
    const [foregroundId, switchTo] = createSignal("empty")
    const [pendingQuestion, show] = createSignal<QuestionBlock>()
    const draftCache = createDraftCache()
    draftCache.set("waiting", { text: "saved", pastes: [], attachments: [] })
    const result = await mountPrompt({ draftCache, foregroundId, pendingQuestion })
    try {
      await result.flush()
      const question: QuestionBlock = {
        kind: "question", toolUseId: "first", timestamp: 1,
        questions: [{ question: "Continue?", choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }],
      }
      show(question)
      await result.renderOnce()
      // An open dock keeps the prompt in place while it measures.
      expect(result.captureCharFrame()).toContain("Send a message")
      expect(result.captureCharFrame()).not.toContain("Continue?")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▾ Continue?")
      show(undefined)
      switchTo("waiting")
      await result.flush()
      expect(result.captureCharFrame()).toContain("> saved")
      const waiting = { ...question, toolUseId: "waiting" }
      show(waiting)
      await result.renderOnce()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▾ Continue?")
      batch(() => { switchTo("empty"); show(undefined) })
      await result.flush()
      await typeAsHuman(result.mockInput, "other")
      batch(() => { switchTo("waiting"); show(waiting) })
      await result.renderOnce()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▾ Continue?")
      show(undefined)
      await result.flush()
      expect(result.captureCharFrame()).toContain("> saved")
      expect(draftCache.get("empty").text).toBe("other")

      switchTo("empty")
      await result.flush()
      result.mockInput.pressKey("z")
      show({ ...question, toolUseId: "next" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▸ Continue?")
      show(undefined)
      await result.flush()
      expect(result.captureCharFrame()).toContain("> otherz")
    } finally {
      result.renderer.destroy()
    }
  })

  it("moves unsent question text into the prompt when the question leaves without this client's answer", async () => {
    const [question, setQuestion] = createSignal<QuestionBlock | undefined>()
    const draftCache = createDraftCache()
    const result = await mountPrompt({ draftCache, foregroundId: () => "chat-1", pendingQuestion: question })

    try {
      await result.renderOnce()
      await typeAsHuman(result.mockInput, "before")
      setQuestion({
        kind: "question",
        toolUseId: "tool-question",
        questions: [{
          question: "Continue?",
          choices: [{ kind: "option", choiceId: "yes", label: "Yes" }, { kind: "freeform", label: "Other" }],
          multiSelect: false,
        }],
        timestamp: 1,
      })
      await result.renderOnce()
      draftCache.questions.set("chat-1", "tool-question", { tab: 0, cursor: 1, answers: [{ picked: [], freeformPicked: true }], editorText: [["", "Amber draft"]] })
      setQuestion(undefined)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("before\n\nAmber draft")
      expect(draftCache.questions.get("chat-1", "tool-question")).toBeUndefined()
      expect(result.captureCharFrame()).toContain("Amber draft")
    } finally {
      result.renderer.destroy()
    }
  })
})
