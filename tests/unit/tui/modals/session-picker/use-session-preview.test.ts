import { describe, expect, it, jest } from "bun:test"
import { RuntimeSilent } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeCallTimeout } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { HydratedOutputRange, RuntimeTranscriptWindow, OutputRangeRequest } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { PreviewSubject, SessionPreviewAppService, SessionPreviewReader } from "../../../../../src/tui/modals/session-picker/use-session-preview.js"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"

const { createRoot, createSignal } = await import("solid-js")
const { newerOf, shownOf } = await import("../../../../../src/protocol/runtime/reading.js")
const { useSessionPreview } = await import("../../../../../src/tui/modals/session-picker/use-session-preview.js")

const laneDebounce = (): Promise<void> => Bun.sleep(1)
const flushMicrotasks = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve() }

interface PendingRangeCall {
  readonly sessionId: string
  readonly request: OutputRangeRequest
  readonly resolve: (range: HydratedOutputRange) => void
  readonly reject: (error: Error) => void
}

function createFakeAppService() {
  const calls: PendingRangeCall[] = []
  const lanes = fakeLanes()
  const client: SessionPreviewAppService = {
    onLane: lanes.onLane,
    query: ({ sessionId, request }) => {
      let resolveCall: (range: HydratedOutputRange) => void = () => {}
      let rejectCall: (error: Error) => void = () => {}
      const promise = new Promise<HydratedOutputRange>((resolve, reject) => { resolveCall = resolve; rejectCall = reject })
      calls.push({ sessionId, request, resolve: resolveCall, reject: rejectCall })
      return promise
    },
  }

  return {
    subject: (sessionId: string | undefined): PreviewSubject | undefined => sessionId === undefined ? undefined : { id: sessionId, sessionId, client: () => client },
    calls,
    lanes,
    settle: (index: number, range: HydratedOutputRange) => {
      const call = calls.at(index)
      if (!call) throw new Error(`missing outputRange call ${index}`)
      call.resolve(range)
    },
  }
}

function textBlock(id: string, content: string): FrontendOutputBlock {
  return { kind: "text", id, content, timestamp: 1 }
}

function windowFor(blocks: readonly FrontendOutputBlock[]): RuntimeTranscriptWindow {
  return {
    startBlockIndex: blocks.length > 0 ? 0 : null,
    endBlockIndex: blocks.length > 0 ? blocks.length - 1 : null,
    hasBefore: false,
    hasAfter: false,
    contentBytes: blocks.reduce((total, block) => total + blockContent(block).length, 0),
  }
}

function rangeOk(blocks: readonly FrontendOutputBlock[]): Extract<HydratedOutputRange, { kind: "ok" }> {
  return {
    kind: "ok",
    consistencyToken: "test:v1",
    anchor: { kind: "tail" },
    window: windowFor(blocks),
    blocks,
    streamingToolText: {}, streamingOutputChars: 0,
  }
}

function rangeUnavailable(): HydratedOutputRange {
  return {
    kind: "unavailable",
    consistencyToken: null,
    anchor: { kind: "tail" },
    window: windowFor([]),
    unavailable: {
      title: "Unavailable",
      message: "Preview unavailable",
      diagnostic: "missing snapshot",
    },
  }
}

function blockContent(block: FrontendOutputBlock): string {
  return block.kind === "text" || block.kind === "userMessage" || block.kind === "thinking" ? block.content : ""
}

/** What the hook holds, with its messages at hand. */
function previewOf(...input: Parameters<typeof useSessionPreview>) {
  const { held } = useSessionPreview(...input)
  return () => ({ held: held(), kind: held().kind, blocks: shownOf(held())?.blocks ?? [], streamingToolText: shownOf(held())?.streamingToolText, newer: newerOf(held())?.kind })
}

