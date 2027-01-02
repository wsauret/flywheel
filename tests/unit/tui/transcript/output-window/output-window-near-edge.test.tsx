/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "../../../../helpers/tui-render.js"
import { describe, expect, it, spyOn } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { createComponent } from "solid-js/web"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createOutputTranscriptCache } from "../../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import type { LoadPageResult, OutputTranscriptView } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import type { OutputWindowCommand } from "../../../../../src/tui/transcript/output-window/output-window.js"
import type { TranscriptFollow } from "../../../../../src/tui/transcript/output-window/transcript-follow.js"
import type { TranscriptLayoutSlot } from "../../../../../src/tui/transcript/output-window/output-window-scroll.js"
import { wheelProfileFor } from "../../../../../src/tui/transcript/output-window/output-window-wheel.js"
import { DEFAULT_ESTIMATE } from "../../../../../src/tui/transcript/transcript-store/output-height-estimates.js"
import { fakeRuntimeClient, flushRecovery, liveView, rangeOk, toolEntry } from "../../hooks/_output-transcript-cache-fixtures.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { scrollFrameHook } from "../../../../helpers/scroll-frame-hook.js"
import { makeView, snapshot, textBlock, windowOf } from "./_output-window-transcript.js"

function questionBlock(toolUseId: string): FrontendOutputBlock {
  return { kind: "question", toolUseId, questions: [{ question: "Continue?", choices: [], multiSelect: false }], timestamp: 1 }
}

/** Consecutive completed reads, which the terminal folds into one row. */
const reads = (count: number, start = 0) => Array.from({ length: count }, (_, i) => toolEntry(`read${start + i}`))

async function renderWindow(
  view: OutputTranscriptView,
  onNearEdge: (direction: "older" | "newer") => Promise<LoadPageResult> | void,
  command?: () => OutputWindowCommand | undefined,
  layoutSlot: TranscriptLayoutSlot = {},
): Promise<{ scrollbox: ScrollBoxRenderable; result: Awaited<ReturnType<typeof testRender>> }> {
  const [{ OutputWindow }, { ThemeProvider }] = await Promise.all([
    import("../../../../../src/tui/transcript/output-window/output-window.js"),
    import("../../../../../src/tui/context/theme.js"),
  ])
  let scrollbox!: ScrollBoxRenderable
  const result = await testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(OutputWindow, {
          layoutSlot,
          transcript: view,
          running: false,
          // One row per report on every host: these tests count rows.
          wheel: wheelProfileFor("darwin", {}),
          captureScrollbox: (el: ScrollBoxRenderable) => { scrollbox = el },
          onNearEdge,
          get command() { return command?.() },
          sessionIntro: {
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
          },
        })
      },
    }),
    { width: 60, height: 8 },
  )
  await result.flush()
  return { scrollbox, result }
}


