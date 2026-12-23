import { describe, expect, test } from "bun:test"
import { buildTurnReport } from "../../../../src/orchestration/session/diagnostics/cache-report-analysis.js"
import type { ProviderRequestAuditEntry } from "../../../../src/orchestration/session/runtime-facts/provider-request-audit-types.js"

function entry(overrides: {
  turn: number
  requestId: string
  promptTokens: number
  cacheReadInputTokens: number
  requestedAt?: number
  providerSessionKey?: string
  messageCount?: number
  systemPromptHash?: string
  toolSurfaceHash?: string
  model?: string
  accessProvider?: string
  reasoningEffort?: string
  respondedAt?: number
  cacheRetention?: string
  maskCutoffIndex?: number
}): ProviderRequestAuditEntry {
  return {
    requestId: overrides.requestId,
    identity: {
      providerSessionKey: overrides.providerSessionKey ?? "provider-1",
      conversationId: "conv-1",
    },
    turn: overrides.turn,
    requestedAt: overrides.requestedAt ?? overrides.turn,
    ...(overrides.respondedAt === undefined ? {} : { respondedAt: overrides.respondedAt }),
    prompt: {
      promptKind: "chat",
      messageCount: overrides.messageCount ?? overrides.turn,
      estimatedContextTokens: overrides.promptTokens,
      attemptStaticTokens: 10,
      contextWindow: 200_000,
      promptSha256: `prompt-sha-${overrides.requestId}`,
      systemPromptHash: overrides.systemPromptHash ?? "sys-hash-stable",
      toolSurfaceHash: overrides.toolSurfaceHash ?? "tool-hash-stable",
      ...(overrides.maskCutoffIndex === undefined ? {} : {
        staleMasking: { cutoffIndex: overrides.maskCutoffIndex, zone: 1, masksApplied: 1, bytesSaved: 10, maskedToolUseIds: ["t1"] },
      }),
    },
    request: {
      model: overrides.model ?? "claude-opus-4-7",
      accessProvider: overrides.accessProvider ?? "anthropic_api",
      modelFamily: "anthropic",
      reasoningEffort: overrides.reasoningEffort ?? "medium",
      ...(overrides.cacheRetention === undefined ? {} : { cacheRetention: overrides.cacheRetention }),
    },
    usage: {
      coverage: "complete",
      inputTokens: overrides.promptTokens,
      outputTokens: 100,
      cacheReadInputTokens: overrides.cacheReadInputTokens,
      cacheCreationInputTokens: overrides.promptTokens - overrides.cacheReadInputTokens,
      reasoningTokens: 0,
      promptTokens: overrides.promptTokens,
      attemptId: overrides.requestId,
    },
  }
}

