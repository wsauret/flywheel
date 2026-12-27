import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { CONTROL_RPC_DEADLINE_MS, MODEL_CONFIG_RPC_DEADLINE_MS, OUTPUT_HISTORY_RPC_DEADLINE_MS } from "../../../../src/infra/timing/with-deadline.js"
import { applyRuntimeCallPolicy, RuntimeCallTimeout, runtimeCallPolicies } from "../../../../src/protocol/rpc/runtime-client-deadlines.js"

describe("runtimeCallPolicies", () => {
  test("dispatch and queued-message recall are lossless and delayed dispatch delivers its result", async () => {
    expect(runtimeCallPolicies.dispatch).toEqual({ _tag: "Lossless" })
    expect(runtimeCallPolicies.recallQueuedMessage).toEqual({ _tag: "Lossless" })
    const result = await Effect.runPromise(applyRuntimeCallPolicy(
      Effect.sleep(15).pipe(Effect.as("delivered")),
      runtimeCallPolicies.dispatch,
    ))
    expect(result).toBe("delivered")
  })

  test("retryable reads use bounded deadlines and time out when the runtime does not respond", async () => {
    expect(runtimeCallPolicies.snapshot).toEqual({ _tag: "BestEffort", deadlineMs: CONTROL_RPC_DEADLINE_MS })
    expect(runtimeCallPolicies.outputWindow).toEqual({ _tag: "BestEffort", deadlineMs: OUTPUT_HISTORY_RPC_DEADLINE_MS })
    expect(runtimeCallPolicies.outputRange).toEqual({ _tag: "BestEffort", deadlineMs: OUTPUT_HISTORY_RPC_DEADLINE_MS })
    expect(runtimeCallPolicies.modelOptions).toEqual({ _tag: "BestEffort", deadlineMs: MODEL_CONFIG_RPC_DEADLINE_MS })
    const result = Effect.runPromise(applyRuntimeCallPolicy(
      Effect.never,
      { ...runtimeCallPolicies.snapshot, deadlineMs: 5 },
    ))

    await expect(result).rejects.toBeInstanceOf(RuntimeCallTimeout)
    await expect(result).rejects.toThrow("Flywheel did not respond")
  })
})
