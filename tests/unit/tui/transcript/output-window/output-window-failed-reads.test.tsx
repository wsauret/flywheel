import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createOutputTranscriptCache } from "../../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { createForegroundOutputPager } from "../../../../../src/tui/hooks/state/sessions/create-foreground-output-pager.js"
import { fakeRuntimeClient, flushRecovery, INSTANT_BACKOFF, rangeOk, rangeUnavailable } from "../../hooks/_output-transcript-cache-fixtures.js"
import { scrollFrameHook } from "../../../../helpers/scroll-frame-hook.js"
import { renderWindow, textBlock } from "./_output-window-transcript.js"

/** A resident tail of blocks 1067..1099 whose older history the runtime holds. */
async function openTail(onFailure: (cause: unknown) => void) {
  const fake = fakeRuntimeClient()
  const { dispose, output, mounted } = createRoot(cleanup => {
    const transcripts = createOutputTranscriptCache({ appService: fake.client })
    const surface = transcripts.mount({ sessionId: () => "chat", live: () => false, lifecycleActive: () => false, hydrateToHead: async () => {}, onFailure: (_id, cause) => onFailure(cause) })
    return { dispose: cleanup, output: transcripts, mounted: surface }
  })
  const opening = output.open("chat")
  fake.settleTotal(0, 1100)
  fake.settleRange(0, rangeOk(Array.from({ length: 33 }, (_, i) => textBlock(`t${1067 + i}`, `row ${1067 + i}`)), { startBlockIndex: 1067, endBlockIndex: 1099, hasBefore: true }))
  await opening
  await flushRecovery()
  return { fake, dispose, output, mounted }
}

describe("OutputWindow failed transcript reads", () => {
  it("ends a held Page Up at the loaded edge when older reads are unavailable, and reports each failed read once", async () => {
    const failures: unknown[] = []
    const { fake, dispose, output, mounted } = await openTail(() => {})
    const pager = createForegroundOutputPager({ foregroundId: () => "chat", transcriptCache: output, onFailure: (_id, cause) => { failures.push(cause) } })
    const { scrollbox, result, setCommand } = await renderWindow(mounted.view, 8, 60, "chat", false, undefined, undefined, {}, pager.pageForegroundOutput)
    try {
      const frame = scrollFrameHook(scrollbox)
      let settled = 1
      const failReads = () => { for (; settled < fake.rangeCalls().length; settled++) fake.settleRange(settled, rangeUnavailable()) }
      for (let id = 1; id <= 12 && !result.captureCharFrame().includes("row 1067"); id++) {
        setCommand({ id, type: "page-up" })
        await result.flush()
        frame(16)
        failReads()
        await flushRecovery()
        await result.flush()
        frame(16)
        await result.flush()
      }
      failReads()
      await flushRecovery()
      expect(result.captureCharFrame()).toContain("row 1067")
      expect(output.visibleRange("chat")?.window.startBlockIndex).toBe(1067)
      expect(failures.length).toBeGreaterThan(0)
      expect(failures).toHaveLength(fake.rangeCalls().length - 1)
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("keeps the intro card and the notice of an empty chat in place while its failed transcript is read again", async () => {
    const fake = fakeRuntimeClient()
    const { dispose, output } = createRoot(cleanup => ({ dispose: cleanup, output: createOutputTranscriptCache({ appService: fake.client, recoveryBackoff: INSTANT_BACKOFF }) }))
    // The failures end the first read, and the next read stays unanswered.
    fake.failOutputWindow(4)
    await expect(output.open("chat")).rejects.toThrow()
    const { result } = await renderWindow(output.bindSession(() => "chat"), 20)
    try {
      await result.flush()
      const failed = result.captureCharFrame()
      expect(failed).toContain("Output recovery failed.")
      void output.refresh("chat")
      await flushRecovery()
      await result.flush()
      expect(result.captureCharFrame()).toBe(failed)
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })

  it("ends Home at the loaded top when its window read fails, and reports it once", async () => {
    const failures: unknown[] = []
    const { fake, dispose, mounted } = await openTail(cause => { failures.push(cause) })
    const { scrollbox, result, setCommand } = await renderWindow(mounted.view)
    try {
      const frame = scrollFrameHook(scrollbox)
      expect(result.captureCharFrame()).not.toContain("row 1067")
      fake.failOutputWindow(1)
      setCommand({ id: 1, type: "top" })
      for (let k = 0; k < 4; k++) {
        await result.flush()
        frame(16)
        await flushRecovery()
      }
      await result.flush()
      expect(result.captureCharFrame()).toContain("row 1067")
      expect(failures).toHaveLength(1)
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })
})