describe("OutputWindow near-edge paging", () => {
  it("jumps from the tail to Home and then to a distant thumb position without walking intervening pages", async () => {
    const fake = fakeRuntimeClient({ chat: Array.from({ length: 4096 }, (_, i) => textBlock(`b${i}`, `answer ${i}`)) })
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client }) }))
    output.retain("chat")
    await output.open("chat")
    const [command, setCommand] = createSignal<OutputWindowCommand>()
    const edges: string[] = []
    const { result, scrollbox } = await renderWindow(output.bindSession(() => "chat"), direction => { edges.push(direction) }, command)
    try {
      setCommand({ id: 1, type: "top" })
      await flushRecovery()
      await result.flush()
      expect(fake.outputWindowRequests()[1]?.request.range).toMatchObject({ anchor: { kind: "atIndex", blockIndex: 0 }, maxBlocks: 128 })
      expect(scrollbox.scrollTop).toBe(0)
      expect(output.visibleRange("chat")?.window.startBlockIndex).toBe(0)
      const bar = scrollbox.verticalScrollBar
      const x = bar.x + bar.width - 1
      const middle = bar.y + Math.floor(bar.height / 2)
      await result.mockMouse.pressDown(x, bar.y)
      await result.mockMouse.moveTo(x, middle)
      await result.mockMouse.release(x, middle)
      await result.flush()
      await flushRecovery()
      await result.flush()
      const target = fake.outputWindowRequests()[2]?.request.range.anchor
      if (target?.kind !== "atIndex") throw new Error("Expected a direct thumb read")
      expect(target.blockIndex).toBeGreaterThan(1000)
      expect(target.blockIndex).toBeLessThan(3100)
      expect(result.captureCharFrame()).toContain(`answer ${target.blockIndex}`)
      expect(fake.outputWindowCalls()).toBe(3)
      expect(edges).toEqual([])
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("keeps the live end and its rows when a late older page lands after End", async () => {
    const chat: FrontendOutputBlock[] = reads(1100)
    const fake = fakeRuntimeClient({ chat })
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client }) }))
    output.retain("chat")
    await output.open("chat")
    // Fill the 64-block tail to the resident bound with live output.
    const appended = [...reads(896, chat.length), ...Array.from({ length: 40 }, (_, i) => textBlock(`tail${i}`, `tail ${i}`))]
    const start = chat.length
    chat.push(...appended)
    fake.liveDelta("chat", { visibleMessageCount: chat.length, blocks: appended.map((block, i) => ({ kind: "insert", index: start + i, blockId: blockIdentity(block), block })) })
    const [command, setCommand] = createSignal<OutputWindowCommand>()
    const { result } = await renderWindow(output.bindSession(() => "chat"), direction => output.loadPage("chat", direction), command)
    let id = 0
    try {
      expect(output.visibleRange("chat")?.blocks).toHaveLength(1000)
      for (let i = 0; i < 40 && !fake.rangeCalls().length; i++) {
        setCommand({ id: ++id, type: "page-up" })
        await result.flush()
      }
      expect(fake.rangeCalls()).toHaveLength(1)
      setCommand({ id: ++id, type: "bottom" })
      await result.flush()
      const atEnd = result.captureCharFrame()
      expect(atEnd).toContain("tail 39")

      fake.serveRange(0)
      await flushRecovery()
      await result.flush()
      expect(output.visibleRange("chat")?.window.hasAfter).toBe(false)
      expect(result.captureCharFrame()).toBe(atEnd)
      expect(fake.rangeCalls()).toHaveLength(1)

      const live = textBlock("tail40", "tail 40")
      chat.push(live)
      fake.liveDelta("chat", { visibleMessageCount: chat.length, blocks: [{ kind: "insert", index: chat.length - 1, blockId: blockIdentity(live), block: live }] })
      await new Promise((resolve) => setTimeout(resolve, 20))
      await result.flush()
      expect(result.captureCharFrame()).toContain("tail 40")
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("pages a fold past the block budget without dropping the rows below it or repeating a read", async () => {
    const chat = [...reads(1600), ...Array.from({ length: 6 }, (_, i) => textBlock(`card${i}`, `card ${i}`))]
    const fake = fakeRuntimeClient({ chat })
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client }) }))
    output.retain("chat")
    await output.open("chat")
    const [command, setCommand] = createSignal<OutputWindowCommand>()
    const shown = output.bindSession(() => "chat")
    let cuts = 0
    const { result } = await renderWindow({ ...shown, evictBefore: (blockIndex) => { cuts += 1; shown.evictBefore(blockIndex) } }, direction => output.loadPage("chat", direction), command)
    try {
      setCommand({ id: 1, type: "page-up" })
      await result.flush()
      for (let call = 0; call < 40 && call < fake.rangeCalls().length; call++) {
        fake.serveRange(call)
        await flushRecovery()
        await result.flush()
      }
      // Each page joins the fold above the cards: the reads walk to the head
      // once each, and the cards under the fold stay resident and on screen.
      const anchors = fake.rangeCalls().map(call => JSON.stringify(call.request.anchor))
      expect(new Set(anchors).size).toBe(anchors.length)
      expect(output.visibleRange("chat")?.window).toMatchObject({ startBlockIndex: 0, endBlockIndex: chat.length - 1, hasAfter: false })
      expect(result.captureCharFrame()).toContain("1600 reads")
      expect(result.captureCharFrame()).toContain("card 1")
      // The fold above the reader is its measured buffer: no frame asks to cut it.
      expect(cuts).toBe(0)
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("rejoins the live end through forward pages without a span reread after the reader turns back down", async () => {
    const chat = [...reads(1200), ...Array.from({ length: 60 }, (_, i) => textBlock(`line${i}`, `line ${i}`))]
    const fake = fakeRuntimeClient({ chat })
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client }) }))
    output.retain("chat")
    await output.open("chat")
    const [command, setCommand] = createSignal<OutputWindowCommand>()
    const { result } = await renderWindow(output.bindSession(() => "chat"), direction => output.loadPage("chat", direction), command)
    let id = 0
    let served = 0
    const requests = () => fake.rangeCalls().length + fake.outputWindowCalls()
    const settle = async () => {
      for (let step = 0, before = -1; step < 12 && before !== requests(); step++) {
        before = requests()
        while (served < fake.rangeCalls().length) fake.serveRange(served++)
        await flushRecovery()
        await result.flush()
      }
    }
    try {
      setCommand({ id: ++id, type: "top" })
      await settle()
      const anchors = () => fake.outputWindowRequests().map(read => read.request.range.anchor.kind)
      expect(anchors()).not.toContain("residentSpan")
      const live = textBlock("live", "live output")
      chat.push(live)
      fake.liveDelta("chat", { visibleMessageCount: chat.length, blocks: [{ kind: "insert", index: chat.length - 1, blockId: blockIdentity(live), block: live }] })
      await new Promise((resolve) => setTimeout(resolve, 20))
      for (let i = 0; i < 30 && output.visibleRange("chat")!.window.hasAfter; i++) {
        setCommand({ id: ++id, type: "page-down" })
        await settle()
      }
      expect(output.visibleRange("chat")?.window).toMatchObject({ endBlockIndex: chat.length - 1, hasAfter: false })
      expect(anchors()).not.toContain("residentSpan")
      setCommand({ id: ++id, type: "bottom" })
      await settle()
      expect(result.captureCharFrame()).toContain("live output")
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("uses a loaded page's multiline heights for the first viewport cover", async () => {
    const fake = fakeRuntimeClient()
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client }) }))
    output.retain("chat")
    const tail = Array.from({ length: 100 }, (_, i) => textBlock(`tail-${i}`, `tail ${i}`))
    const opening = output.open("chat")
    fake.settleTotal(0, 1100)
    fake.settleRange(0, rangeOk(tail, { startBlockIndex: 1000, endBlockIndex: 1099, hasBefore: true }))
    await opening
    const [command, setCommand] = createSignal<OutputWindowCommand>()
    const slot: TranscriptLayoutSlot = {}
    const { result, scrollbox } = await renderWindow(output.bindSession(() => "chat"), () => {}, command, slot)
    const mounts = spyOn(scrollbox, "add")
    try {
      for (let id = 1; id <= 25; id++) setCommand({ id, type: "page-up" })
      await result.flush()
      mounts.mockClear()
      const older = Array.from({ length: 1000 }, (_, i) => textBlock(`older-${i}`, `answer ${i}\n${"line\n".repeat(23)}last`))
      const paging = output.loadPage("chat", "older")
      fake.settleRange(1, rangeOk(older, { startBlockIndex: 0, endBlockIndex: 999, hasAfter: true }))
      expect(await paging).toBe("loaded")

      // A page is reconciled into the same store. Even its unmounted blocks
      // must occupy their multiline extent before the first layout measures them.
      const index = slot.heightIndex!.index
      expect(index.hasMeasured(500)).toBe(false)
      expect(index.blockIndexToRowOffset(501) - index.blockIndexToRowOffset(500)).toBe(25)
      expect(mounts.mock.calls.length).toBeGreaterThan(0)
      expect(mounts.mock.calls.length).toBeLessThan(25)
    } finally {
      mounts.mockRestore()
      result.renderer.destroy()
      dispose()
    }
  })

  it("repairs an underfilled resident window by paging older, not by re-hydrating the anchor", async () => {
    // The collapsed-window failure shape: a recovery repave left 2 resident
    // blocks at the tail of a long transcript (hasBefore=true), shorter than
    // the viewport. An afterBlock anchor hydrate can never extend the window
    // upward, so re-firing it every frame is a request storm that starves
    // older paging; the deficit must route to onNearEdge("older") instead.
    const { view } = makeView(snapshot({
      blocks: [textBlock("b283", "row 283"), textBlock("b284", "row 284")],
      totalBlocks: 285,
      window: windowOf({ startBlockIndex: 283, endBlockIndex: 284, hasBefore: true, estimatedRows: 2 }),
    }))
    const edges: string[] = []
    let hydrates = 0
    const { scrollbox, result } = await renderWindow({
      ...view,
      jumpToLatest: async () => { hydrates += 1 },
    }, (direction) => { edges.push(direction) })
    try {
      const update = scrollFrameHook(scrollbox)
      for (let i = 0; i < 5; i += 1) update(16)
      expect(edges).toContain("older")
      expect(hydrates).toBe(0)
    } finally {
      result.renderer.destroy()
    }
  })

  it("checks near-edge paging when the window changes under the same scroll offset", async () => {
    const { view, set } = makeView(snapshot({
      blocks: Array.from({ length: 100 }, (_, i) => textBlock(`b${i}`, `row ${i}`)),
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 0, endBlockIndex: 99, hasBefore: false, estimatedRows: 100 }),
    }))
    const edges: string[] = []
    const { scrollbox, result } = await renderWindow(view, (direction) => { edges.push(direction) })
    try {
      const update = scrollFrameHook(scrollbox)
      // User intent arrives ONLY through input events now (ownership inversion):
      // wheel up well into the window; a raw scrollTop write would be enforced
      // away as a layout nudge.
      // Mounted rows measure ~2 rows each (block + selection spacer), so the
      // ~200-row extent needs a deep wheel run to land near future block 45.
      for (let i = 0; i < 135; i += 1) await result.mockMouse.scroll(2, 2, "up")
      update(16)
      expect(edges).toEqual([])

      set(snapshot({
        blocks: Array.from({ length: 55 }, (_, i) => textBlock(`b${45 + i}`, `row ${45 + i}`)),
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 45, endBlockIndex: 99, hasBefore: true, estimatedRows: 55 }),
      }))
      await result.flush()
      for (let i = 0; i < 4; i += 1) update(16)

      expect(edges).toContain("older")
    } finally {
      result.renderer.destroy()
    }
  })

  it("holds the painted rows while wheel input waits for older history and cancels the wait on reversal", async () => {
    const { view, set: setSnap } = makeView(snapshot({
      blocks: Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`)),
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 40, endBlockIndex: 59, hasBefore: true, hasAfter: true, estimatedRows: 20 }),
    }))
    const edges: string[] = []
    const { scrollbox, result } = await renderWindow(view, (direction) => { edges.push(direction) })
    try {
      const update = scrollFrameHook(scrollbox)

      // The mid-history window opens anchored at its head (block 40).
      update(16)
      const initialTop = scrollbox.scrollTop
      const firstFrame = result.captureCharFrame()
      edges.length = 0
      for (let i = 0; i < 4; i += 1) await result.mockMouse.scroll(2, 2, "up")
      await result.renderOnce()
      expect(edges).toContain("older")
      expect(scrollbox.scrollTop).toBe(initialTop)
      expect(result.captureCharFrame()).toBe(firstFrame)
      await result.mockMouse.scroll(2, 2, "down")
      await result.renderOnce()
      expect(scrollbox.scrollTop).toBe(initialTop + 1)
      const reversed = result.captureCharFrame()
      setSnap(snapshot({
        blocks: Array.from({ length: 40 }, (_, i) => textBlock(`b${20 + i}`, `row ${20 + i}`)),
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 20, endBlockIndex: 59, hasBefore: true, hasAfter: true }),
      }))
      await result.flush()
      expect(result.captureCharFrame().split("\n").map(line => line.slice(0, 32))).toEqual(reversed.split("\n").map(line => line.slice(0, 32)))
    } finally {
      result.renderer.destroy()
    }
  })

  it("does not replay an already-present output command on remount", async () => {
    const blocks = Array.from({ length: 60 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`))
    const snap = snapshot({
      blocks,
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 40, endBlockIndex: 99, hasBefore: true, estimatedRows: 60 }),
    })
    const { view } = makeView(snap)
    const [command, setCommand] = createSignal<OutputWindowCommand | undefined>({ id: 1, type: "bottom" })
    const layoutSlot: TranscriptLayoutSlot = {
      scroll: {
        offset: 12,
        anchor: undefined,
        textDepth: 0,
        generation: 1,
        lastMaxScrollTop: 80,
        lastLeadingRows: 0,
        lastViewportWidth: 0,
        lastViewportRows: 0,
        // A reader parked off the tail who left it with every message seen.
        follow: createSignal<TranscriptFollow>({ kind: "detached", baseline: 100, landed: false, restoring: false }),
      },
    }
    const { result } = await renderWindow(view, () => {}, command, layoutSlot)

    try {
      const restoredOffset = layoutSlot.scroll?.offset
      if (restoredOffset === undefined) throw new Error("scroll state was not restored")
      expect(restoredOffset).toBe(12)

      setCommand({ id: 2, type: "bottom" })
      await result.flush()
      expect(layoutSlot.scroll?.offset).toBeGreaterThan(restoredOffset)
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps visible rows while Home and repeated Page Up wait for the head", async () => {
    const { view } = makeView(snapshot({
      blocks: Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`)),
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 40, endBlockIndex: 59, hasBefore: true, hasAfter: true, estimatedRows: 20 }),
    }))
    const [command, setCommand] = createSignal<OutputWindowCommand | undefined>()
    const edges: string[] = []
    const { scrollbox, result } = await renderWindow(view, (direction) => { edges.push(direction) }, command)
    try {
      const update = scrollFrameHook(scrollbox)
      const before = result.captureCharFrame()
      setCommand({ id: 1, type: "top" })
      await result.flush()
      expect(result.captureCharFrame()).toBe(before)

      edges.length = 0
      setCommand({ id: 2, type: "page-up" })
      await result.flush()
      update(16)
      expect(edges).toContain("older")

      edges.length = 0
      setCommand({ id: 3, type: "page-up" })
      await result.flush()
      update(16)
      expect(edges).toContain("older")
    } finally {
      result.renderer.destroy()
    }
  })

  it("does not re-pin to bottom when a wheel scroll races an older prepend", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => textBlock(`b${80 + i}`, `row ${80 + i}`))
    const { view, set } = makeView(snapshot({
      blocks: tail,
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 80, endBlockIndex: 99, hasBefore: true, estimatedRows: 20 }),
    }))
    const { scrollbox, result } = await renderWindow(view, () => {})
    try {
      const update = scrollFrameHook(scrollbox)
      const bottomBefore = Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height)
      expect(scrollbox.scrollTop).toBeGreaterThanOrEqual(bottomBefore - 1)

      await result.mockMouse.scroll(2, 2, "up")
      update(16) // wheel input applies on the next frame
      expect(scrollbox.scrollTop).toBeLessThan(bottomBefore)

      set(snapshot({
        blocks: [
          ...Array.from({ length: 20 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`)),
          ...tail,
        ],
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 60, endBlockIndex: 99, hasBefore: true, estimatedRows: 40 }),
      }))
      await result.flush()

      const bottomAfter = Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height)
      expect(scrollbox.scrollTop).toBeLessThan(bottomAfter)

      update(16)
      const anchoredTop = scrollbox.scrollTop
      expect(anchoredTop).toBeLessThan(bottomAfter)
      set(snapshot({
        blocks: [
          ...Array.from({ length: 20 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`)),
          ...Array.from({ length: 20 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`)),
          ...tail,
        ],
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 40, endBlockIndex: 99, hasBefore: true, estimatedRows: 60 }),
      }))
      await result.flush()
      update(16)

      // The prepended blocks start from the TUI DEFAULT_ESTIMATE, then mounted
      // rows can measure shorter and shrink the upstream extent. That correction
      // is anchor compensation, not bottom-follow intent: the viewport moves by
      // the same extent delta and remains below the bottom.
      const bottomAfterClamp = Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height)
      const upstreamExtentDelta = bottomAfterClamp - bottomAfter
      expect(scrollbox.scrollTop).toBe(anchoredTop + upstreamExtentDelta)
      expect(scrollbox.scrollTop).toBeLessThan(bottomAfterClamp)
    } finally {
      result.renderer.destroy()
    }
  })

  it("preserves explicit scroll-away through bursty tail growth and resumes follow after a bottom command", async () => {
    await createRoot(async (dispose) => {
      const sessionId = "s1"
      let clock = 1000
      const initial = Array.from({ length: 30 }, (_, i) => textBlock(`b${i}`, `row ${i}`))
      const fake = fakeRuntimeClient()
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => clock })
      cache.retain(sessionId)
      await fake.live(cache, sessionId, liveView(initial))
      const seeded = cache.visibleRange(sessionId)
      if (!seeded) throw new Error("expected a seeded snapshot")
      const estimatesBefore = seeded.heightEstimates
      const generationBefore = seeded.generation
      const [command, setCommand] = createSignal<OutputWindowCommand | undefined>()
      const view: OutputTranscriptView = cache.bindSession(() => sessionId)
      const { scrollbox, result } = await renderWindow(view, () => {}, command)
      try {
        const update = scrollFrameHook(scrollbox)
        for (let i = 0; i < 4; i += 1) await result.mockMouse.scroll(2, 2, "up")
        update(16)
        const scrolledAwayTop = scrollbox.scrollTop
        const heightBeforeBurst = scrollbox.scrollHeight

        for (let i = 0; i < 20; i += 1) {
          clock += 1
          const blockId = `b${30 + i}`
          const block = textBlock(blockId, `row ${30 + i}`)
          fake.liveDelta(sessionId, {
            visibleMessageCount: initial.length + i + 1,
            blocks: [{ kind: "insert", index: initial.length + i, blockId: `text:${blockId}`, block }],
          })
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
        await result.flush()
        update(16)

        const appended = cache.visibleRange(sessionId)
        expect(appended?.generation).toBe(generationBefore)
        expect(appended?.heightEstimates).toBe(estimatesBefore)
        expect(scrollbox.scrollTop).toBe(scrolledAwayTop)
        expect(scrollbox.scrollHeight).toBeGreaterThan(heightBeforeBurst)
        expect(scrollbox.scrollTop).toBeLessThan(Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height))

        setCommand({ id: 1, type: "bottom" })
        await result.flush()
        update(16)
        clock += 20
        const following = textBlock("b50", "row 50")
        fake.liveDelta(sessionId, {
          visibleMessageCount: 51,
          blocks: [{ kind: "insert", index: 50, blockId: "text:b50", block: following }],
        })
        await result.flush()
        update(16)
        expect(scrollbox.scrollTop).toBeGreaterThanOrEqual(Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height) - 1)
      } finally {
        result.renderer.destroy()
        dispose()
      }
    })
  })

  it("releases the retained scroll extent after an older prepend re-anchors", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => textBlock(`b${80 + i}`, `row ${80 + i}`))
    const inflatedRows = DEFAULT_ESTIMATE * 8
    const inflatedTailEstimates = tail.map((_block, offset) => ({ blockIndex: 80 + offset, rows: inflatedRows }))
    const [state, setState] = createStore({
      snap: snapshot({
        blocks: tail,
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 80, endBlockIndex: 99, hasBefore: true, estimatedRows: tail.length * inflatedRows }),
        heightEstimates: inflatedTailEstimates,
      }),
    })
    const view = {
      ...makeView(state.snap).view,
      visibleRange: () => state.snap,
      visibleMessageCount: () => state.snap.totalBlocks,
    }
    const { scrollbox, result } = await renderWindow(view, () => {})
    try {
      const retainedHeight = scrollbox.scrollHeight
      await result.mockMouse.scroll(2, 2, "up")

      setState("snap", reconcile(snapshot({
        blocks: [
          ...Array.from({ length: 20 }, (_, i) => textBlock(`b${60 + i}`, `row ${60 + i}`)),
          ...tail,
        ],
        totalBlocks: 100,
        window: windowOf({ startBlockIndex: 60, endBlockIndex: 99, hasBefore: true, estimatedRows: 40 * DEFAULT_ESTIMATE }),
      })))
      await result.flush()

      expect(scrollbox.scrollHeight).toBeLessThan(retainedHeight)
    } finally {
      result.renderer.destroy()
    }
  })

  it("does not jump to the transcript tail for a mid-history unanswered question", async () => {
    const { view } = makeView(snapshot({
      blocks: [
        ...Array.from({ length: 19 }, (_, i) => textBlock(`b${40 + i}`, `row ${40 + i}`)),
        questionBlock("ask_mid"),
      ],
      totalBlocks: 100,
      window: windowOf({ startBlockIndex: 40, endBlockIndex: 59, hasBefore: true, hasAfter: true, estimatedRows: 20 }),
    }))
    const { scrollbox, result } = await renderWindow(view, () => {})
    try {
      await result.flush()
      expect(scrollbox.scrollTop).toBeLessThan(Math.max(0, scrollbox.scrollHeight - scrollbox.viewport.height))
    } finally {
      result.renderer.destroy()
    }
  })
})
