import { afterEach, describe, expect, test } from "bun:test"
import { ManagedRuntime } from "effect"
import { asAsyncEventReadSurface, CorruptEventRowError } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { EventReaderService, EventStoreLive, EventStoreService, LocalEventStoreService } from "../../../../../src/infra/substrate/store/event-store-effect.js"
import { boundedEvidenceReader } from "../../../../../src/orchestration/session/history/bounded-evidence.js"
import { row } from "../_session-change-fixtures.js"
import { closeFixtures, fixture as stateChannelFixture } from "../../app-service/_project-state-worker-fixture.js"

afterEach(closeFixtures)

const query = { aggregateId: "session:s", types: ["tool.result.recorded"] }

describe("bounded mutation evidence", () => {
  test("one reader serves both state services, reads nothing until a read is selected, and leaves the raw connection as stored", async () => {
    const channel = await stateChannelFixture()
    const stored = channel.store.append(row(1, "tool.result.recorded", { toolUseId: "t", outcome: "ok", details: { mutationEvidence: { wrong: true } } }, 4))
    let decorated = 0
    let reads = 0
    const runtime = ManagedRuntime.make(EventStoreLive(channel.path, (raw) => {
      decorated += 1
      const readSlice: typeof raw.readSlice = (...args) => { reads += 1; return raw.readSlice(...args) }
      return boundedEvidenceReader({ ...raw, readSlice })
    }))
    try {
      const reader = await runtime.runPromise(EventReaderService)
      expect(reader).toBe(await runtime.runPromise(EventStoreService))
      expect({ decorated, reads }).toEqual({ decorated: 1, reads: 0 })
      const selected = await reader.readSlice(query, true)
      expect(selected.facts).toEqual([expect.any(CorruptEventRowError)])
      expect((await channel.client.readSlice(query, true)).facts).toEqual(selected.facts)
      expect((await runtime.runPromise(LocalEventStoreService)).read(query)).toEqual([stored])
    } finally {
      await runtime.dispose()
    }
  })

  test("malformed evidence reads as a gap of a few bytes, and other sessions stay readable", async () => {
    const { store } = await stateChannelFixture()
    store.append(row(1, "tool.result.recorded", { toolUseId: "tool", outcome: "error", details: { mutationEvidence: { wrong: "x".repeat(80_000) } } }, 4))
    store.append({ ...row(2, "test.fact", { valid: true }), aggregateId: "session:other", sessionId: "other" })
    const reader = boundedEvidenceReader(asAsyncEventReadSurface(store))
    const [gap] = (await reader.readSlice(query, true)).facts
    expect(gap).toBeInstanceOf(CorruptEventRowError)
    expect(Buffer.byteLength(JSON.stringify(gap))).toBeLessThan(2048)
    await expect(reader.readSlice(query)).rejects.toThrow("Mutation evidence is unavailable")
    expect((await reader.readSlice({ sessionId: "other" })).facts).toHaveLength(1)
  })
})
