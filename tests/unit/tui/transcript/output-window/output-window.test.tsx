/** @jsxImportSource @opentui/solid */
import { describe, expect, it, mock, spyOn } from "bun:test"
import { testRender } from "@opentui/solid"
import { batch, createRoot, createSignal } from "solid-js"
import { marked } from "marked"
import { createComponent } from "solid-js/web"
import type { AgentGroupBlock, AnyBlock, TextBlock, ToolEntry, ToolStreamingText } from "../../../../../src/infra/substrate/events/output-blocks.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { OutputTranscriptView, TranscriptSnapshot } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import type { RowProcessControls } from "../../../../../src/tui/transcript/output-blocks/stop-affordance.js"
import { createOutputTranscriptCache } from "../../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { fakeRuntimeClient } from "../../hooks/_output-transcript-cache-fixtures.js"
import { makeView, renderWindow, transcriptOf } from "./_output-window-transcript.js"
import { heightEstimatesFromBlocks } from "../../../../../src/tui/transcript/transcript-store/output-height-estimates.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { twoColorPng } from "../../../../helpers/image.js"
import { ImageRenderable, NativeImage, ScrollBoxRenderable, type BaseRenderable, type TextRenderable } from "@opentui/core"
import { captureNativeOutput } from "../../_native-output.js"
import { ImageClip } from "../../../../../src/tui/components/image/image-clip.js"
import { ImageClipBottomProvider } from "../../../../../src/tui/context/attachment-images.js"

interface StreamingText {
  readonly [toolUseId: string]: ToolStreamingText
}

async function mountOutputWindow(
  outputBlocks: readonly AnyBlock[],
  height = 20,
  streamingToolText?: () => StreamingText,
  sessionKind: "chat" | "subagent" | "workflow-agent" = "chat",
  hydrateBlockBody?: OutputTranscriptView["hydrateBlockBody"],
  transcriptOverride?: OutputTranscriptView,
  running = false,
  processControls?: RowProcessControls,
  width = 100,
) {
  const [{ OutputWindow }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/transcript/output-window/output-window.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])

  return testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(TickPoolProvider, { get children() { return createComponent(OutputWindow, {
          layoutSlot: {},
          wheel: { baseRows: 1, frameShare: 1 },
          sessionIntro: {
            moduleRows: () => [],
            runtimeIdentity: () => ({ version: "0.0.1", buildId: null }), showBuild: () => false,
            projectRoot: () => "/Users/test/project",
            accountHome: "/Users/test",
            userDataRoot: "/Users/test/.flywheel",
            branchName: () => undefined, branchUpdating: () => false,
            sessionKind: () => sessionKind,
            modelLabel: () => "gpt-5.5 xhigh",
            profileName: () => "default",
            fontTipDismissed: () => false,
            onOpenProfile: () => {},
            availableWidth: () => 80,
            noProviderReady: () => false,
          },
          transcript: transcriptOverride ?? { ...transcriptOf(outputBlocks), ...(hydrateBlockBody ? { hydrateBlockBody } : {}) },
          get streamingToolText() {
            return streamingToolText?.()
          },
          running,
          processControls,
        }) } })
      },
    }),
    { width, height },
  )
}

async function renderOutputWindow(
  outputBlocks: readonly AnyBlock[],
  height = 20,
  streamingToolText?: StreamingText,
  sessionKind: "chat" | "subagent" | "workflow-agent" = "chat",
  hydrateBlockBody?: OutputTranscriptView["hydrateBlockBody"],
): Promise<string> {
  const result = await mountOutputWindow(outputBlocks, height, streamingToolText ? () => streamingToolText : undefined, sessionKind, hydrateBlockBody)
  try {
    // Two passes with a task-queue flush between: the first layout reports row
    // measurements (coalesced into a microtask batch), the follow-up pass applies
    // the resulting bottom pin. The live TUI renders continuously, so a one-shot
    // capture would race the pin.
    await result.renderOnce()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await result.renderOnce()
    return result.captureCharFrame()
  } finally {
    result.renderer.destroy()
  }
}

