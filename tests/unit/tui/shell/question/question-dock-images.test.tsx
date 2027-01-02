/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { ImageRenderable, type BaseRenderable } from "@opentui/core"

import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { QuestionInputProvider, type QuestionInputContext, useQuestionInput } from "../../../../../src/tui/shell/question/question-input.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { QuestionDock } from "../../../../../src/tui/shell/question/question-dock.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { QuestionImagesProvider } from "../../../../../src/tui/context/attachment-images.js"
import { questionImageReads, type QuestionImageAddress } from "../../../../../src/protocol/client/chat/questions/question-images.js"
import type { QuestionImageResult } from "../../../../../src/protocol/session/question-protocol-types.js"
import { ModalProvider, OverlayHost, useOverlay } from "../../../../../src/tui/components/modal/modal.js"
import { ToastProvider } from "../../../../../src/tui/context/toast.js"
import { twoColorPng } from "../../../../helpers/image.js"

const theme = resolveTheme(flywheelTheme, "dark")
const size = { mediaType: "image/png", width: 64, height: 32 }

function imagesUnder(node: BaseRenderable): ImageRenderable[] {
  return [...(node instanceof ImageRenderable ? [node] : []), ...node.getChildren().flatMap(imagesUnder)]
}

/** A runtime that answers each image query through `answer`, on one open lane. */
function readsOf(answer: (address: QuestionImageAddress) => Promise<QuestionImageResult>) {
  const asked: QuestionImageAddress[] = []
  const query = async ({ type: _type, ...address }: QuestionImageAddress & { type: "questionImage" }) => {
    asked.push(address)
    return answer(address)
  }
  return { asked, reads: questionImageReads({ query, onLane: (listener) => { listener(1); return () => {} } }) }
}

/** Lets the question image reads settle, decodes every mounted image, and lays it out. */
async function loadImages(result: Awaited<ReturnType<typeof testRender>>): Promise<ImageRenderable[]> {
  await result.renderOnce()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await result.renderOnce()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const images = imagesUnder(result.renderer.root)
  await Promise.all(images.map((image) => image.loadPromise))
  await result.renderOnce()
  await result.renderOnce()
  return images
}

async function renderDock(question: QuestionBlock, reads: ReturnType<typeof readsOf>["reads"], height: number) {
  let input: QuestionInputContext | undefined
  let overlay: ReturnType<typeof useOverlay> | undefined
  function Harness() {
    input = useQuestionInput()
    overlay = useOverlay()
    return <QuestionDock sessionId="session-a" question={question} draftCache={createDraftCache()} width={80}
      captureFocus={() => true} needsYouCount={0} onOpenSessions={() => {}} onAnswer={async () => true} onCancel={async () => true} />
  }
  const result = await testRender(() => (
    <ToastProvider><ThemeProvider mode="dark"><QuestionInputProvider><QuestionImagesProvider value={reads}>
      <ModalProvider><Harness /><OverlayHost clipboard={{ copy: async () => "clipboard", readImage: async () => null }} /></ModalProvider>
    </QuestionImagesProvider></QuestionInputProvider></ThemeProvider></ToastProvider>
  ), { width: 80, height })
  return { result, handles: { get input() { return input }, get overlay() { return overlay } } }
}

