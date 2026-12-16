import { describe, expect, it } from "bun:test";
import { TextRenderable, type BaseRenderable } from "@opentui/core"
import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { renderWindow, transcriptOf } from "./_output-window-transcript.js"

function textsUnder(node: BaseRenderable): TextRenderable[] {
  const own = node instanceof TextRenderable ? [node] : []
  return [...own, ...node.getChildren().flatMap(textsUnder)]
}

async function renderOutputWindow(outputBlocks: readonly AnyBlock[], height: number) {
  const { result, scrollbox } = await renderWindow(transcriptOf(outputBlocks), height, 60, "workflow-agent")
  try {
    return { frame: result.captureCharFrame(), viewportHeight: scrollbox.viewport.height, scrollHeight: scrollbox.scrollHeight }
  } finally {
    result.renderer.destroy()
  }
}

function xRunLengthsAfter(rows: string[], label: string): number[] {
  const start = rows.findIndex((line) => line.includes(label))
  expect(start).toBeGreaterThanOrEqual(0)

  const lengths: number[] = []
  for (const line of rows.slice(start + 1)) {
    const match = line.match(/x+/)
    if (match) {
      lengths.push(match[0].length)
      continue
    }
    if (lengths.length > 0) break
  }
  return lengths
}

function borderColumnForMessage(rows: string[], label: string): number {
  const row = rows.find((line) => line.includes(label))
  expect(row).toBeDefined()
  const column = row!.indexOf("┃")
  expect(column).toBeGreaterThanOrEqual(0)
  return column
}

describe("OutputWindow layout", () => {
  it("aligns and wraps queued and delivered messages at the same width", async () => {
    const longWord = "x".repeat(110)
    const outputBlocks: readonly AnyBlock[] = [
      {
        kind: "userMessage",
        id: "normal",
        content: `normal ${longWord}`,
        timestamp: 1,
        pending: false,
        injected: false,
      },
      {
        kind: "userMessage",
        id: "queued",
        content: `queued ${longWord}`,
        timestamp: 2,
        pending: true,
        injected: false,
      },
    ]

    const rows = (await renderOutputWindow(outputBlocks, 36)).frame.split("\n")
    expect(borderColumnForMessage(rows, "queued")).toBe(borderColumnForMessage(rows, "normal"))
    const wrapped = xRunLengthsAfter(rows, "normal")
    expect(wrapped.length).toBeGreaterThan(1)
    expect(xRunLengthsAfter(rows, "queued")).toEqual(wrapped)
  })

  it("extends the scroll range by the queued message height without shrinking the viewport", async () => {
    const history: AnyBlock = {
      kind: "text",
      id: "assistant-history",
      content: Array.from({ length: 40 }, (_, i) => `timeline line ${i + 1}`).join("\n"),
      timestamp: 1,
    }
    const queued: AnyBlock = {
      kind: "userMessage",
      id: "queued",
      content: "queued first line\nqueued second line",
      timestamp: 2,
      pending: true,
      injected: false,
    }

    const withoutQueued = await renderOutputWindow([history], 12)
    const withQueued = await renderOutputWindow([history, queued], 12)
    const rows = withQueued.frame.split("\n")

    // The queued overlay sits over the scrollbox bottom, not below it: the
    // viewport keeps its full height (so the scrollbar spans down to the
    // prompt bar) and a trailing spacer extends the scroll range by the
    // overlay's measured height.
    expect(withQueued.viewportHeight).toBe(withoutQueued.viewportHeight)
    expect(withQueued.scrollHeight).toBeGreaterThan(withoutQueued.scrollHeight)
    const tail = rows.findIndex((line) => line.includes("timeline line 40"))
    expect(tail).toBeGreaterThanOrEqual(0)
    expect(rows.findIndex((line) => line.includes("queued first line"))).toBeGreaterThan(tail)
  })

  it("lays out a user message taller than the viewport at full height and scrolls only the transcript under the wheel", async () => {
    // The shape of a long first message: wrapped paragraphs, blank lines, and
    // one very long line. Only some word layouts trip OpenTUI 0.6.8's row
    // clamp, and this one does.
    const content = Array.from({ length: 30 }, (_, i) => {
      if (i % 3 === 2) return ""
      const words = `L${i}${` word${i}`.repeat(110)}`
      return words.slice(0, i === 4 ? 532 : 120)
    }).join("\n")
    const outputBlocks: readonly AnyBlock[] = [
      { kind: "userMessage", id: "long", content, timestamp: 1, pending: false, injected: false },
      { kind: "text", id: "reply", content: "short reply", timestamp: 2 },
    ]
    const { scrollbox, result } = await renderWindow(transcriptOf(outputBlocks), 20, 100)
    try {
      const message = textsUnder(scrollbox).find((text) => text.plainText.startsWith("L0 "))!
      expect(message.virtualLineCount).toBeGreaterThan(scrollbox.viewport.height)
      expect(message.height).toBe(message.virtualLineCount)

      scrollbox.scrollTo(0)
      await result.renderOnce()
      const [x, y] = [message.x + 2, Math.max(message.y, scrollbox.viewport.y) + 1]
      expect(result.renderer.hitTest(x, y)).toBe(message.num)
      await result.mockMouse.scroll(x, y, "down")
      await result.renderOnce()
      expect(scrollbox.scrollTop).toBeGreaterThan(0)
      expect(message.scrollY).toBe(0)
    } finally {
      result.renderer.destroy()
    }
  })
})
