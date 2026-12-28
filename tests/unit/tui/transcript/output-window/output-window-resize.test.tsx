/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { heightEstimatesFromBlocks } from "../../../../../src/tui/transcript/transcript-store/output-height-estimates.js"
import { makeView, renderWindow, snapshot, textBlock, windowOf } from "./_output-window-transcript.js"

describe("OutputWindow resize", () => {
  it.each([false, true])("keeps the reading anchor on the first wider and narrower frames with upstream spacers (wrapped: %s)", async (wrapped) => {
    const blocks = Array.from({ length: 10 }, (_, i) => textBlock(`b${i + 40}`, `block${i + 40}${wrapped ? " x".repeat(30) : ""}`))
    const { view } = makeView(snapshot({
      blocks,
      totalBlocks: 100,
      heightEstimates: [
        ...Array.from({ length: 40 }, (_, blockIndex) => ({ blockIndex, rows: 2 })),
        ...heightEstimatesFromBlocks(blocks, 40, false),
      ],
      window: windowOf({ startBlockIndex: 40, endBlockIndex: 49, hasBefore: true, hasAfter: true }),
    }))
    const { result, scrollbox, setCommand, slot } = await renderWindow(view, 10, 30, "workflow-agent")
    const top = () => result.captureCharFrame().split("\n")[scrollbox.viewport.y]?.trim() ?? ""
    try {
      setCommand({ id: 1, type: "half-page-down" })
      for (let frame = 0; frame < 3; frame++) await result.renderOnce()
      const reading = top().match(/block\d+/)?.[0]
      expect(reading).toBeDefined()
      const saved = slot.scroll?.textPosition
      expect(saved).toBeDefined()
      const painted: string[] = []
      result.renderer.on("frame", () => { painted.push(top()) })
      result.resize(60, 10)
      await result.renderOnce()
      expect(painted[0]).toContain(reading!)
      expect(slot.scroll?.textPosition).toEqual(saved)

      painted.length = 0
      result.resize(30, 10)
      await result.renderOnce()
      expect(painted[0]).toContain(reading!)
      expect(slot.scroll?.textPosition).toEqual(saved)
    } finally { result.renderer.destroy(); await result.renderer.closed }
  })

  it.each(["following the end", "reading older output"] as const)("fills every frame when it gets narrower while %s", async (place) => {
    // Heights that the width changes stand beside heights that it keeps, as in a real chat.
    const blocks = Array.from({ length: 300 }, (_, i) => textBlock(`b${i}`, `block${i}${i % 3 === 0 ? "" : " word".repeat(i % 3 === 1 ? 30 : 70)}`))
    const { view } = makeView(snapshot({
      blocks, totalBlocks: blocks.length, heightEstimates: heightEstimatesFromBlocks(blocks, 0, false),
      window: windowOf({ startBlockIndex: 0, endBlockIndex: blocks.length - 1, hasBefore: false, hasAfter: false }),
    }))
    const { result, scrollbox, setCommand } = await renderWindow(view, 40, 174, "workflow-agent")
    const written = () => result.captureCharFrame().split("\n").slice(scrollbox.viewport.y, scrollbox.viewport.y + scrollbox.viewport.height).filter((line) => /[a-z]/.test(line)).length
    try {
      if (place === "reading older output") for (let id = 1; id <= 6; id++) { setCommand({ id, type: "page-up" }); await result.renderOnce() }
      for (let frame = 0; frame < 3; frame++) await result.renderOnce()
      const before = written()
      const painted: number[] = []
      result.renderer.on("frame", () => { painted.push(written()) })
      result.resize(122, 40)
      for (let frame = 0; frame < 4; frame++) await result.renderOnce()
      expect(Math.min(...painted), `written rows of each frame, ${before} before: ${painted.join(" ")}`).toBeGreaterThanOrEqual(before - 6)
    } finally { result.renderer.destroy(); await result.renderer.closed }
  })
})