describe("QuestionDock image choices", () => {
  const imageQuestion: QuestionBlock = {
    kind: "question",
    toolUseId: "tool-mockups",
    questions: [{
      question: "Which mockup?",
      image: size,
      choices: [
        { kind: "option", choiceId: "mockup-a", label: "Mockup A", image: size },
        { kind: "option", choiceId: "mockup-b", label: "Mockup B" },
        { kind: "freeform", label: "Other" },
      ],
      multiSelect: false,
    }],
    timestamp: 1,
  }

  it("reserves each preview from the image size before its bytes arrive, keeps the text and keys, and opens the viewer on click and on v", async () => {
    const held = Promise.withResolvers<void>()
    // The question's own image is gone from the store: its box stays and says so.
    const { asked, reads } = readsOf(async (address) => {
      await held.promise
      return address.choiceId === "mockup-a" ? { kind: "image", mediaType: "image/png", data: twoColorPng(64, 32) } : { kind: "missing" }
    })
    const { result, handles } = await renderDock(imageQuestion, reads, 40)
    try {
      await result.renderOnce()
      await result.renderOnce()
      const before = result.captureCharFrame().split("\n")
      const rowBBefore = before.findIndex((line) => line.includes("2  Mockup B"))
      const [questionBox, preview] = imagesUnder(result.renderer.root)
      if (!questionBox || !preview) throw new Error("Missing reserved previews")
      expect(preview.height).toBeGreaterThan(0)
      expect(preview.height).toBeLessThanOrEqual(6)
      const reserved = preview.height

      held.resolve()
      await loadImages(result)
      const { input, overlay } = handles
      if (!input || !overlay) throw new Error("Missing image dock harness")
      expect(asked).toEqual([
        { sessionId: "session-a", toolUseId: "tool-mockups", question: 0 },
        { sessionId: "session-a", toolUseId: "tool-mockups", question: 0, choiceId: "mockup-a" },
      ])
      expect(preview.image?.width).toBe(64)
      expect(preview.height).toBe(reserved)
      expect(questionBox.image).toBeFalsy()

      const lines = result.captureCharFrame().split("\n")
      const rowA = lines.findIndex((line) => line.includes("1  Mockup A"))
      const rowB = lines.findIndex((line) => line.includes("2  Mockup B"))
      const view = lines.findIndex((line) => line.includes("View Mockup A"))
      expect(lines.some((line) => line.includes("image: image unavailable"))).toBe(true)
      expect(rowB).toBe(rowBBefore)
      expect(preview.y).toBe(rowA + 1)
      expect(view).toBe(preview.y + preview.height)
      expect(rowB).toBe(view + 1)
      const spans = result.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans.find((span) => span.text.includes("View Mockup A"))?.fg.equals(theme.textMuted)).toBe(true)
      const rows = () => result.captureSpans().lines.flatMap((line) => line.spans)
      const titled = (title: string) => rows().find((span) => span.text.trimEnd() === title)
      expect(titled("Mockup A")?.fg.equals(theme.textBright)).toBe(true)
      expect(spans.find((span) => span.text.includes("v view image"))?.fg.equals(theme.textMuted)).toBe(true)

      input.input({ name: "down" })
      await result.renderOnce()
      expect(titled("Mockup B")?.fg.equals(theme.textBright)).toBe(true)
      expect(titled("Mockup A")?.fg.equals(theme.text)).toBe(true)

      await result.mockMouse.click(preview.x + 1, preview.y + 1)
      const images = await loadImages(result)
      const enlarged = images.find((image) => image !== preview && image !== questionBox)
      if (!enlarged) throw new Error("Image viewer did not open")
      expect(overlay.viewer.stack).toHaveLength(1)
      expect(enlarged.image?.width).toBe(64)
      expect(preview.visible).toBe(false)
      overlay.viewer.pop()
      await result.renderOnce()

      input.input({ name: "up" })
      await result.renderOnce()
      input.input({ name: "t", ctrl: true })
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("View Mockup A")
      expect(input.input({ name: "v" })).toBe(false)
      expect(overlay.viewer.stack).toHaveLength(0)
      input.input({ name: "return" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("View Mockup A")
      expect(imagesUnder(result.renderer.root)).toContain(preview)
      expect(input.input({ name: "v" })).toBe(true)
      await loadImages(result)
      expect(overlay.viewer.stack).toHaveLength(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("moves between a question whose choices have images and questions whose choices have none", async () => {
    const { reads } = readsOf(async () => ({ kind: "image", mediaType: "image/png", data: twoColorPng(64, 32) }))
    // Choices are numbered within their question, so every question has a choice-1.
    const asked = (header: string, image: boolean) => ({
      header,
      question: `${header}?`,
      choices: [{ kind: "option" as const, choiceId: "choice-1", label: `${header} A`, ...(image ? { image: size } : {}) }, { kind: "freeform" as const, label: "Other" }],
      multiSelect: false,
    })
    const { result, handles } = await renderDock({
      kind: "question",
      toolUseId: "tool-mixed",
      questions: [asked("Before", false), asked("Mockups", true), asked("After", false)],
      timestamp: 1,
    }, reads, 40)
    const press = async (name: string) => { handles.input?.input({ name }); await loadImages(result); return result.captureCharFrame() }
    try {
      await loadImages(result)
      expect(await press("right")).toContain("View Mockups A")
      const after = await press("right")
      expect(after).toContain("1  ○ After A")
      expect(after).not.toContain("View")
      expect(await press("left")).toContain("View Mockups A")
      const before = await press("left")
      expect(before).toContain("1  ○ Before A")
      expect(before).not.toContain("View")
    } finally {
      result.renderer.destroy()
    }
  })

  it("scrolls a focused choice into view with its image", async () => {
    const labels = ["A", "B", "C", "D"]
    const { reads } = readsOf(async () => ({ kind: "image", mediaType: "image/png", data: twoColorPng(64, 32) }))
    const { result, handles } = await renderDock({
      kind: "question",
      toolUseId: "tool-four",
      questions: [{
        question: "Which mockup?",
        choices: [...labels.map((label) => ({ kind: "option" as const, choiceId: `mockup-${label}`, label: `Mockup ${label}`, image: size })), { kind: "freeform", label: "Other" }],
        multiSelect: false,
      }],
      timestamp: 1,
    }, reads, 24)
    try {
      await loadImages(result)
      for (let step = 0; step < 3; step++) {
        handles.input?.input({ name: "down" })
        await result.renderOnce()
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        await result.renderOnce()
      }
      const frame = result.captureCharFrame()
      expect(frame).toContain("4  Mockup D")
      expect(frame).toContain("View Mockup D")
    } finally {
      result.renderer.destroy()
    }
  })
})
