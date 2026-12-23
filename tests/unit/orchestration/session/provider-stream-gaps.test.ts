import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InvariantViolation } from "../../../../src/infra/guards/invariant"
import type { LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { analyzeStreamGaps } from "../../../../src/orchestration/session/diagnostics/provider-stream-gaps"

let tmpDir: string
let store: LocalSqliteEventStore

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "flywheel-stream-gaps-"))
  store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
})

afterEach(() => {
  store.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

const INTER_DELTA = { count: 2, meanMs: 3_000, p50Ms: 1_000, p90Ms: 5_000, p99Ms: 5_000, maxMs: 5_000, ge1s: 2, ge2s: 1, ge5s: 1, ge10s: 0 }

function appendSummary(requestId: string, timestamp: number, version: number, payload: { [field: string]: unknown }): void {
  store.append({
    aggregateId: "session:gaps", type: "model.stream.summary.recorded", version, timestamp, actor: "flywheel", sessionId: "gaps",
    payload: {
      requestId, turn: 1, rawEventCount: 12,
      countsBySource: { provider: 2, normalized: 10 }, countsByKind: { message_start: 1, thinking_delta: 1, text_delta: 1 },
      firstVisibleDeltaMs: 250, interDelta: INTER_DELTA,
      watchdog: { thinkingStallCount: 1, maxStallMs: 12_000 },
      recovery: { streamRetryCount: 0, reasoningDisabledRetryCount: 0 },
      bigGapTransitions: [{ transition: "thinking_delta->text_delta", count: 1 }],
      ...payload,
    },
  })
}

const V3 = {
  identity: { providerSessionKey: "conv-1" },
  generation: { kind: "recorded", basis: "O200kBase", outputTokens: 10, durationMs: 200, measuredBlocks: 1, excludedBlocks: 0 },
}

describe("stream gap analysis", () => {
  test("combines the summaries of several requests and isolates requests by id and time", () => {
    appendSummary("req-a", 1_000, 3, { ...V3, firstVisibleDeltaMs: 300 })
    appendSummary("req-b", 1_020, 3, { ...V3, countsByKind: { "response.created": 1 }, firstVisibleDeltaMs: 700, interDelta: { ...INTER_DELTA, count: 6, meanMs: 1_000, p50Ms: 5_000 } })

    expect(analyzeStreamGaps({ baseDir: tmpDir })).toMatchObject({
      requests: 2,
      warmup: { count: 2, mean: 500 },
      warmupByProvider: [{ provider: "anthropic" }, { provider: "openai" }],
      // Weighted by each request's sample count.
      interDelta: { count: 8, mean: 1_500, p50: 4_000, ge1s: 4 },
      bigGapTransitions: [{ transition: "thinking_delta->text_delta", count: 2 }],
    })
    expect(analyzeStreamGaps({ baseDir: tmpDir, requestId: "req-a" })).toMatchObject({ requests: 1, warmup: { count: 1, p50: 300 } })
    expect(analyzeStreamGaps({ baseDir: tmpDir, sinceTimestamp: 1_010 })).toMatchObject({ requests: 1, warmup: { count: 1, p50: 700 } })
    expect(analyzeStreamGaps({ baseDir: tmpDir, untilTimestamp: 1_010 })).toMatchObject({ requests: 1, warmup: { count: 1, p50: 300 } })
  })

  test.each([1, 2, 3])("folds v%i stream summaries", (version) => {
    appendSummary("req-1", 1_000, version, version === 1 ? { conversationId: "conv-1" } : version === 2 ? { identity: V3.identity } : V3)

    const report = analyzeStreamGaps({ baseDir: tmpDir })

    expect(report.requests).toBe(1)
    expect(report.warmup).toMatchObject({ count: 1, p50: 250 })
    expect(report.warmupByProvider[0]?.provider).toBe("anthropic")
    expect(report.interDelta).toMatchObject({ count: 2, mean: 3_000, p90: 5_000, ge5s: 1 })
    expect(report.watchdogStalls).toMatchObject({ count: 1, max: 12_000 })
    expect(report.bigGapTransitions).toEqual([{ transition: "thinking_delta->text_delta", count: 1 }])
  })

  test("folds a summary that a build of 2026-08-31 recorded without its provider session key", () => {
    appendSummary("req-historical", 1_000, 2, { identity: { conversationId: "conv-historical" }, firstVisibleDeltaMs: 400 })

    expect(analyzeStreamGaps({ baseDir: tmpDir })).toMatchObject({ requests: 1, warmup: { count: 1, p50: 400 } })
  })

  test("throws on a malformed stream summary instead of silently skipping it", () => {
    // A turn below the schema minimum (1) is a writer-invariant violation;
    // the parse-once boundary must surface it, not drop the row.
    appendSummary("req-bad", 1_000, 3, { ...V3, turn: 0 })

    expect(() => analyzeStreamGaps({ baseDir: tmpDir })).toThrow(InvariantViolation)
  })
})
