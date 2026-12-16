import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createOutputTranscriptCache } from "../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { fakeRuntimeClient, rangeOk, rangeUnavailable, seedTail, textBlock } from "./_output-transcript-cache-fixtures.js"

const run = (scenario: (dispose: () => void) => Promise<void>): Promise<void> => createRoot(async (dispose) => { try { await scenario(dispose) } finally { dispose() } })

describe("createOutputTranscriptCache failed reads", () => {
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
