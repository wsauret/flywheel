import { describe, expect, it, jest } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createOutputTranscriptCache } from "../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { createBackgroundHydration } from "../../../../src/tui/hooks/transcript/create-background-hydration.js"
import { createForegroundOutputPager } from "../../../../src/tui/hooks/state/sessions/create-foreground-output-pager.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import type { OutputDelta } from "../../../../src/protocol/transcript/output-protocol-types.js"
import { content, fakeRuntimeClient, flushRecovery, rangeOk, rangeUnavailable, seedTail, textBlock } from "./_output-transcript-cache-fixtures.js"

const run = (scenario: (dispose: () => void) => Promise<void>): Promise<void> => createRoot(async (dispose) => { try { await scenario(dispose) } finally { dispose() } })

function setupMounted() {
  const blocks = Array.from({ length: 90 }, (_, index) => textBlock(`b${index}`, `line ${index}`))
  const fake = fakeRuntimeClient({ s1: blocks })
  const cache = createOutputTranscriptCache({ appService: fake.client })
  const [sessionId, show] = createSignal<string | undefined>("s1")
  const failures: unknown[] = []
  const onFailure = (_id: string, cause: unknown) => { failures.push(cause) }
  const hydration = createBackgroundHydration({ transcriptCache: cache, residentBlockBudget: 1000 })
  const mount = cache.mount({ sessionId, live: () => false, lifecycleActive: () => true, hydrateToHead: hydration.hydrateToHead, onFailure })
  const pager = createForegroundOutputPager({ foregroundId: sessionId, transcriptCache: cache, onFailure })
  return { cache, blocks, fake, failures, mount, pager, show }
}

function edit(index: number, value: string): OutputDelta {
  const block = textBlock(`b${index}`, value)
  return { visibleMessageCount: 90, blocks: [{ kind: "upsert", index, blockId: blockIdentity(block), block }] }
}

