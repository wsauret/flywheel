import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { createRoot, createSignal } from "solid-js"
import { createComponent } from "solid-js/web"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { compileFind, type FindMatcher } from "../../../../../src/protocol/transcript/transcript-find.js"
import type { FindLanding } from "../../../../../src/tui/transcript/output-window/create-find-bar.js"
import { createMountedRowRegistry, type TranscriptLayoutSlot } from "../../../../../src/tui/transcript/output-window/output-window-scroll.js"
import type { TranscriptSnapshot } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import { terminalTranscript, toolRunDisclosureKey } from "../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { asScrollBox, fakeScrollBox, mountController, snapshotFor } from "../../../../fixtures/output-scroll-harness.js"
import { makeView, snapshot, textBlock, windowOf } from "./_output-window-transcript.js"

function matcherFor(pattern: string): FindMatcher {
  const compiled = compileFind({ pattern, regex: false, matchCase: false })
  if (compiled.kind !== "ready") throw new Error("pattern does not compile")
  return compiled.matcher
}

async function renderFind(blocks: readonly FrontendOutputBlock[], height: number, running = false) {
  const [{ OutputWindow }, { ThemeProvider, useTheme }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/transcript/output-window/output-window.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  const page = (items: readonly FrontendOutputBlock[]) => snapshot({ blocks: items, window: windowOf({ endBlockIndex: items.length - 1 }) })
  const { view, expandedToggles, set } = makeView(page(blocks))
  const [landing, setLanding] = createSignal<FindLanding>()
  let theme!: ReturnType<typeof useTheme>["theme"]
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() {
      theme = useTheme().theme
      return createComponent(TickPoolProvider, {
        get children() {
          return createComponent(OutputWindow, {
            layoutSlot: {}, transcript: view, running,
            find: { matcher: () => matcherFor("needle"), landing },
            sessionIntro: {
              moduleRows: () => [], runtimeIdentity: () => ({ version: "0.0.0-test", buildId: null }), showBuild: () => false,
              projectRoot: () => "/scratch/project", accountHome: "/scratch/home", userDataRoot: "/scratch/home/.flywheel",
              branchName: () => undefined, branchUpdating: () => false, sessionKind: () => "workflow-agent", modelLabel: () => undefined, profileName: () => "default",
              fontTipDismissed: () => false, onOpenProfile: () => {}, availableWidth: () => 60, noProviderReady: () => false,
            },
          })
        },
      })
    },
  }), { width: 60, height })
  await result.flush()
  let id = 0
  return {
    result, theme, expandedToggles,
    publish: (items: readonly FrontendOutputBlock[]) => set(page(items)),
    land: (blockId: string, occurrence: number) => setLanding({ id: ++id, blockId, occurrence }),
    close: () => setLanding(undefined),
  }
}

