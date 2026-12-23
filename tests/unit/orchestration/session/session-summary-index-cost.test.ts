import { afterEach, describe, expect, test } from "bun:test"
import { acquireSessionSummaryIndex } from "../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import { sessionSummaryFactTypes } from "../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-fold.js"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { sessionSummaryFact, usageFact } from "../../../fixtures/session-summary-history.js"
import { countStateRequests, factsRead } from "../../../helpers/state-requests.js"
import { dbFile, recorded, removeIndexDirectories, sourceFor, streamSummaryFact } from "./_summary-index-fixtures.js"

afterEach(removeIndexDirectories)

describe("session summary index read cost", () => {
  test("one new stream summary costs one fact read, whatever the session count and history length", async () => {
    async function costOfOneSummary(sessionCount: number) {
      const facts: StoredFact[] = []
      for (let round = 0; round < 20; round++) {
        for (let session = 0; session < sessionCount; session++) facts.push(streamSummaryFact(facts.length + 1, `s${session}`, recorded(100, 1000)))
      }
      const history = sourceFor(facts, 10_000)
      const counter = countStateRequests(history.source)
      const index = acquireSessionSummaryIndex(dbFile(), counter.reader)
      try {
        await index.replay()
        counter.take()
        history.append(streamSummaryFact(facts.length + 1, "s0", recorded(100, 3000)))
        await index.replay()
        const requests = counter.take()
        expect((await index.readImmediate(["s0"])).summaries.get("s0")?.averageGenerationTokensPerSecond).toBe(2100 * 1000 / 23_000)
        return { requests: requests.length, facts: factsRead(requests) }
      } finally {
        await index.dispose()
      }
    }
    const few = await costOfOneSummary(3)
    expect(few.facts).toBe(1)
    expect(await costOfOneSummary(100)).toEqual(few)
  })

  test("a current index reads no deletion marks and probes each summary fact type once per replay, whatever the deletion count", async () => {
    async function costOfCurrentReplays(deletions: number) {
      const facts = Array.from({ length: deletions }, (_, index) => sessionSummaryFact(index + 1, `deleted-${index}`, "session.deleted", 1, { lastUpdated: "2026-01-01T00:00:00.000Z" }))
      facts.push(usageFact(deletions + 1, "a", "one"))
      const history = sourceFor(facts, 10_000)
      const counter = countStateRequests(history.source)
      const index = acquireSessionSummaryIndex(dbFile(), counter.reader, { shared: false })
      try {
        await index.replay()
        counter.take()
        for (let refresh = 0; refresh < 3; refresh++) await index.replay()
        const requests = counter.take()
        expect((await index.readImmediate(["a"])).summaries.get("a")?.budget?.totalCost).toBe(2)
        const methods = new Map<string, number>()
        for (const request of requests) methods.set(request.method, (methods.get(request.method) ?? 0) + 1)
        return { methods, facts: factsRead(requests) }
      } finally {
        await index.dispose()
      }
    }
    const none = await costOfCurrentReplays(0)
    expect(none).toEqual({ methods: new Map([["capturePosition", 3], ["latestPosition", 3 * sessionSummaryFactTypes().length]]), facts: 0 })
    expect(await costOfCurrentReplays(10_000)).toEqual(none)
  })
})