describe("createOutputTranscriptCache failed reads", () => {
  it("keeps a page queued behind a refresh and shares it with the reader", async () => {
    await run(async () => {
      const blocks = Array.from({ length: 90 }, (_, index) => textBlock(`b${index}`, `line ${index}`))
      const fake = fakeRuntimeClient({ s1: blocks })
      const cache = createOutputTranscriptCache({ appService: fake.client })
      await cache.open("s1")
      const refresh = cache.refresh("s1")
      const background = cache.loadPage("s1", "older")
      await refresh
      const reader = cache.loadPage("s1", "older")
      fake.settleRange(0, rangeOk(blocks.slice(0, 27), { startBlockIndex: 0, endBlockIndex: 26, hasAfter: true }))
      await expect(background).resolves.toBe("loaded")
      await expect(reader).resolves.toBe("loaded")
      expect(cache.visibleRange("s1")?.blocks.map(content)).toEqual(blocks.map(content))
      expect(fake.rangeCalls()).toHaveLength(1)
    })
  })

  it.each(["rebase", "overflow"] as const)("discards a page when %s replaces its window and fills the replacement", async (reason) => {
    const original = Array.from({ length: 90 }, (_, index) => textBlock(`b${index}`, `line ${index}`))
    const fake = fakeRuntimeClient({ s1: original })
    const { cache, stop } = createRoot(dispose => {
      const transcripts = createOutputTranscriptCache({ appService: fake.client })
      const hydration = createBackgroundHydration({ transcriptCache: transcripts, residentBlockBudget: 1000 })
      transcripts.mount({ sessionId: () => "s1", live: () => false, lifecycleActive: () => true,
        hydrateToHead: hydration.hydrateToHead, onFailure: (_id, cause) => { throw cause } })
      return { cache: transcripts, stop: dispose }
    })
    try {
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(1)
      const joined = cache.loadPage("s1", "older")
      const next = reason === "rebase" ? [textBlock("earlier", "Rebased"), ...original] : original.slice(0, -1)
      fake.setOutputWindow("s1", next)
      fake.invalidate("s1", reason)
      fake.settleRange(0, rangeOk(original.slice(0, 27), { startBlockIndex: 0, endBlockIndex: 26, hasAfter: true }))
      await expect(joined).resolves.toBe("skipped")
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(2)
      fake.serveRange(1)
      await flushRecovery()
      expect(cache.visibleRange("s1")?.blocks.map(content)).toEqual(next.map(content))
      expect(fake.rangeCalls()).toHaveLength(2)
    } finally { stop() }
  })

  it.each(["before the first page", "during a page", "already closed", "then a second gap"] as const)(
    "fills mounted history without a new gesture after a gap %s",
    async (when) => run(async () => {
      const { cache, fake, failures, pager } = setupMounted()
      const atSeed = when === "before the first page"
      if (atSeed) void cache.open("s1")
      else await flushRecovery()
      const joined = atSeed ? undefined : pager.pageForegroundOutput("older")
      const close = fake.holdDelta("s1", edit(88, "predecessor"))
      fake.liveDelta("s1", edit(89, "successor"))
      await flushRecovery()
      const reading = atSeed ? pager.pageForegroundOutput("older") : joined
      expect(reading).toBeDefined()
      void reading?.catch(() => {})
      const sent = atSeed ? 0 : 1
      if (when === "already closed") close()
      if (sent) fake.serveRange(0)
      await flushRecovery()
      expect(failures).toEqual([])
      expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(26)
      if (when !== "already closed") {
        expect(fake.rangeCalls()).toHaveLength(sent)
        close()
        await flushRecovery()
      }
      let retry = sent
      expect(fake.rangeCalls()).toHaveLength(retry + 1)
      if (when === "then a second gap") {
        const closeAgain = fake.holdDelta("s1", edit(86, "second predecessor"))
        fake.liveDelta("s1", edit(87, "second successor"))
        fake.serveRange(retry++)
        await flushRecovery()
        expect(fake.rangeCalls()).toHaveLength(retry)
        expect(failures).toEqual([])
        closeAgain()
        await flushRecovery()
        expect(fake.rangeCalls()).toHaveLength(retry + 1)
      }
      fake.serveRange(retry)
      await expect(reading).resolves.toBe("loaded")
      expect(fake.rangeCalls()).toHaveLength(retry + 1)
      expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(0)
      expect(cache.visibleRange("s1")?.blocks.slice(-2).map(content)).toEqual(["predecessor", "successor"])
    }),
  )

  it.each(["refresh", "repair"] as const)("lets a %s seed a held gap without losing the deferred page", async (how) => {
    await run(async () => {
      const { cache, fake, failures, pager, blocks } = setupMounted()
      await flushRecovery()
      const generation = cache.visibleRange("s1")?.generation
      const reading = pager.pageForegroundOutput("older")
      void reading?.catch(() => {})
      fake.holdDelta("s1", edit(88, "missing patch"))
      fake.liveDelta("s1", edit(89, "successor"))
      fake.serveRange(0)
      await flushRecovery()
      expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(26)
      fake.setOutputWindow("s1", [...blocks.slice(0, 88), textBlock("b88", "missing patch"), textBlock("b89", "successor")])
      if (how === "refresh") void cache.refresh("s1")
      else fake.invalidate("s1", "overflow")
      await flushRecovery()
      expect(fake.outputWindowCalls()).toBe(2)
      expect(cache.visibleRange("s1")?.generation).toBe(generation)
      expect(fake.rangeCalls()).toHaveLength(2)
      fake.serveRange(1)
      await expect(reading).resolves.toBe("loaded")
      expect(failures).toEqual([])
      expect(cache.visibleRange("s1")?.blocks.slice(-2).map(content)).toEqual(["missing patch", "successor"])
    })
  })

  it("paces repeated invalidations of the same page and keeps the reader's span", async () => {
    await run(async () => {
      const { cache, fake, failures, mount, pager, blocks } = setupMounted()
      await flushRecovery()
      mount.view.protectReader({ following: false, blockIds: ["text:b28", "text:b29", "text:b30"] })
      const reading = pager.pageForegroundOutput("older")
      void reading?.catch(() => {})
      jest.useFakeTimers()
      try {
        for (const attempt of [0, 1, 2]) {
          expect(fake.rangeCalls()).toHaveLength(attempt + 1)
          fake.liveDelta("s1", edit(18, `live edit ${attempt}`))
          fake.serveRange(attempt)
          await new Promise<void>(resolve => { setImmediate(resolve) })
          expect(failures).toEqual([])
          expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(26)
          if (attempt === 0) continue
          expect(fake.rangeCalls()).toHaveLength(attempt + 1)
          jest.advanceTimersByTime(20)
          if (attempt === 2) {
            expect(fake.rangeCalls()).toHaveLength(3)
            // Not runAllTimers: the event-loop lag sampler, which an earlier file
            // can leave running, re-arms itself forever under fake timers.
            jest.runOnlyPendingTimers()
          }
        }
      } finally { jest.useRealTimers() }
      expect(fake.rangeCalls()).toHaveLength(4)
      fake.setOutputWindow("s1", blocks.map((block, index) => index === 18 ? textBlock("b18", "live edit 2") : block))
      fake.serveRange(3)
      await expect(reading).resolves.toBe("loaded")
      const next = cache.visibleRange("s1")
      expect(next?.blocks.map(blockIdentity)).toEqual(blocks.map(blockIdentity))
      expect(content(next?.blocks[18])).toBe("live edit 2")
      expect(next?.blocks.slice(28, 31).map(content)).toEqual(["line 28", "line 29", "line 30"])
    })
  })

  it("does not resume a deferred page for an evicted store", async () => {
    await run(async () => {
      const blocks = Array.from({ length: 90 }, (_, index) => textBlock(`b${index}`, `line ${index}`))
      const fake = fakeRuntimeClient({ s1: blocks, s2: [] })
      const cache = createOutputTranscriptCache({ appService: fake.client, maxSessions: 1 })
      await cache.open("s1")
      const reading = cache.loadPage("s1", "older")
      void reading.catch(() => {})
      const close = fake.holdDelta("s1", edit(88, "missing patch"))
      fake.liveDelta("s1", edit(89, "successor"))
      fake.serveRange(0)
      await flushRecovery()
      await cache.open("s2")
      expect(cache.visibleRange("s1")).toBeUndefined()
      await expect(reading).resolves.toBe("skipped")
      close()
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(1)
    })
  })

  it.each(["hidden", "disposed"] as const)("withdraws a deferred page when the surface is %s", async (ending) => {
    await run(async (dispose) => {
      const { cache, fake, failures, pager, show } = setupMounted()
      await flushRecovery()
      const reading = pager.pageForegroundOutput("older")
      void reading?.catch(() => {})
      const close = fake.holdDelta("s1", edit(88, "predecessor"))
      fake.liveDelta("s1", edit(89, "successor"))
      fake.serveRange(0)
      await flushRecovery()
      expect(failures).toEqual([])
      if (ending === "hidden") show(undefined)
      else dispose()
      await expect(reading).resolves.toBe("skipped")
      close()
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(1)
      expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(26)
    })
  })

  it("fills history after a deferred page is withdrawn and the surface immediately returns", async () => {
    await run(async () => {
      const { cache, fake, show } = setupMounted()
      await flushRecovery()
      const close = fake.holdDelta("s1", edit(88, "missing patch"))
      fake.liveDelta("s1", edit(89, "successor"))
      fake.serveRange(0)
      await flushRecovery()
      show(undefined)
      show("s1")
      close()
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(2)
      fake.serveRange(1)
      await flushRecovery()
      expect(cache.visibleRange("s1")?.window.startBlockIndex).toBe(0)
    })
  })

  it.each([
    ["comes back unavailable", rangeUnavailable()],
    ["does not meet the window", rangeOk([], { startBlockIndex: 98, endBlockIndex: 98, hasBefore: true, hasAfter: true })],
  ] as const)("loadPage rejects when an older read %s, and the next page reads again", async (_name, page) => {
    await run(async () => {
      const fake = fakeRuntimeClient()
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => 1000 })
      await seedTail(cache, fake, "s1")
      const paging = cache.loadPage("s1", "older")
      fake.settleRange(fake.rangeCalls().length - 1, page)
      await expect(paging).rejects.toThrow()
      expect(cache.visibleRange("s1")!.window).toMatchObject({ startBlockIndex: 99, hasBefore: true })
      const retry = cache.loadPage("s1", "older")
      fake.settleRange(fake.rangeCalls().length - 1, rangeOk([textBlock("b98", "older")], { startBlockIndex: 98, endBlockIndex: 98, hasBefore: true, hasAfter: true }))
      await expect(retry).resolves.toBe("loaded")
    })
  })
})
