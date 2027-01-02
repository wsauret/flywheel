/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "../../../../helpers/tui-render.js"
import { describe, expect, it } from "bun:test"
import { createSignal, Show } from "solid-js"
import { createComponent } from "solid-js/web"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { heightEstimatesFromBlocks } from "../../../../../src/tui/transcript/transcript-store/output-height-estimates.js"
import { wheelProfileFor } from "../../../../../src/tui/transcript/output-window/output-window-wheel.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../src/tui/context/tick-pool-context.js"
import { OutputWindow } from "../../../../../src/tui/transcript/output-window/output-window.js"
import { createTranscriptLayoutCache } from "../../../../../src/tui/transcript/output-window/output-window-scroll.js"
import type { OutputTranscriptView, TranscriptSnapshot, TranscriptStatus } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import { makeView as makeLiveView, mutationTranscriptFixture, renderScheduledFrame, renderWindow as renderLiveWindow, transcriptOf } from "./_output-window-transcript.js"
import { BOLD } from "../../../../../src/tui/terminal/text-attributes.js"

type TranscriptWindow = TranscriptSnapshot["window"]

const SESSION_INTRO = {
  moduleRows: () => [],
  runtimeIdentity: () => ({ version: "0.0.0-test", buildId: null }), showBuild: () => false,
  projectRoot: () => "/scratch/project",
  accountHome: "/scratch/home",
  userDataRoot: "/scratch/home/.flywheel",
  branchName: () => undefined, branchUpdating: () => false,
  sessionKind: () => "chat" as const,
  modelLabel: () => undefined,
  profileName: () => "default",
  fontTipDismissed: () => false,
  onOpenProfile: () => {},
  availableWidth: () => 60,
  noProviderReady: () => false,
}

function textBlock(id: string, content: string): FrontendOutputBlock {
  return { kind: "text", id, content, timestamp: 1 }
}

function windowOf(over: Partial<TranscriptWindow> = {}): TranscriptWindow {
  return { startBlockIndex: 40, endBlockIndex: 59, hasBefore: true, hasAfter: false, estimatedRows: 20, contentBytes: 17, ...over }
}

function snapshot(blocks: readonly FrontendOutputBlock[], totalBlocks: number, window: TranscriptWindow): TranscriptSnapshot {
  const heightEstimates = heightEstimatesFor(blocks, window.startBlockIndex ?? 0)
  return {
    status: { kind: "partial" } satisfies TranscriptStatus,
    source: { kind: "historical", consistencyToken: "g1" },
    totalBlocks,
    window: { ...window, estimatedRows: heightEstimates.reduce((sum, estimate) => sum + estimate.rows, 0) },
    heightEstimates,
    blocks,
    generation: 1,
    seedEpoch: 0,
  }
}

function heightEstimatesFor(blocks: readonly FrontendOutputBlock[], startBlockIndex: number) {
  return heightEstimatesFromBlocks(blocks, startBlockIndex, false)
}

function makeView(initial: TranscriptSnapshot) {
  const [snap, set] = createSignal(initial)
  return {
    set,
    view: {
      protectReader: () => {},
      mutationEvidence: () => undefined,
      reportProjectionFailure: (error: unknown): never => { throw error },
      visibleRange: () => snap(),
      visibleMessageCount: () => snap().totalBlocks,
      jumpToLatest: async () => {},
      freshness: () => undefined,
      loadAround: async () => {},
      takeEstimateUpdates: () => [],
      evictBefore: () => {},
      setDisclosure: () => {},
      disclosure: () => undefined,
      hydrateBlockBody: async () => {},
    },
  }
}

