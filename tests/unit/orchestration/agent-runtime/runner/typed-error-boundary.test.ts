import { describe, expect, test } from "bun:test"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { makeOptions } from "../_runner-options.js"
import { fromStreamError, isAgentRuntimeError } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors"
import { HandoffCorrectionExhausted } from "../../../../../src/orchestration/agent-runtime/handoff-correction-exhausted"
import { toFailureReason } from "../../../../../src/orchestration/agent-runtime/runner/errors"
import { QuotaCoordinationError } from "../../../../../src/orchestration/agent-runtime/llm/errors"
import { ThinkingStallError } from "../../../../../src/orchestration/agent-runtime/llm/stream/thinking-stall"
import type { ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types"
import { asModelClient } from "../_model-client"
import { PersistenceWriteRefused } from "../../../../../src/infra/substrate/store/event-store-types.js"

describe("typed Effect runtime boundary", () => {
  test("a persistence refusal escapes the stream without provider classification", async () => {
    const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 }, "publication")
    const runner = newTestRunner(
      makeOptions({ agentRegistry: new Map(), agentsMd: "" }),
      async () => asModelClient({
        accessProvider: "anthropic_api" as const,
        modelFamily: "anthropic" as const,
        model: "test",
        contextLimit: 100_000,
        outputLimit: 8_000,
        supportsReasoning: false,
        priceFor() { return { status: "unavailable", reason: "missing-rate-card" } },
        async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
          throw refusal
        },
      }),
    )

    runner.send("hello")
    await expect(runner.done).rejects.toBe(refusal)
    expect(() => fromStreamError(refusal)).toThrow(refusal)
    expect(isAgentRuntimeError(refusal)).toBe(false)
  })

  test("thinking stalls are typed runtime errors with public failure mapping", () => {
    const error = new ThinkingStallError({ blockKey: "thinking:0", elapsedMs: 120_000 })

    expect(isAgentRuntimeError(error)).toBe(true)
    expect(toFailureReason(error)).toEqual({
      kind: "stream_stalled",
      message: "thinking block stalled after 120000ms",
      attribution: { kind: "unattributed" },
    })
  })

  test("quota coordination failures keep their tag through the runtime boundary", () => {
    const error = new QuotaCoordinationError({
      message: "the suppression did not reach the durable authority, so this request cannot be served by another provider: db locked",
      provider: "copilot",
      reason: "db locked",
    })

    expect(isAgentRuntimeError(error)).toBe(true)
    expect(fromStreamError(error)).toBe(error)
    expect(toFailureReason(error)).toEqual({
      kind: "api_error",
      message: "copilot: the suppression did not reach the durable authority, so this request cannot be served by another provider: db locked",
      recovery: { kind: "retry" },
    })
  })

  test("an exhausted handoff correction stays out of the typed runtime channel", () => {
    const exhausted = new HandoffCorrectionExhausted({ message: "handoff failed 3 consecutive attempts" })

    expect(isAgentRuntimeError(exhausted)).toBe(false)
  })
})