function pendingBash(id = "bash-live"): ToolEntry {
  return {
    kind: "tool",
    id,
    name: "bash", action: "shell_exec",
    presentation: { name: "Bash", detail: "bun run test" },
    status: "pending",
    timestamp: 1,
  }
}

describe("OutputWindow", () => {
  it.each([
    { width: 100, height: 12, scroll: 18, cut: 10 },
    { width: 160, height: 40, scroll: 0, cut: 0 },
    { width: 80, height: 24, scroll: 20, cut: 0 },
    { width: 80, height: 24, scroll: -1, cut: 0 },
    { width: 80, height: 24, scroll: 21, cut: 0, inline: true },
  ])("keeps visible output through the last live tail and the full result at $width x $height, scroll $scroll", async ({ width, height, scroll, cut, inline }) => {
    const tool: ToolEntry = { ...pendingBash(), presentation: width === 80
      ? { name: "Bash", summary: "bun run test", detail: "x".repeat(207) }
      : { name: "Bash", detail: "bun run test" } }
    const output = Array.from({ length: 160 }, (_, index) => `output line ${index + 1}`)
    if (inline) output[21] = "y".repeat(207)
    // The line at the top repeats later, but its neighbours distinguish it.
    output[126] = "output line 27"
    const [streaming, setStreaming] = createSignal<StreamingText>({ [tool.id]: { content: output.slice(0, 120).join("\n") } })
    const snapshot = (entry: ToolEntry) => transcriptOf(width === 160 ? [
      { kind: "text", id: "above", content: "above\n".repeat(42), timestamp: 0 }, entry,
      { kind: "text", id: "below", content: "below\n".repeat(10), timestamp: 2 },
    ] : [entry]).visibleRange()
    const { view, set } = makeView(snapshot(tool))
    const result = await mountOutputWindow([], height, streaming, "chat", undefined, view, false, undefined, width)
    const lines = () => result.captureCharFrame().split("\n").map(line => line.match(/output line \d+/)?.[0])
    try {
      await result.flush()
      const commandRow = () => result.captureCharFrame().split("\n").findIndex(line => line.includes("bun run test"))
      const row = commandRow()
      expect(row).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(8, row)
      await result.flush()
      const first = lines().findIndex(Boolean)
      if (scroll <= 0) expect(first).toBeGreaterThan(0)
      for (let i = 0; i < (scroll < 0 ? first - 1 : scroll); i++) await result.mockMouse.scroll(2, 2, "down")
      await result.flush()
      const before = lines()
      if (scroll === 18) expect(before[0]).toBe("output line 27")
      if (scroll === 20) expect(before[0]).toBeDefined()
      if (scroll < 0) expect(before[1]).toBe("output line 21")
      if (scroll === 0) expect(before[first]).toBe("output line 21")
      const heading = commandRow()
      setStreaming({ [tool.id]: { content: output.join("\n") } })
      await result.renderOnce()
      expect(lines()).toEqual(before)
      expect(commandRow()).toBe(heading)
      const settled = { ...tool, status: "completed" as const, content: output.slice(cut).join("\n") }
      batch(() => {
        setStreaming({})
        set(snapshot(inline ? settled : { ...settled, content: output.join("\n"), contentOmittedLines: output.length - cut }))
      })
      await result.renderOnce()
      expect(lines()).toEqual(before)
      expect(commandRow()).toBe(heading)
      if (!inline) {
        set(snapshot(settled))
        await result.renderOnce()
      }
      // The extra output above these lines takes the place of the heading.
      const depth = before.findIndex(Boolean)
      expect(depth).toBeGreaterThanOrEqual(0)
      expect(lines().slice(depth)).toEqual(before.slice(depth))
      await result.flush()
      expect(lines().slice(depth)).toEqual(before.slice(depth))
    } finally { result.renderer.destroy() }
  })

  it("clips a growing image sibling in the first painted frame without losing transcript extent", async () => {
    const { chunks, stdout, nativeSession } = captureNativeOutput(20, 12)
    const [height, setHeight] = createSignal(2)
    const pixels = NativeImage.fromRgba(new Uint8Array(80 * 80 * 4).fill(255), 80, 80)
    let scrollbox: ScrollBoxRenderable | undefined
    let first: ImageRenderable | undefined
    let second: ImageRenderable | undefined
    let following: TextRenderable | undefined
    const result = await testRender(() => <scrollbox ref={(node) => { scrollbox = node }} width={20} height={12} viewportCulling={false}>
      <ImageClipBottomProvider value={() => 6}>
        <ImageClip>
          <image ref={(node) => { first = node }} source={pixels} width={10} height={height()} flexShrink={0} protocol="kitty" fit="fill" />
        </ImageClip>
        <ImageClip>
          <image ref={(node) => { second = node }} source={pixels} width={10} height={6} flexShrink={0} protocol="kitty" fit="fill" />
        </ImageClip>
        <text ref={(node) => { following = node }} height={1} flexShrink={0}>FOLLOWING</text>
        <box height={40} flexShrink={0} />
      </ImageClipBottomProvider>
    </scrollbox>, { width: 20, height: 12, stdout, nativeSession, bufferedOutput: "stdout", exitSignals: [], useMouse: false })
    try {
      await result.renderer.setupTerminal()
      if (!first || !second || !following || !scrollbox) throw new Error("Missing transcript images")
      await Promise.all([first.loadPromise, second.loadPromise])
      await result.renderOnce()
      await result.renderOnce()
      const before = { following: following.y, extent: scrollbox.scrollHeight }
      expect(before).toEqual({ following: 8, extent: 49 })
      chunks.length = 0
      setHeight(5)
      await result.renderOnce()
      await nativeSession.idle()
      const placements = Buffer.concat(chunks).toString().split("\x1b_G")
        .filter((command) => command.startsWith("a=p,"))
        .map((command) => Number(/(?:^|,)r=(\d+)/.exec(command)?.[1]))
      expect(placements).toEqual([5, 1])
      expect(second.y).toBe(5)
      expect(following.y).toBe(before.following + 3)
      expect(scrollbox.scrollHeight).toBe(before.extent + 3)
    } finally {
      await result.dispose()
      pixels.dispose()
    }
  })

  it("keeps loaded queued images scrollable without covering the timeline", async () => {
    const blocks: readonly AnyBlock[] = [
      { kind: "text", id: "timeline", content: Array.from({ length: 50 }, (_, index) => `timeline line ${index + 1}`).join("\n"), timestamp: 1 },
      { kind: "userMessage", id: "queued-pictures", content: "Queued [Image #1] [Image #2] [Image #3]", pending: true, injected: false, timestamp: 2,
        images: Array.from({ length: 3 }, () => ({ mediaType: "image/png", data: twoColorPng(128, 96) })) },
    ]
    const result = await mountOutputWindow(blocks, 30)
    const descendants = (node: BaseRenderable): BaseRenderable[] => [node, ...node.getChildren().flatMap(descendants)]
    try {
      await result.renderOnce()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const images = descendants(result.renderer.root).filter((node): node is ImageRenderable => node instanceof ImageRenderable)
      await Promise.all(images.map((image) => image.loadPromise))
      for (let pass = 0; pass < 4; pass++) await result.renderOnce()
      expect(images).toHaveLength(3)
      expect(result.captureCharFrame()).toContain("timeline line 50")
      const boxes = descendants(result.renderer.root).filter((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)
      expect(boxes).toHaveLength(2)
      const dock = boxes[1]!
      expect(dock.height).toBeLessThanOrEqual(15)
      expect(dock.scrollHeight).toBeGreaterThan(dock.height)
      dock.scrollTo({ x: 0, y: 0 })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Queued [Image #1]")
    } finally { result.renderer.destroy() }
  })
  // Every estimate says one row per block while each paragraph block lays out
  // in six. A window the landing reads is a new generation, so every row above
  // the card corrects while it mounts, over many frames; a window that already
  // holds the card keeps its measured rows. A session over the resident budget
  // mounts only the neighbourhood of the view, whose rows off screen lay out
  // without reporting their heights.
  const wide = `bun run target ${Array.from({ length: 60 }, (_, i) => `arg${i}`).join(" ")}`
  it.each([
    { placement: "in the middle", total: 150, target: 100, opened: [140, 149], read: [0, 149], command: "bun run target", height: 24, row: 12 },
    { placement: "in the middle of the window that holds it", total: 150, target: 100, opened: [0, 149], read: undefined, command: "bun run target", height: 24, row: 12 },
    { placement: "from its top when it is taller than the view", total: 150, target: 100, opened: [140, 149], read: [0, 149], command: wide, height: 8, row: 1 },
    // One blank row and five lines of narration follow the command at the tail.
    { placement: "as near the middle as the end allows", total: 150, target: 148, opened: [140, 149], read: [0, 149], command: "bun run target", height: 24, row: 17 },
    { placement: "in the middle of a long session's window that holds it", total: 1500, target: 1000, opened: [900, 1100], read: undefined, command: "bun run target", height: 24, row: 12 },
    { placement: "in the middle of a long session's window read around it", total: 1500, target: 1000, opened: [1300, 1499], read: [900, 1100], command: "bun run target", height: 24, row: 12 },
    { placement: "in the middle of a long session's tail window that holds it far above its mounted rows", total: 3001, target: 2291, opened: [2001, 3000], read: undefined, command: "bun run target", height: 24, row: 12, paragraphs: 5 },
  ])("lands a card $placement on the first painted frame and holds it there while the rows above it measure", async ({ total, target, opened, read, command, height, row, paragraphs = 3 }) => {
    const blocks = Array.from({ length: total }, (_, index): FrontendOutputBlock => index === target
      ? { ...pendingBash("target-process"), action: "shell_exec", presentation: { name: "Bash", detail: command }, status: "completed" }
      : { kind: "text", id: `t${index}`, content: Array.from({ length: paragraphs }, (_paragraph, paragraph) => `para ${index} part ${paragraph}`).join("\n\n"), timestamp: 1 })
    const whole = transcriptOf(blocks).visibleRange()!
    const window = ([start, end]: readonly number[], generation: number): TranscriptSnapshot => ({
      ...whole,
      generation,
      blocks: blocks.slice(start, end! + 1),
      window: { ...whole.window, startBlockIndex: start!, endBlockIndex: end!, hasBefore: start! > 0, hasAfter: end! < total - 1 },
      heightEstimates: heightEstimatesFromBlocks(blocks.slice(start, end! + 1), start!, false)
        .map((estimate) => ({ ...estimate, rows: 1 })),
    })
    const [snapshot, setSnapshot] = createSignal(window(opened, 1))
    const { result, setCommand } = await renderWindow({
      ...transcriptOf(blocks),
      visibleRange: snapshot,
      async loadAround() { if (read) setSnapshot(window(read, 2)) },
    }, height, 60)
    try {
      setCommand({ id: 1, type: "block", entryId: "target-process" })
      await Promise.resolve()
      await Promise.resolve()
      for (let frame = 0; frame < 12; frame++) {
        await result.renderOnce()
        const lines = result.captureCharFrame().split("\n")
        expect(lines[row]).toContain("• Bash bun run target")
        // The person asked to be at the card, so a land that reaches the end
        // does not resume following the live end.
        expect(lines.join("\n")).toContain("Latest ↓")
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    } finally {
      result.renderer.destroy()
    }
  })

  it("reveals the watched child of a tall collapsed group and reports only painted headers", async () => {
    const calls = Array.from({ length: 36 }, (_, index) => ({
      ...pendingBash(`t${index}`), action: "shell_exec" as const, status: "completed" as const,
      watchCommand: { processId: `p${index}`, lineCount: 3 }, content: `delivered ${index}`,
    }))
    const seen = new Map<string, number>()
    const view = transcriptOf([...calls, { kind: "text", id: "reply", content: "done", timestamp: 2 }])
    const { result, setCommand } = await renderWindow({
      ...view,
      markWatchSeen: (id, count) => { seen.set(id, count) },
    }, 10, 80)
    try {
      expect(seen.size).toBe(0)
      setCommand({ id: 1, type: "block", entryId: "t25" })
      await Promise.resolve()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("delivered 25")
      expect(seen.get("t25")).toBe(3)
      expect(seen.has("t1")).toBe(false)
      expect(seen.has("t35")).toBe(false)
    } finally { result.renderer.destroy() }
  })

  it("brings each named command of a group taller than the view into the frame", async () => {
    const calls = Array.from({ length: 36 }, (_, index) => ({
      ...pendingBash(`t${index}`), status: "completed" as const, presentation: { name: "Bash", detail: `cmd${index}x` },
    }))
    const { result, setCommand } = await renderWindow(transcriptOf([...calls, { kind: "text", id: "reply", content: "done", timestamp: 2 }]), 10, 80)
    try {
      for (const [index, target] of [25, 0].entries()) {
        setCommand({ id: index + 1, type: "block", entryId: `t${target}` })
        await Promise.resolve()
        await result.renderOnce()
        expect(result.captureCharFrame()).toContain(`cmd${target}x`)
      }
    } finally { result.renderer.destroy() }
  })

  it("highlights only the landed call of a tool run until a later landing replaces it or three seconds pass", async () => {
    const ranBash = (id: string, command: string): FrontendOutputBlock => ({
      ...pendingBash(id),
      action: "shell_exec",
      presentation: { name: "Bash", detail: command },
      status: "completed",
    })
    const { result, setCommand } = await renderWindow(transcriptOf([
      ranBash("first-process", "bun run targot"),
      ranBash("target-process", "bun run target"),
    ]), 20, 60)
    const theme = resolveTheme(flywheelTheme, "dark")
    // The detail splits into highlighted spans; its last word names the call.
    const background = (text: string) => result.captureSpans().lines
      .flatMap((line) => line.spans)
      .find((span) => span.text.includes(text))?.bg
    // The renderer runs on real timers; only the three-second highlight timers
    // are held, by handle, so the test can expire them without waiting and see
    // which ones the window cancelled.
    const heldTimers = new Map<unknown, () => void>()
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(realSetTimeout, {
      apply(target, _receiver, args: Parameters<typeof setTimeout>) {
        if (args[1] !== 3000) return target(...args)
        const [callback] = args
        const handle = target(() => {}, 0)
        heldTimers.set(handle, () => callback())
        return handle
      },
    }))
    const clears = spyOn(globalThis, "clearTimeout").mockImplementation(new Proxy(realClearTimeout, {
      apply(target, _receiver, args: Parameters<typeof clearTimeout>) {
        heldTimers.delete(args[0])
        return target(...args)
      },
    }))
    const land = async (id: number, entryId: string) => {
      setCommand({ id, type: "block", entryId })
      await Promise.resolve()
      await Promise.resolve()
      await result.renderOnce()
    }
    const expireHeldTimers = () => {
      const due = [...heldTimers.values()]
      heldTimers.clear()
      for (const expire of due) expire()
    }
    let destroyed = false
    try {
      expect(result.captureCharFrame()).toContain("Ran 2 commands ▸")
      expect(result.captureCharFrame()).not.toContain("bun run target")
      await land(1, "target-process")
      expect(result.captureCharFrame()).toMatch(/Ran[^]*bun run ×2 ▾[^]*bun run targot[^]*bun run target/)
      expect(background("target")?.equals(theme.backgroundElement)).toBe(true)
      expect(background("targot")?.equals(theme.backgroundElement)).toBe(false)
      expect(heldTimers.size).toBe(1)

      // The replacement cancels the first deadline, so passing it keeps the
      // new highlight; only the replacement's own deadline clears it.
      await land(2, "first-process")
      expect(background("targot")?.equals(theme.backgroundElement)).toBe(true)
      expect(background("target")?.equals(theme.backgroundElement)).toBe(false)
      expect(heldTimers.size).toBe(1)
      expireHeldTimers()
      await result.renderOnce()
      expect(background("targot")?.equals(theme.backgroundElement)).toBe(false)

      await land(3, "target-process")
      expect(heldTimers.size).toBe(1)
      result.renderer.destroy()
      destroyed = true
      expect(heldTimers.size).toBe(0)
    } finally {
      timers.mockRestore()
      clears.mockRestore()
      if (!destroyed) result.renderer.destroy()
    }
  })

  // A message search hit names a chat entry: a person's message, or an agent
  // reply whose entry produced the text block `E:<part>`.
  it("lands on a message entry far above the tail and marks that message alone", async () => {
    const reply = (id: string, word: string): FrontendOutputBlock => ({ kind: "text", id, content: Array.from({ length: 80 }, (_, line) => `${word} line ${line}`).join("\n"), timestamp: 1 })
    const { result, setCommand } = await renderWindow(transcriptOf([
      { kind: "userMessage", id: "asked", content: "where is zanzibar", timestamp: 1, pending: false, injected: false },
      reply("answered:0", "answer"),
      { kind: "userMessage", id: "later", content: "thanks", timestamp: 2, pending: false, injected: false },
      reply("closing:0", "closing"),
    ]), 12, 60)
    const theme = resolveTheme(flywheelTheme, "dark")
    const spans = () => result.captureSpans().lines.flatMap((line) => line.spans)
    const land = async (id: number, entryId: string) => {
      setCommand({ id, type: "block", entryId })
      await Promise.resolve()
      await Promise.resolve()
      await result.renderOnce()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await result.renderOnce()
    }
    try {
      expect(result.captureCharFrame()).not.toContain("zanzibar")
      await land(1, "asked")
      expect(result.captureCharFrame()).toContain("where is zanzibar")
      // The message bubble already wears the element background, so its bar marks the landing.
      const bubbleRow = result.captureSpans().lines.find((line) => line.spans.some((span) => span.text.includes("zanzibar")))
      expect(bubbleRow?.spans.find((span) => span.text.includes("┃"))?.fg.equals(theme.primary)).toBe(true)
      expect(spans().find((span) => span.text.includes("answer line"))?.bg.equals(theme.backgroundElement)).toBe(false)

      await land(2, "answered")
      expect(result.captureCharFrame()).toContain("answer line 0")
      expect(spans().find((span) => span.text.includes("answer line"))?.bg.equals(theme.backgroundElement)).toBe(true)
      expect(spans().some((span) => span.text.includes("┃") && span.fg.equals(theme.primary))).toBe(false)
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows the intro and worker only after loading, then keeps the intro above the first reply", async () => {
    const view = transcriptOf([])
    const complete = view.visibleRange()!
    const [snapshot, setSnapshot] = createSignal<TranscriptSnapshot>({
      ...complete,
      status: { kind: "loading" },
      source: { kind: "loading" },
      generation: 0,
    })
    const result = await mountOutputWindow([], 20, undefined, "chat", undefined, { ...view, visibleRange: snapshot }, true)

    try {
      await result.renderOnce()
      const loading = result.captureCharFrame()
      expect(loading).not.toContain(">_ Flywheel")
      expect(loading).not.toContain("Starting worker...")

      setSnapshot(complete)
      await result.renderOnce()
      const empty = result.captureCharFrame()
      expect(empty).toContain(">_ Flywheel (v0.0.1)")
      expect(empty).toContain("Starting worker...")

      const reply = transcriptOf([{ kind: "text", id: "reply", content: "Assistant response", timestamp: 1 }]).visibleRange()!
      setSnapshot(reply)
      await result.renderOnce()
      const populated = result.captureCharFrame()
      expect(populated).toMatch(/>_ Flywheel[^]*Assistant response/)
      expect(populated).not.toContain("Starting worker...")
      expect(reply.blocks).toHaveLength(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([
    { status: { kind: "recovery-failed" as const, message: "offline", updatedAt: 0 }, says: "Output recovery failed. The transcript may be stale." },
    { status: { kind: "unavailable" as const, notice: { id: "n", scope: "output", presentation: "transcript.unavailable", severity: "error", title: "Session history unavailable", message: "Its history cannot be read.", startedAt: 0, updatedAt: 0 } as const, diagnostic: "no metadata" }, says: "Session history unavailable. Its history cannot be read." },
  ])("says why an empty $status.kind transcript shows nothing, as a warning", async ({ status, says }) => {
    const view = transcriptOf([])
    const complete = view.visibleRange()!
    const transcript = { ...view, visibleRange: () => ({ ...complete, status }) }
    const result = await mountOutputWindow([], 20, undefined, "subagent", undefined, transcript)
    const theme = resolveTheme(flywheelTheme, "dark")

    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain(says)
      const first = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => says.startsWith(span.text.trim()) && span.text.trim().length > 0)
      expect(first?.fg.equals(theme.warning)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it.each(["workflow-agent", "subagent"] as const)("starts %s transcripts with their first entry", async (sessionKind) => {
    const frame = await renderOutputWindow([{
      kind: "userMessage",
      id: "user-1",
      content: "Inspect the session",
      timestamp: 1,
      pending: false,
      injected: false,
    }], 20, undefined, sessionKind)

    expect(frame).not.toContain(">_ Flywheel")
    expect(frame).toContain("Inspect the session")
  })

  it("keeps the explanation and queue but renders Ask User only after settlement", async () => {
    const question = { kind: "question" as const, toolUseId: "q", timestamp: 2, questions: [{ question: "Which?", choices: [{ kind: "option" as const, label: "Main" }], multiSelect: false }] }
    const blocks = (answer: FrontendOutputBlock) => transcriptOf([
      { kind: "text", id: "why", content: "Pick a branch", timestamp: 1 },
      answer,
      { kind: "userMessage", id: "queued", pending: true, injected: false, content: "Later", timestamp: 3 },
    ]).visibleRange()
    const [current, setCurrent] = createSignal(blocks(question))
    const { result } = await renderWindow({ ...transcriptOf([]), visibleRange: current }, 16, 60, "workflow-agent")
    try {
      expect(result.captureCharFrame()).toContain("Pick a branch")
      expect(result.captureCharFrame()).toContain("Later (queued)")
      expect(result.captureCharFrame()).not.toContain("Ask User")
      setCurrent(blocks({ ...question, answers: { "Which?": "Main" } }))
      await result.renderOnce()
      expect(result.captureCharFrame().match(/Ask User/g)).toHaveLength(1)
      expect(result.captureCharFrame()).toContain("Which? Main")
    } finally { result.renderer.destroy() }
  })

  it("delivers live execution output to already-mounted grouped bash rows", async () => {
    const toolUseId = "bash-live"
    const [streaming, setStreaming] = createSignal<StreamingText>({})
    const result = await mountOutputWindow([pendingBash(toolUseId)], 20, streaming)

    try {
      await result.renderOnce()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("bun run test ▸")

      setStreaming({ [toolUseId]: { content: "live line" } })
      await result.renderOnce()
      const frame = result.captureCharFrame()

      expect(frame).toContain("bun run test ▸")
      expect(frame).not.toContain("live line")
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([false, true])("renders a content-sized queue below a full scrollback (image: %s)", async (hasImage) => {
    const requested: string[] = []
    const queued = {
      kind: "userMessage" as const,
      id: "queued-image",
      content: hasImage ? "queued first line [Image #1]\nqueued second line" : "queued first line\nqueued second line",
      timestamp: 2,
      pending: true,
      injected: false,
      imageCount: hasImage ? 1 : 0,
    }
    const outputBlocks: readonly AnyBlock[] = [
      {
        kind: "text",
        id: "assistant-1",
        content: Array.from({ length: 50 }, (_, i) => `timeline line ${i + 1}`).join("\n"),
        timestamp: 1,
      },
      queued,
    ]

    const frame = await renderOutputWindow(outputBlocks, 12, undefined, "chat", async (id) => { requested.push(id) })

    expect(frame).toContain("queued first line")
    expect(requested).toEqual(hasImage ? ["userMessage:queued-image"] : [])
    const rows = frame.split("\n")
    const queuedMarkerIndex = rows.findIndex((line) => line.includes("(queued)"))
    expect(queuedMarkerIndex).toBe(10)
    expect(rows[queuedMarkerIndex]).toContain("queued second line (queued)")
    // The trailing spacer keeps the tail above the overlaid queue dock while
    // the scrollbar retains the full transcript height.
    const timelineTailIndex = rows.findIndex((line) => line.includes("timeline line 50"))
    expect(timelineTailIndex).toBeGreaterThanOrEqual(0)
    expect(queuedMarkerIndex).toBeGreaterThan(timelineTailIndex)
    expect(rows.some((line) => /[▀▄█]/.test(line.slice(-4)))).toBe(true)
  })

  it("offers Cancel on a running subagent card in a transcript that was read, and none on a completed card", async () => {
    const card = (id: string, label: string, status: "active" | "completed"): AgentGroupBlock => ({
      kind: "agentGroup", containerKind: "subagent", id, toolUseId: `${id}-call`, totalToolCount: 0, label, description: "Trace recovery",
      status, model: "gpt-6-astra high", activeStartedAt: Date.now(), linkUri: `flywheel://session/${id}`, children: [], timestamp: 1,
    })
    const fake = fakeRuntimeClient({ s1: [card("finished", "Reviewer", "completed"), card("running", "Explorer", "active")] })
    const { cache, dispose } = createRoot((disposeRoot) => ({ cache: createOutputTranscriptCache({ appService: fake.client }), dispose: disposeRoot }))
    await cache.open("s1")
    const stopChild = mock<NonNullable<RowProcessControls["onStopChild"]>>(() => {})
    const result = await mountOutputWindow([], 20, undefined, "chat", undefined, cache.bindSession(() => "s1"), true, {
      status: () => undefined, onDetach: () => {}, onStop: () => {}, onStopChild: stopChild,
    })
    try {
      await result.flush()
      const lines = result.captureCharFrame().split("\n")
      expect(lines.filter((line) => /Reviewer|Explorer/.test(line))).toHaveLength(2)
      expect(lines.find((line) => line.includes("Reviewer"))).not.toContain("Cancel")
      const row = lines.findIndex((line) => line.includes("Explorer"))
      expect(lines[row]).toContain("Cancel")
      await result.mockMouse.click(lines[row]!.indexOf("Cancel") + 1, row)
      expect(stopChild.mock.calls).toEqual([["running-call", "Explorer", { kind: "subagent", interruptible: false }]])
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("lexes only the growing end of a streamed reply in a window read with a consistency token", async () => {
    // Hot-path work count. Every runtime read carries a consistency token, so
    // the token cannot mark a window as history: the last block still grows
    // and must take the incremental lex, whose work per delta stays bounded.
    const reply = (paragraphs: number): TranscriptSnapshot => ({
      ...transcriptOf([{ kind: "text", id: "reply", content: Array.from({ length: paragraphs }, (_, i) => `Paragraph ${String(i).padStart(4, "0")} of the streamed reply.`).join("\n\n"), timestamp: 1 } satisfies TextBlock]).visibleRange()!,
      source: { kind: "historical", consistencyToken: "durable:runtime:7" },
    })
    const [snapshot, setSnapshot] = createSignal(reply(1))
    const result = await mountOutputWindow([], 20, undefined, "chat", undefined, { ...transcriptOf([]), visibleRange: () => snapshot() })
    const lexer = spyOn(marked, "lexer")
    try {
      await result.renderOnce()
      const lexedPerDelta: number[] = []
      for (let paragraphs = 2; paragraphs <= 120; paragraphs++) {
        lexer.mockClear()
        setSnapshot(reply(paragraphs))
        lexedPerDelta.push(lexer.mock.calls.reduce((sum, [input]) => sum + input.length, 0))
      }
      const early = Math.max(...lexedPerDelta.slice(10, 30))
      expect(early).toBeGreaterThan(0)
      expect(Math.max(...lexedPerDelta.slice(98))).toBeLessThanOrEqual(early)
      await result.renderOnce()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Paragraph 0119 of the streamed reply.")
    } finally {
      lexer.mockRestore()
      result.renderer.destroy()
    }
  })
})
