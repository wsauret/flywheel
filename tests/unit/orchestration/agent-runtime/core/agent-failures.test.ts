import { describe, it, expect } from "bun:test"

import { AgentAborted, ApiError, fromStreamError } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import { toFailureReason } from "../../../../../src/orchestration/agent-runtime/runner/errors.js"
import { ContextLengthExceededError, OutputLengthExceededError, LlmStreamError, StreamIdleTimeoutError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { runWithResilience } from "../../../../../src/orchestration/agent-runtime/runner/agent-resilience.js"

describe("agent failures", () => {
  it("preserves the failure kind and details from stream errors through terminal classification", () => {
    expect(toFailureReason(fromStreamError(new ContextLengthExceededError()))).toEqual({ kind: "context_overflow" })
    expect(toFailureReason(fromStreamError(new OutputLengthExceededError()))).toEqual({ kind: "output_overflow" })
    expect(toFailureReason(fromStreamError(new Error("unexpected")))).toEqual({ kind: "api_error", message: "unexpected", recovery: { kind: "retry" } })
    expect(toFailureReason(fromStreamError(new LlmStreamError("y", "transient")))).toEqual({ kind: "transient_disconnect", message: "y" })
    expect(toFailureReason(fromStreamError(new StreamIdleTimeoutError("idle", "idle")))).toEqual({ kind: "stream_stalled", message: "idle", attribution: { kind: "unattributed" } })
    expect(toFailureReason(fromStreamError(new LlmStreamError("z", "overload")))).toEqual({ kind: "api_overloaded", message: "z" })
    expect(toFailureReason(new AgentAborted())).toEqual({ kind: "aborted" })
  })

  it("stream stalls stop after one wire invocation", async () => {
    const { withStreamAttempt } = await import("../../../../../src/orchestration/agent-runtime/llm/stream/stream-attempt.js")
    const { ThinkingStallError } = await import("../../../../../src/orchestration/agent-runtime/llm/stream/thinking-stall.js")
    const { ProviderAttemptFailure } = await import("../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js")
    const recoveryAttempts: boolean[] = []
    let attempts = 0
    const result = await runWithResilience(
      async (state) => {
        recoveryAttempts.push(state.isRetry)
        attempts++
        try {
          for await (const _event of withStreamAttempt(async function* (): AsyncGenerator<never> {
            throw new ThinkingStallError({ blockKey: "thinking:0", elapsedMs: 120_000 })
          }, {})) {
            void _event
          }
          return { servedRequests: 0, durationMs: 50, terminal: { kind: "completed" as const } }
        } catch (error) {
          // The stream attempt types the stall; the turn classifies the failure's cause (assistant-turn-attempt.ts).
          const cause = error instanceof ProviderAttemptFailure ? error.cause : error
          return { servedRequests: 0, durationMs: 50, terminal: toFailureReason(fromStreamError(cause, error instanceof ProviderAttemptFailure ? error.failure : undefined)) }
        }
      },
      {
        setConnectionState: () => {},
        pushSystemMessage: () => {},
      },
    )

    expect(attempts).toBe(1)
    expect(recoveryAttempts).toEqual([false])
    expect(result.terminal).toMatchObject({
      kind: "stream_stalled",
      attribution: { kind: "unattributed" },
    })
  })

  it("treats budget exhaustion as a clean terminal", async () => {
    const states: string[] = []
    const result = await runWithResilience(
      () => Promise.resolve({ servedRequests: 0, durationMs: 50, terminal: { kind: "budget_exhausted" as const } }),
      {
        setConnectionState: (s) => { states.push(s) },
        pushSystemMessage: () => {},
      },
    )
    expect(result.terminal).toEqual({ kind: "budget_exhausted" })
    expect(states).toEqual(["connected"])
  })

  it("reports context overflow once", async () => {
    const messages: string[] = []
    const result = await runWithResilience(
      () => Promise.resolve({ servedRequests: 0, durationMs: 50, terminal: { kind: "context_overflow" as const } }),
      {
        setConnectionState: () => {},
        pushSystemMessage: (msg) => { messages.push(msg) },
      },
    )
    expect(result.terminal.kind).toBe("context_overflow")
    expect(messages).toEqual([expect.stringContaining("Context window exceeded")])
  })

  it("publishes the terminal disconnect once without reconnecting", async () => {
    const states: string[] = []
    const messages: string[] = []
    let attempt = 0
    const result = await runWithResilience(
      async () => {
        attempt++
        return { servedRequests: 0, durationMs: 50, terminal: { kind: "transient_disconnect" as const, message: "timeout" } }
      },
      {
        setConnectionState: (s) => { states.push(s) },
        pushSystemMessage: (msg) => { messages.push(msg) },
      },
    )
    expect(attempt).toBe(1)
    expect(states).toEqual(["connected"])
    expect(messages).toHaveLength(1)
    expect(messages[0]).not.toContain("Reconnecting")
    expect(result.terminal).toEqual({ kind: "transient_disconnect", message: "timeout" })
  })

  it("preserves the API error's recovery instruction in the terminal result", async () => {
    const failure = new ApiError({ message: "401", recovery: { kind: "none" } })
    const result = await runWithResilience(
      () => Promise.resolve({ servedRequests: 0, durationMs: 50, terminal: toFailureReason(failure) }),
      {
        setConnectionState: () => {},
        pushSystemMessage: () => {},
      },
    )
    expect(result.terminal).toEqual({ kind: "api_error", message: "401", recovery: { kind: "none" } })
  })
})