describe("buildTurnReport", () => {
  test("pairs complete requests chronologically across an incomplete audit entry and a session resume", () => {
    // Sorting by turn would clump both turn-1 rows together and pair the
    // resumed run's first request against the original run's first request,
    // fabricating a break. Chronology pairs it against the latest request.
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "run2-r1", requestedAt: 300, promptTokens: 61_000, cacheReadInputTokens: 60_000 }),
      entry({ turn: 1, requestId: "run1-r1", requestedAt: 100, promptTokens: 50_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "run1-r2", requestedAt: 200, promptTokens: 60_000, cacheReadInputTokens: 50_000 }),
      { requestId: "incomplete", identity: { providerSessionKey: "provider-1", conversationId: "conv-1" }, turn: 3 },
    ])
    expect(turns.map((t) => t.requestId)).toEqual(["run1-r1", "run1-r2", "run2-r1"])
    expect(turns.every((t) => t.prefixBreak === undefined)).toBe(true)
  })

  test("pairs interleaved requests by provider session and flags only the session that lost its prefix", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "a1", providerSessionKey: "a", promptTokens: 20_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "b1", providerSessionKey: "b", promptTokens: 100_000, cacheReadInputTokens: 0 }),
      entry({ turn: 3, requestId: "a2", providerSessionKey: "a", promptTokens: 60_000, cacheReadInputTokens: 19_997 }),
      entry({ turn: 4, requestId: "b2", providerSessionKey: "b", promptTokens: 105_000, cacheReadInputTokens: 40_000 }),
    ])

    const requests = Object.fromEntries(turns.map((turn) => [turn.requestId, turn]))
    expect(requests.a1).toMatchObject({ requestIdentity: "provider-session:a", hitRatio: 0 })
    expect(requests.b1).toMatchObject({ requestIdentity: "provider-session:b", hitRatio: 0 })
    // The prompt tripled, but almost all of the previous prompt was cached.
    expect(requests.a2?.hitRatio).toBeCloseTo(0.33328333, 7)
    expect(turns.filter((turn) => turn.prefixBreak).map((turn) => turn.requestId)).toEqual(["b2"])
    expect(requests.b2?.prefixBreak).toEqual({
      kind: "unexplained", lostTokens: 60_000, previousRequestId: "b1",
    })
  })

  test("explains a break caused by a system-prompt change", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 50_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 52_000, cacheReadInputTokens: 0, systemPromptHash: "sys-hash-changed" }),
    ])
    expect(turns[1]!.prefixBreak).toMatchObject({ kind: "explained", cause: "system-prompt-changed" })
  })

  test("explains a break caused by a tool-surface change", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 50_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 52_000, cacheReadInputTokens: 5_000, toolSurfaceHash: "tool-hash-changed" }),
    ])
    expect(turns[1]!.prefixBreak).toMatchObject({ kind: "explained", cause: "tool-surface-changed" })
  })

  test("explains a break caused by a model switch", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 50_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 52_000, cacheReadInputTokens: 0, model: "claude-haiku-4-7" }),
    ])
    expect(turns[1]!.prefixBreak).toMatchObject({ kind: "explained", cause: "model-changed" })
  })

  test("explains a break caused by an access-provider switch under the same model name", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 50_000, cacheReadInputTokens: 0 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 52_000, cacheReadInputTokens: 0, accessProvider: "bedrock_api" }),
    ])
    expect(turns[1]!.prefixBreak).toMatchObject({ kind: "explained", cause: "model-changed" })
  })

  test("explains a break caused by a reasoning-effort change", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 50_000, cacheReadInputTokens: 0, reasoningEffort: "low" }),
      entry({ turn: 2, requestId: "r2", promptTokens: 52_000, cacheReadInputTokens: 0, reasoningEffort: "medium" }),
    ])
    expect(turns[1]!.prefixBreak).toMatchObject({ kind: "explained", cause: "reasoning-changed" })
  })

  test("explains a break as compaction when the message count shrank", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 186_000, cacheReadInputTokens: 0, messageCount: 293 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 79_000, cacheReadInputTokens: 55_000, messageCount: 31 }),
    ])
    expect(turns[1]!.prefixBreak).toEqual({
      kind: "explained",
      cause: "compaction",
      lostTokens: 131_000,
      previousRequestId: "r1",
    })
  })

  test("explains a break as a stale-mask advance when only the masking cutoff moved", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 100_000, cacheReadInputTokens: 0, messageCount: 10, maskCutoffIndex: 2 }),
      entry({ turn: 2, requestId: "r2", promptTokens: 101_000, cacheReadInputTokens: 30_000, messageCount: 12, maskCutoffIndex: 6 }),
    ])
    expect(turns[1]!.prefixBreak).toEqual({ kind: "explained", cause: "stale-mask-advanced", lostTokens: 70_000, previousRequestId: "r1" })
  })

  test("explains a break after a 10-minute idle gap with the idle time and the requested retention", () => {
    const turns = buildTurnReport([
      entry({ turn: 1, requestId: "r1", promptTokens: 100_000, cacheReadInputTokens: 0, messageCount: 10, requestedAt: 0, respondedAt: 20_000, cacheRetention: "1h" }),
      entry({ turn: 2, requestId: "r2", promptTokens: 101_000, cacheReadInputTokens: 0, messageCount: 12, requestedAt: 620_000 }),
    ])
    expect(turns[1]!.prefixBreak).toEqual({
      kind: "explained", cause: "idle-gap", idleMs: 600_000, requestedRetention: "1h", lostTokens: 100_000, previousRequestId: "r1",
    })
  })
})