/** `belowRows` sizes a sibling under the transcript that takes rows from it, as the prompt area does. */
async function renderWindow(view: OutputTranscriptView, belowRows: () => number = () => 0, height = 8, clock?: ManualClock): Promise<{ scrollbox: ScrollBoxRenderable; result: Awaited<ReturnType<typeof testRender>> }> {
  let scrollbox!: ScrollBoxRenderable
  const result = await testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        const window = createComponent(OutputWindow, {
          layoutSlot: {},
          transcript: view,
          running: false,
          // One row per report on every host: these tests count rows.
          wheel: wheelProfileFor("darwin", {}),
          captureScrollbox: (el: ScrollBoxRenderable) => { scrollbox = el },
          sessionIntro: SESSION_INTRO,
        })
        return (
          <box flexDirection="column" height="100%">
            <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column">{window}</box>
            <box height={belowRows()} flexShrink={0} />
          </box>
        )
      },
    }),
    { width: 60, height, clock },
  )
  if (!clock) await result.flush()
  else while (result.renderer.getSchedulerState().hasScheduledRender) await renderScheduledFrame(result, clock)
  return { scrollbox, result }
}

describe("OutputWindow bottom follow", () => {
  it.each([
    { filler: 0, whileOpen: "idle" },
    { filler: 25, whileOpen: "idle" },
    { filler: 25, whileOpen: "scroll" },
    { filler: 25, whileOpen: "append" },
  ])("follows after collapsing an edit only at the live end ($filler rows, $whileOpen)", async ({ filler, whileOpen }) => {
    const edit = await mutationTranscriptFixture(1)
    const blocks = [
      ...Array.from({ length: filler }, (_, i) => textBlock(`b${i}`, `row ${i}`)),
      ...edit.view.visibleRange()!.blocks,
      textBlock("end", "END"),
    ]
    const live = () => transcriptOf([...blocks]).visibleRange()
    const { view, set } = makeLiveView(live())
    const clock = new ManualClock()
    const { result, scrollbox } = await renderLiveWindow({ ...view, mutationEvidence: edit.view.mutationEvidence }, 22, 88, "chat", false, clock, wheelProfileFor("darwin", {}))
    const paint = () => renderScheduledFrame(result, clock)
    const toggle = async () => {
      const y = result.captureCharFrame().split("\n").findIndex(line => line.includes("file0.ts"))
      expect(y).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(10, y)
      await paint()
    }
    try {
      const bottom = scrollbox.scrollTop
      await toggle()
      await edit.settle()
      await paint()
      expect(scrollbox.scrollTop).toBe(bottom)
      expect(result.captureCharFrame()).toContain("Latest ↓")
      if (whileOpen === "scroll") await result.mockMouse.scroll(2, 2, "up")
      if (whileOpen === "append") {
        blocks.push(textBlock("during", "DURING"))
        set(live())
      }
      await paint()
      const reading = scrollbox.scrollTop
      const expandedHeight = scrollbox.scrollHeight
      await toggle()
      expect(scrollbox.scrollHeight).toBeLessThan(expandedHeight)
      expect(scrollbox.scrollTop).toBe(reading)
      const following = whileOpen === "idle"
      expect(/Latest ↓|new message/u.test(result.captureCharFrame())).toBe(!following)
      blocks.push(textBlock("after", "AFTER\n".repeat(24) + "APPENDED"))
      set(live())
      await paint()
      expect(result.captureCharFrame().includes("APPENDED")).toBe(following)
      if (!following) expect(scrollbox.scrollTop).toBe(reading)
    } finally {
      result.renderer.destroy()
      edit.dispose()
    }
  })

  it("resumes follow after upstream growth and a one-row tail shrink reach the bottom", async () => {
    const initial = Array.from({ length: 30 }, (_, i) => textBlock(`b${40 + i}`, i === 29 ? "row 69\ntail extra" : `row ${40 + i}`))
    const publish = (blocks: readonly FrontendOutputBlock[]) => snapshot(blocks, 40 + blocks.length, windowOf({ endBlockIndex: 39 + blocks.length }))
    const { view, set } = makeView(publish(initial))
    const { scrollbox, result } = await renderWindow(view, () => 0, 24)
    try {
      await result.mockMouse.scroll(2, 2, "up")
      await result.flush()
      expect(scrollbox.scrollTop).toBe(scrollbox.scrollHeight - scrollbox.viewport.height - 1)
      expect(result.captureCharFrame().split("\n")[0]?.trim()).toBe("")
      expect(result.captureCharFrame()).toContain("Latest ↓")
      const grown = initial.map((block, i) => i === 0 ? textBlock("b40", "row 40\ngrowth1\ngrowth2\ngrowth3\ngrowth4\ngrowth5") : block)
      set(publish(grown))
      await result.renderOnce()
      await result.renderOnce()
      const shrunken = grown.map((block, i) => i === 29 ? textBlock("b69", "row 69") : block)
      set(publish(shrunken))
      await result.flush()
      expect(result.captureCharFrame()).not.toContain("Latest ↓")
      set(publish([...shrunken, textBlock("b70", "APPENDED")]))
      await result.flush()
      expect(result.captureCharFrame()).toContain("APPENDED")
      expect(result.captureCharFrame()).not.toMatch(/Latest ↓|new message/u)
    } finally { result.renderer.destroy() }
  })

  it("applies wheel-up from the previous tail when blocks arrive in the same frame", async () => {
    const blocks = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view, set } = makeView(snapshot(blocks, 60, windowOf()))
    const { scrollbox, result } = await renderWindow(view)
    try {
      expect(scrollbox.scrollTop).toBe(152)
      expect(result.captureCharFrame().match(/row \d+/u)?.[0]).toBe("row 56")

      const grown = [...blocks, ...Array.from({ length: 4 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`))]
      set(snapshot(grown, 64, windowOf({ endBlockIndex: 63 })))
      await result.mockMouse.scroll(2, 2, "up")
      for (let frame = 0; frame < 2; frame += 1) {
        await result.renderOnce()
        expect(scrollbox.scrollTop).toBe(151)
        expect(result.captureCharFrame().match(/row \d+/u)?.[0]).toBe("row 55")
      }
    } finally {
      result.renderer.destroy()
    }
  })

  it("paints the full return control in its first off-tail frame and counts new messages without hiding the anchor", async () => {
    const initial = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view, set } = makeView(snapshot(initial, 60, windowOf()))
    const clock = new ManualClock()
    const { result, scrollbox } = await renderWindow(view, () => 0, 8, clock)
    try {
      expect(result.captureCharFrame()).not.toContain("Latest ↓")
      const tail = scrollbox.scrollTop
      await result.mockMouse.scroll(2, 2, "up")
      await renderScheduledFrame(result, clock)

      const departed = result.captureCharFrame()
      expect(scrollbox.scrollTop).toBeLessThan(tail)
      expect(departed).toContain("Latest ↓")
      const label = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("Latest ↓"))
      if (!label) throw new Error("return control has no painted label")
      expect(label.attributes).toBe(BOLD)
      expect(label.fg.equals(label.bg)).toBe(false)
      const anchorLineIndex = departed.split("\n").findIndex((line) => /row \d+/u.test(line))
      const anchor = departed.split("\n")[anchorLineIndex]?.match(/row \d+/u)?.[0]
      if (anchorLineIndex < 0 || anchor === undefined) throw new Error("departed transcript has no visible row anchor")

      set(snapshot([...initial, textBlock("b60", "row 60")], 61, windowOf({ endBlockIndex: 60, estimatedRows: 21 })))
      while (result.renderer.getSchedulerState().hasScheduledRender) await renderScheduledFrame(result, clock)

      const counted = result.captureCharFrame()
      expect(counted).toContain("1 new message ↓")
      expect(counted.split("\n")[anchorLineIndex]).toContain(anchor)
    } finally {
      result.renderer.destroy()
    }
  })

  it("scrolls the transcript when the pointer is over the return control", async () => {
    const initial = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view } = makeView(snapshot(initial, 60, windowOf()))
    const { scrollbox, result } = await renderWindow(view)
    try {
      await result.mockMouse.scroll(2, 2, "up")
      await result.flush()

      const frame = result.captureCharFrame().split("\n")
      const y = frame.findIndex((line) => line.includes("Latest ↓"))
      const x = frame[y]?.indexOf("Latest ↓") ?? -1
      if (x < 0 || y < 0) throw new Error("return control was not rendered")
      const before = scrollbox.scrollTop

      await result.mockMouse.scroll(x, y, "up")
      await result.flush()

      expect(scrollbox.scrollTop).toBeLessThan(before)
    } finally {
      result.renderer.destroy()
    }
  })

  it("does not re-enable follow from bottom geometry without user scroll", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view, set } = makeView(snapshot(tail, 60, windowOf()))
    const { scrollbox, result } = await renderWindow(view)
    try {
      const oldBottom = scrollbox.scrollHeight - scrollbox.viewport.height
      // A real wheel input disarms follow (raw scrollTop movement while follow is
      // active is layout noise and would be re-pinned over).
      await result.mockMouse.scroll(2, 2, "up")
      await result.flush()

      scrollbox.scrollTop = oldBottom
      await result.renderOnce()

      const grownTail = [...tail, ...Array.from({ length: 10 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`))]
      set(snapshot(grownTail, 70, windowOf({ endBlockIndex: 69, estimatedRows: 30 })))
      await result.flush()

      expect(scrollbox.scrollTop).toBeLessThan(scrollbox.scrollHeight - scrollbox.viewport.height)
      expect(result.captureCharFrame()).not.toContain("row 69")
    } finally {
      result.renderer.destroy()
    }
  })

  it("re-enables follow when the user scrolls back to the hydrated tail", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view, set } = makeView(snapshot(tail, 60, windowOf()))
    const { scrollbox, result } = await renderWindow(view)
    try {
      await result.mockMouse.scroll(2, 2, "up")
      await result.renderOnce()
      expect(scrollbox.scrollTop).toBeLessThan(scrollbox.scrollHeight - scrollbox.viewport.height)
      await result.waitForFrame((frame) => frame.includes("Latest ↓"))

      let returnedFrame = result.captureCharFrame()
      for (let i = 0; i < 100 && returnedFrame.includes("Latest ↓"); i += 1) {
        await result.mockMouse.scroll(2, 2, "down")
        await result.renderOnce()
        returnedFrame = result.captureCharFrame()
      }
      expect(returnedFrame).not.toContain("Latest ↓")
      await result.mockMouse.scroll(2, 2, "down")
      await result.renderOnce()

      const grownTail = [...tail, ...Array.from({ length: 10 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`))]
      set(snapshot(grownTail, 70, windowOf({ endBlockIndex: 69, estimatedRows: 30 })))
      await result.renderOnce()
      const frame = await result.waitForFrame((rendered) => rendered.includes("row 69"))

      expect(scrollbox.scrollTop).toBeGreaterThanOrEqual(scrollbox.scrollHeight - scrollbox.viewport.height - 1)
      expect(frame).toContain("row 69")
    } finally {
      result.renderer.destroy()
    }
  })

  it("re-enables follow when scrollbar drag reaches the hydrated tail", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view, set } = makeView(snapshot(tail, 60, windowOf()))
    const { scrollbox, result } = await renderWindow(view)
    try {
      await result.mockMouse.scroll(2, 2, "up")
      await result.renderOnce()
      expect(scrollbox.scrollTop).toBeLessThan(scrollbox.scrollHeight - scrollbox.viewport.height)
      await result.waitForFrame((frame) => frame.includes("Latest ↓"))

      // The track is the bar's last column. A press on its top cell takes the
      // thumb there, and a drag below the bar takes it past the end.
      const scrollBar = scrollbox.verticalScrollBar
      const track = scrollBar.x + scrollBar.width - 1
      await result.mockMouse.drag(track, scrollBar.y, track, scrollBar.y + scrollBar.height + 4)
      await result.waitForFrame((frame) => !frame.includes("Latest ↓"))
      await result.renderOnce()

      const grownTail = [...tail, ...Array.from({ length: 10 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`))]
      set(snapshot(grownTail, 70, windowOf({ endBlockIndex: 69, estimatedRows: 30 })))
      await result.renderOnce()
      const frame = await result.waitForFrame((rendered) => rendered.includes("row 69"))

      expect(scrollbox.scrollTop).toBeGreaterThanOrEqual(scrollbox.scrollHeight - scrollbox.viewport.height - 1)
      expect(frame).toContain("row 69")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the newest row visible on the frame a sibling takes rows from the followed tail", async () => {
    const blocks = Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const { view } = makeView(snapshot(blocks, 60, windowOf()))
    const [below, setBelow] = createSignal(0)
    const { result } = await renderWindow(view, below)
    try {
      expect(result.captureCharFrame()).toContain("row 59")
      for (const rows of [3, 3, 0, 4]) {
        setBelow(rows)
        await result.renderOnce()
        expect(result.captureCharFrame()).toContain("row 59")
      }
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("the first frame after a switch back to a chat that ends in a tall table", () => {
  const table = ["| Name | Value |", "|---|---|", ...Array.from({ length: 70 }, (_, index) => `| cell${index}. | value ${index} |`)].join("\n")
  const place = (slot: { readonly scrollbox: ScrollBoxRenderable }, frame: string) => ({ atEnd: slot.scrollbox.scrollTop === slot.scrollbox.scrollHeight - slot.scrollbox.viewport.height, firstCell: /cell\d+\./.exec(frame)?.[0], end: frame.includes("cell69.") })

  /** Opens the table chat, scrolls up by `wheel` steps, shows another chat, and comes back. */
  async function comeBack(before: number, wheel: number) {
    const chats = {
      table: transcriptOf([...Array.from({ length: before }, (_, index) => textBlock(`b${index}`, `TOP ${index}`)), textBlock("last", table)]),
      other: transcriptOf([textBlock("other", "OTHER")]),
    }
    const layouts = createTranscriptLayoutCache()
    const [shown, setShown] = createSignal<keyof typeof chats>("table")
    let scrollbox!: ScrollBoxRenderable
    const clock = new ManualClock()
    const result = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider><Show when={shown()} keyed>{(chat) => (
      <OutputWindow layoutSlot={layouts(chat)} transcript={chats[chat]} running={false} captureScrollbox={(element) => { scrollbox = element }} sessionIntro={SESSION_INTRO} />
    )}</Show></TickPoolProvider></ThemeProvider>, { width: 80, height: 20, clock })
    const settle = async () => { do await renderScheduledFrame(result, clock); while (result.renderer.getSchedulerState().hasScheduledRender) }
    try {
      await settle()
      for (let step = 0; step < wheel; step++) await result.mockMouse.scroll(4, 4, "up")
      await settle()
      const left = place({ scrollbox }, result.captureCharFrame())
      setShown("other")
      await settle()
      const painted: typeof left[] = []
      result.renderer.on("frame", () => { painted.push(place({ scrollbox }, result.captureCharFrame())) })
      setShown("table")
      await settle()
      expect(painted.length).toBeGreaterThan(0)
      return { left, painted }
    } finally { result.renderer.destroy() }
  }

  it.each([0, 1, 3, 6])("shows the end of the table after %i short messages", async (before) => {
    const { left, painted } = await comeBack(before, 0)
    expect(left).toMatchObject({ atEnd: true, end: true })
    for (const frame of painted) expect(frame).toEqual(left)
  })

  it.each([0, 3, 6])("keeps the row of a reader who scrolled up, after %i short messages", async (before) => {
    const { left, painted } = await comeBack(before, 5)
    expect(left).toMatchObject({ atEnd: false, end: false })
    for (const frame of painted) expect(frame).toEqual(left)
  })
})
