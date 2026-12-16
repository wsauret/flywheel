import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createOutputTranscriptCache } from "../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { createBackgroundHydration } from "../../../../src/tui/hooks/transcript/create-background-hydration.js"
import { content, fakeRuntimeClient, flushRecovery, rangeOk, rangeUnavailable, seedTail, textBlock } from "./_output-transcript-cache-fixtures.js"

const run = (scenario: (dispose: () => void) => Promise<void>): Promise<void> => createRoot(async (dispose) => { try { await scenario(dispose) } finally { dispose() } })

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

  it("discards a page that a rebase overtook and fills the replacement window without reporting a failed read", async () => {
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
      const next = [textBlock("earlier", "Rebased"), ...original]
      fake.setOutputWindow("s1", next)
      fake.invalidate("s1")
      fake.settleRange(0, rangeOk(original.slice(0, 27), { startBlockIndex: 0, endBlockIndex: 26, hasAfter: true }))
      await expect(joined).resolves.toBe("skipped")
      await flushRecovery()
      expect(fake.rangeCalls()).toHaveLength(2)
      fake.settleRange(1, rangeOk(next.slice(0, 28), { startBlockIndex: 0, endBlockIndex: 27, hasAfter: true }))
      await flushRecovery()
      expect(cache.visibleRange("s1")?.blocks.map(content)).toEqual(next.map(content))
      expect(fake.rangeCalls()).toHaveLength(2)
    } finally { stop() }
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