describe("useSessionPreview", () => {
  it("reads the newest messages at once, and holds them while another chat is read", async () => {
    await createRoot(async (dispose) => {
      try {
        const [selected, setSelected] = createSignal<string | undefined>("a")
        const fake = createFakeAppService()
        const preview = previewOf(() => fake.subject(selected()), () => 6)
        await flushMicrotasks()
        expect(preview().kind).toBe("reading")
        expect(fake.calls).toHaveLength(1)
        expect(fake.calls[0]).toMatchObject({ sessionId: "a", request: { anchor: { kind: "tail" }, maxBlocks: 6 } })
        expect(fake.lanes.listeners).toBe(1)
        fake.settle(0, rangeOk([textBlock("a", "old")]))
        await flushMicrotasks()
        expect(preview()).toMatchObject({ held: { kind: "ready", scope: "a", current: true } })
        expect(preview().blocks.map(blockContent)).toEqual(["old"])

        setSelected("c")
        await flushMicrotasks()
        expect(preview().held).toMatchObject({ kind: "ready", scope: "a", current: false, newer: { kind: "reading" } })
        expect(preview().blocks.map(blockContent)).toEqual(["old"])
        expect(fake.calls[1]?.request.anchor).toEqual({ kind: "tail" })

        setSelected(undefined)
        expect(preview().kind).toBe("idle")
      } finally {
        dispose()
      }
    })
  })

  it("recovers a silent preview without a new lane and stops retrying when the cursor moves", async () => {
    jest.useFakeTimers()
    try {
      await createRoot(async (dispose) => {
        try {
          const [selected, setSelected] = createSignal("a")
          const fake = createFakeAppService()
          const preview = previewOf(() => fake.subject(selected()), () => 4)
          const silence = new RuntimeSilent(RuntimeCallTimeout.forDeadline(12_000))
          await flushMicrotasks()
          fake.calls[0]?.reject(silence)
          await flushMicrotasks()
          expect(preview().kind).toBe("delayed")
          jest.advanceTimersByTime(1_000)
          fake.settle(1, rangeOk([textBlock("a", "awake")]))
          await flushMicrotasks()
          expect(preview().blocks.map(blockContent)).toEqual(["awake"])

          setSelected("b")
          fake.calls[2]?.reject(silence)
          await flushMicrotasks()
          setSelected("c")
          jest.advanceTimersByTime(1_000)
          expect(fake.calls.map(call => call.sessionId)).toEqual(["a", "a", "b", "c"])
        } finally { dispose() }
      })
    } finally { jest.useRealTimers() }
  })

  it("discards a slow earlier response after a newer selection is scheduled", async () => {
    await createRoot(async (dispose) => {
      const [selected, setSelected] = createSignal<string | undefined>("a")
      const fake = createFakeAppService()
      const preview = previewOf(() => fake.subject(selected()), () => 4, 0)

      await flushMicrotasks()
      await laneDebounce()
      expect(fake.calls).toHaveLength(1)

      setSelected("b")
      await flushMicrotasks()
      await laneDebounce()
      expect(fake.calls).toHaveLength(2)

      fake.settle(1, rangeOk([textBlock("b", "new")]))
      await flushMicrotasks()
      fake.settle(0, rangeOk([textBlock("a", "old")]))
      await flushMicrotasks()

      expect(preview()).toMatchObject({ kind: "ready", newer: undefined })
      expect(preview().blocks.map(blockContent)).toEqual(["new"])
      dispose()
    })
  })

  it("reads once per lane, never for geometry or equal-id catalog replacements, and holds failed recovery", async () => {
    await createRoot(async (dispose) => {
      const [selected, setSelected] = createSignal({ id: "a" })
      const [height, setHeight] = createSignal(4)
      const fake = createFakeAppService()
      const preview = previewOf(() => fake.subject(selected().id), height, 0)
      await flushMicrotasks()
      await laneDebounce()
      const streamingToolText = { running: { content: "held process output" } }
      fake.settle(0, { ...rangeOk([textBlock("a", "held")]), streamingToolText })
      await flushMicrotasks()
      setHeight(20)
      setSelected({ id: "a" })
      await laneDebounce()
      expect(fake.calls).toHaveLength(1)
      expect(preview()).toMatchObject({ kind: "ready", newer: undefined })

      fake.lanes.open()
      expect(preview().blocks.map(blockContent)).toEqual(["held"])
      expect(preview().streamingToolText).toEqual(streamingToolText)
      await laneDebounce()
      fake.calls.at(1)?.reject(new Error("lane failed"))
      await flushMicrotasks()
      expect(preview()).toMatchObject({ kind: "ready", newer: "failed" })
      expect(preview().blocks.map(blockContent)).toEqual(["held"])
      expect(preview().streamingToolText).toEqual(streamingToolText)
      fake.lanes.open()
      await laneDebounce()
      fake.settle(2, rangeUnavailable())
      await flushMicrotasks()
      expect(preview().blocks.map(blockContent)).toEqual(["held"])
      expect(preview().streamingToolText).toEqual(streamingToolText)
      dispose()
      expect(fake.lanes.listeners).toBe(0)
    })
  })

  it("waits for a lane when selection changes while detached and ignores a disposed response", async () => {
    await createRoot(async (dispose) => {
      const fake = createFakeAppService()
      const [selected, setSelected] = createSignal("a")
      const preview = previewOf(() => fake.subject(selected()), () => 4, 0)
      await flushMicrotasks()
      await laneDebounce()
      expect(fake.calls).toHaveLength(1)
      fake.lanes.end()
      setSelected("b")
      await flushMicrotasks()
      await laneDebounce()
      expect(fake.calls).toHaveLength(1)
      fake.lanes.open()
      await laneDebounce()
      expect(fake.calls).toHaveLength(2)
      expect(fake.calls[1]?.sessionId).toBe("b")
      dispose()
      fake.settle(1, rangeOk([textBlock("late", "disposed")]))
      await flushMicrotasks()
      expect(preview().blocks).toEqual([])
    })
  })

  it("recovers the exact resident identities instead of replacing them with a disjoint new tail", async () => {
    await createRoot(async (dispose) => {
      const fake = createFakeAppService()
      const preview = previewOf(() => fake.subject("a"), () => 2, 0)
      await flushMicrotasks()
      await laneDebounce()
      const held = [textBlock("old-1", "reading"), textBlock("old-2", "place")]
      fake.settle(0, rangeOk(held))
      await flushMicrotasks()
      fake.lanes.open()
      await laneDebounce()
      const call = fake.calls.at(1)
      if (!call) throw new Error("missing recovery")
      expect(call.request.anchor).toEqual({ kind: "residentSpan", blockIds: ["text:old-1", "text:old-2"], candidates: [] })
      const anchor = call.request.anchor
      if (anchor.kind !== "residentSpan") throw new Error("expected protected read")
      fake.settle(1, {
        ...rangeOk(held), anchor,
        window: { ...windowFor(held), startBlockIndex: 100, endBlockIndex: 101, hasAfter: true },
        membership: anchor.blockIds.map((blockId, i) => ({ blockId, index: 100 + i })),
      })
      await flushMicrotasks()
      expect(preview()).toMatchObject({ kind: "ready", newer: undefined })
      expect(preview().blocks.map(blockContent)).toEqual(["reading", "place"])
      dispose()
    })
  })

  it("holds the current reading when the reader moves outside a pending recovery", async () => {
    await createRoot(async (dispose) => {
      const fake = createFakeAppService()
      const [reader, setReader] = createSignal<SessionPreviewReader>()
      const preview = previewOf(() => fake.subject("subject"), () => 1, 0, reader)
      await flushMicrotasks()
      await laneDebounce()
      const held = [textBlock("a", "first reading"), textBlock("b", "current reading")]
      fake.settle(0, rangeOk(held))
      await flushMicrotasks()
      setReader({ kind: "residentSpan", blockIds: ["text:a"], candidates: [] })
      fake.lanes.open()
      await laneDebounce()
      const call = fake.calls[1]
      if (!call) throw new Error("missing recovery")
      expect(call.request.anchor).toEqual({ kind: "residentSpan", blockIds: ["text:a"], candidates: [] })
      setReader({ kind: "residentSpan", blockIds: ["text:b"], candidates: [] })
      const recovered = await hydrateDerivedOutputRange({ ...indexOutputBlocks(held), consistencyToken: "v1" }, call.request)
      if (recovered.kind !== "ok") throw new Error("expected recovered history")
      expect(recovered.blocks.map(blockContent)).toEqual(["first reading"])
      fake.settle(1, recovered)
      await flushMicrotasks()
      expect(preview().blocks).toBe(held)
      expect(preview()).toMatchObject({ kind: "ready", newer: "failed" })
      expect(fake.calls).toHaveLength(2)
      dispose()
    })
  })

  it("maps unavailable output and empty ok ranges to preview states", async () => {
    await createRoot(async (dispose) => {
      const [selected, setSelected] = createSignal<string | undefined>("a")
      const fake = createFakeAppService()
      const preview = previewOf(() => fake.subject(selected()), () => 4, 0)

      await flushMicrotasks()
      await laneDebounce()
      fake.settle(0, rangeUnavailable())
      await flushMicrotasks()
      expect(preview().held).toMatchObject({ kind: "failed", cause: { message: "Preview unavailable" } })

      setSelected("b")
      await flushMicrotasks()
      await laneDebounce()
      fake.settle(1, rangeOk([]))
      await flushMicrotasks()

      expect(preview()).toMatchObject({ kind: "ready", newer: undefined })
      expect(preview().blocks).toEqual([])
      dispose()
    })
  })
})