describe("OutputWindow find landing", () => {
  it("scrolls the target match into view with the strong highlight and opens the block's collapsed regions", async () => {
    const blocks = Array.from({ length: 40 }, (_, index) => textBlock(`b${index}`, index === 3 ? "a needle and a needle" : `filler ${index}`))
    const { result, theme, expandedToggles, land } = await renderFind(blocks, 8)
    const strong = () => result.captureSpans().lines.flatMap((line) => line.spans).filter((span) => span.bg.equals(theme.warning)).map((span) => span.text)
    try {
      expect(result.captureCharFrame()).not.toContain("needle")
      land("text:b3", 1)
      for (let frame = 0; frame < 4; frame += 1) await result.renderOnce()
      expect(result.captureCharFrame()).toContain("a needle and a needle")
      expect(strong()).toEqual(["needle"])
      expect(expandedToggles).toEqual([])

      land("tool:t1", 0)
      for (let frame = 0; frame < 2; frame += 1) await result.renderOnce()
      expect(expandedToggles).toEqual(["tool:t1#body", "tool:t1#content", "tool:t1#output"])
    } finally { result.renderer.destroy() }
  })

  it.each([true, false])("reveals an individual read for a find landing (running: %s)", async running => {
    const readOf = (id: string): FrontendOutputBlock => ({ kind: "tool", id, name: "read", action: "file_read", presentation: { name: "Read", detail: `${id} needle` }, status: "completed", timestamp: 1 })
    const blocks = [textBlock("b0", "intro"), readOf("r1"), readOf("r2")]
    const run = terminalTranscript(blocks, false).timelineBlocks[1]
    if (run?.kind !== "toolRun") throw new Error("expected a tool run")
    const { result, theme, expandedToggles, land } = await renderFind(blocks, 12, running)
    try {
      const heading = result.captureCharFrame().split("\n").findIndex(line => line.includes("2 reads"))
      expect(heading).toBeGreaterThanOrEqual(0)
      if (running) {
        await result.mockMouse.click(8, heading)
        await result.renderOnce()
      }
      expect(result.captureCharFrame()).not.toContain("r2 needle")
      land("tool:r2", 0)
      for (let frame = 0; frame < 2; frame += 1) await result.renderOnce()
      expect(expandedToggles).toContain(toolRunDisclosureKey(run))
      expect(result.captureCharFrame()).toContain("Read r1 needle, r2 needle ▾")
      expect(result.captureCharFrame()).not.toMatch(/Show all|Show preview/)
      const highlighted = result.captureSpans().lines.filter(row => row.spans.some(span => span.bg.equals(theme.warning)))
      expect(highlighted).toHaveLength(1)
      const line = highlighted[0]
      expect(line?.spans.filter(span => span.bg.equals(theme.warning)).map(span => span.text)).toEqual(["needle"])
      const before = line?.spans.slice(0, line.spans.findIndex(span => span.bg.equals(theme.warning))).map(span => span.text).join("")
      expect(before?.trim()).toBe("r2")
    } finally { result.renderer.destroy() }
  })

  it("keeps the selected occurrence highlighted as a read joins and leaves a group", async () => {
    const first = { kind: "tool", id: "one", name: "read", action: "file_read", presentation: { name: "Read", detail: "first.ts" },
      status: "completed", timestamp: 1, content: "earlier needle\nselected needle" } as const
    const next = { ...first, id: "two", presentation: { name: "Read", detail: "second.ts" }, status: "streaming", content: undefined } as const
    const { result, theme, land, publish } = await renderFind([first], 14, true)
    const highlighted = () => result.captureSpans().lines.filter(line => line.spans.some(span => span.bg.equals(theme.warning)))
      .map(line => line.spans.map(span => span.text).join("").trim())
    try {
      land("tool:one", 1)
      await result.flush()
      expect(highlighted()).toEqual(["selected needle"])
      publish([first, next])
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Read first.ts, second.ts ▾")
      expect(highlighted()).toEqual(["selected needle"])
      publish([first])
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("second.ts")
      expect(highlighted()).toEqual(["selected needle"])
    } finally { result.renderer.destroy() }
  })

  it("opens the line that holds a match, and keeps the match highlighted when its row becomes the line", async () => {
    const query = (id: string, detail: string) => ({ kind: "tool", id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail },
      status: "completed", timestamp: 1 }) as const
    const { result, theme, land, publish } = await renderFind([query("one", "find needle")], 14, true)
    const highlighted = () => result.captureSpans().lines.filter(line => line.spans.some(span => span.bg.equals(theme.warning)))
      .map(line => line.spans.map(span => span.text).join("").trim())
    try {
      land("tool:one", 0)
      await result.flush()
      expect(highlighted()).toEqual(["└ Bash find needle"])
      publish([query("one", "find needle"), query("two", "find needle")])
      await result.renderOnce()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Bash find needle ×2 ▾")
      expect(highlighted()).toEqual(["├ Bash find needle"])
      land("tool:two", 0)
      await result.flush()
      expect(highlighted()).toEqual(["└ Bash find needle"])
    } finally { result.renderer.destroy() }
  })

  it("lands a hidden watch event match on its command's disclosed output", async () => {
    const watch = { processId: "p", lineCount: 1003 }
    const delivery = (id: string, message: string, lineCount: number): FrontendOutputBlock => ({
      kind: "system", id, timestamp: 2, message, watch: { ...watch, lineCount, description: "tests", toolUseId: "t", kind: "event" },
    })
    const blocks: FrontendOutputBlock[] = [
      { kind: "tool", id: "t", name: "bash", action: "shell_exec", status: "completed", timestamp: 1, presentation: { name: "Bash", detail: "tests" }, watchCommand: watch, content: "first needle\nsecond needle and needle" },
      { kind: "tool", id: "other", name: "bash", action: "shell_exec", status: "completed", timestamp: 1, presentation: { name: "Bash", detail: "build" } },
      textBlock("b", "done"),
      delivery("early", "early needle", 1),
      delivery("first", "first needle", 1002),
      delivery("second", "second needle and needle", 1003),
    ]
    const { result, theme, expandedToggles, land, close } = await renderFind(blocks, 16)
    try {
      expect(result.captureCharFrame()).toContain("Ran 2 commands ▸")
      for (const [id, occurrence, prefix] of [["first", 0, "first "], ["second", 0, "second "], ["second", 1, "second needle and "], ["early", 0, "early "]] as const) {
        land(`system:${id}`, occurrence)
        for (let frame = 0; frame < 3; frame += 1) await result.renderOnce()
        const lines = result.captureSpans().lines.filter(line => line.spans.some(span => span.bg.equals(theme.warning)))
        expect(lines).toHaveLength(1)
        const spans = lines[0]?.spans ?? []
        expect(spans.filter(span => span.bg.equals(theme.warning)).map(span => span.text)).toEqual(["needle"])
        expect(spans.slice(0, spans.findIndex(span => span.bg.equals(theme.warning))).map(span => span.text).join("")).toEndWith(prefix)
        expect(result.captureCharFrame().match(/needle/g)).toHaveLength(id === "early" ? 4 : 3)
      }
      expect(expandedToggles).toContain("tool:t#output")
      expect(result.captureCharFrame()).toContain("1000 lines omitted")
      close()
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("early needle")
    } finally { result.renderer.destroy() }
  })

  it("reveals the native body of a session message in a closed group", async () => {
    const blocks: FrontendOutputBlock[] = [
      { kind: "tool", id: "t", name: "bash", action: "shell_exec", status: "completed", timestamp: 1, presentation: { name: "Bash", detail: "tests" } },
      { kind: "userMessage", id: "m", timestamp: 2, content: "needle", from: { sessionId: "s", name: "chat", relation: "sibling" }, pending: false, injected: false },
    ]
    const { result, theme, land } = await renderFind(blocks, 12)
    try {
      land("userMessage:m", 0)
      for (let frame = 0; frame < 3; frame += 1) await result.renderOnce()
      expect(result.captureSpans().lines.flatMap(line => line.spans).filter(span => span.bg.equals(theme.warning)).map(span => span.text)).toEqual(["needle"])
    } finally { result.renderer.destroy() }
  })

  it("scrolls to a match on a later line of a reply taller than the viewport", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `${index + 1}. line ${index + 1} needle`)
    const blocks = [textBlock("b0", "intro"), textBlock("b1", lines.join("\n")), textBlock("b2", "outro")]
    const { result, theme, land } = await renderFind(blocks, 20)
    const strongLines = () => result.captureSpans().lines.filter((line) => line.spans.some((span) => span.bg.equals(theme.warning)))
    try {
      land("text:b1", 99)
      for (let frame = 0; frame < 6; frame += 1) await result.renderOnce()
      expect(result.captureCharFrame()).toContain("line 100 needle")
      expect(strongLines().map((line) => line.spans.map((span) => span.text).join("").trim())).toEqual(["100. line 100 needle"])
    } finally { result.renderer.destroy() }
  })

  it("marks the whole block, and paints no other occurrence as current, when its rendered text cannot show the target occurrence", async () => {
    const blocks = [textBlock("b0", "a needle: see [the docs](https://needle.example)"), ...Array.from({ length: 10 }, (_, index) => textBlock(`f${index}`, `filler ${index}`))]
    const { result, theme, land } = await renderFind(blocks, 12)
    const spans = () => result.captureSpans().lines.flatMap((line) => line.spans)
    try {
      land("text:b0", 1)
      for (let frame = 0; frame < 4; frame += 1) await result.renderOnce()
      expect(spans().filter((span) => span.bg.equals(theme.backgroundElement)).map((span) => span.text).join("")).toContain("see the docs")
      expect(spans().filter((span) => span.bg.equals(theme.warning))).toEqual([])
    } finally { result.renderer.destroy() }
  })

  it("scrolls to a match that shows after its landing when rows were inserted above the block meanwhile", async () => {
    const blocks = Array.from({ length: 60 }, (_, index) => textBlock(`b${index}`, `filler ${index}`))
    const { result, land, publish } = await renderFind(blocks, 8)
    try {
      land("text:b30", 0)
      for (let frame = 0; frame < 4; frame += 1) await result.renderOnce()
      const loaded = textBlock("b30", `${Array.from({ length: 30 }, (_, line) => `line ${line}\n\n`).join("")}the needle`)
      const inserted = Array.from({ length: 5 }, (_, index) => textBlock(`script${index}`, `call ${index}`))
      publish([...blocks.slice(0, 10), ...inserted, ...blocks.slice(10, 30), loaded, ...blocks.slice(31)])
      for (let frame = 0; frame < 6; frame += 1) await result.renderOnce()
      expect(result.captureCharFrame()).toContain("the needle")
    } finally { result.renderer.destroy() }
  })

  it("leaves the scroll position alone when the find closes while the target's page loads", async () => {
    const blocks = Array.from({ length: 40 }, (_, index) => textBlock(`b${index}`, index === 3 ? "a needle" : `filler ${index}`))
    const { result, land, close } = await renderFind(blocks, 8)
    try {
      land("text:b3", 0)
      close()
      for (let frame = 0; frame < 4; frame += 1) await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("needle")
    } finally { result.renderer.destroy() }
  })
})

describe("createOutputScrollController landing focus", () => {
  it("centres the row a landing names within its block, not the block", () => {
    // 20 blocks of 8 laid-out rows = 160 content rows; viewport 10.
    const slot: TranscriptLayoutSlot = {}
    const [snap] = createSignal<TranscriptSnapshot | undefined>(snapshotFor("gen-1", 20))
    createRoot((dispose) => {
      const controller = mountController(slot, snap, {
        mountedRows: { ...createMountedRowRegistry(), layoutRows: (blockIndex) => ({ top: blockIndex * 8, height: 8 }) },
      })
      const box = fakeScrollBox()
      controller.attach(asScrollBox(box))
      box.scrollHeight = 160
      box.frame(16)
      controller.toBlock(10)
      box.frame(16)
      expect(box.scrollTop).toBe(80 - 1) // the block's middle at the viewport's middle
      controller.toBlock(10, () => 6)
      box.frame(16)
      expect(box.scrollTop).toBe(80 + 6 - 5) // row 6 of the block at the viewport's middle
      dispose()
    })
  })
})
