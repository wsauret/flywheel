import { describe, expect, test } from "bun:test"
import { createContextTokenAnchor } from "../../../../../src/orchestration/agent-runtime/request/context-token-anchor"
import { FUNCTION_TOOL_PRESENTATION, type ServingAttempt } from "../../../../../src/orchestration/agent-runtime/llm/types"

const attempt: ServingAttempt = {
  accessProvider: "anthropic_api",
  modelFamily: "anthropic",
  model: "test",
  toolPresentation: FUNCTION_TOOL_PRESENTATION,
  contextLimit: 100_000,
  outputLimit: 8_000,
  supportsReasoning: false,
  priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
}

describe("context token anchor", () => {
  test("tracks cached usage and growth only for the sent candidate until reset", () => {
    const sent = { staticTokens: 50_000, messageTokens: 20, anchorKey: "primary" }
    let current = sent
    const anchor = createContextTokenAnchor({ attempt: () => attempt, current: () => current, onEvent: () => {} })

    expect(anchor.estimate()).toBe(50_020)
    anchor.observeApiUsage({ inputTokens: 4, cacheReadTokens: 228_337, cacheWriteTokens: 1_490 }, sent)
    expect(anchor.estimateInputTokenClasses()).toEqual({ uncachedInputTokens: 4, cacheTokens: 229_827 })
    expect(anchor.estimate()).toBe(229_831)

    current = { ...sent, messageTokens: 50 }
    expect(anchor.estimateInputTokenClasses()).toEqual({ uncachedInputTokens: 34, cacheTokens: 229_827 })
    const grown = { ...current, staticTokens: 50_040 }
    current = grown
    expect(anchor.estimate()).toBe(229_901)

    current = { staticTokens: 300, messageTokens: 40, anchorKey: "openai:fallback:b" }
    expect(anchor.estimate()).toBe(340)
    expect(anchor.estimateInputTokenClasses()).toEqual({ uncachedInputTokens: 340, cacheTokens: 0 })
    current = grown
    expect(anchor.estimate()).toBe(229_901)
    anchor.reset()
    expect(anchor.estimate()).toBe(50_090)
  })

  test("shrinking history reduces cached usage without making either class negative", () => {
    const sent = { staticTokens: 100, messageTokens: 1_000, anchorKey: "primary" }
    let current = sent
    const anchor = createContextTokenAnchor({ attempt: () => attempt, current: () => current, onEvent: () => {} })
    anchor.observeApiUsage({ inputTokens: 400, cacheReadTokens: 100, cacheWriteTokens: 0 }, sent)

    current = { ...sent, messageTokens: 550 }
    expect(anchor.estimateInputTokenClasses()).toEqual({ uncachedInputTokens: 0, cacheTokens: 50 })
    current = { ...sent, messageTokens: 100 }
    expect(anchor.estimate()).toBe(0)
  })
})
