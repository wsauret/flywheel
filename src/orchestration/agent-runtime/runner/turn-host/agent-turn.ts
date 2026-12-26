import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { ProviderModelPreferencesError } from "../../../../infra/providers/auth/provider-models/provider-model-preference-file.js"
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js"
import { isAbortError } from "../../../../infra/timing/abort.js"
import type { AgentTurnOptions } from "./agent-turn-types.js"
import { AgentTurnAborted } from "./agent-turn-types.js"
import { runWithResilience } from "../agent-resilience.js"
import { createAgentRunTally, type TurnModelCalls } from "../../loop/agent-loop-state.js"
import { HandoffCorrectionExhausted, WorkNotLanded } from "../../handoff-failures.js"
import { failureTerminal, type Agent, type AgentRunResult } from "../../types.js"

/** Runs one logical turn: its first run and every run that recovery starts.
 *  The turn's model-call budget continues across those runs, and only a new
 *  turn, such as an explicit Resume, starts it again (ARCH-RUNTIME-003). */
export async function runAgentTurn(opts: AgentTurnOptions): Promise<AgentRunResult> {
  const modelCalls: TurnModelCalls = { started: 0 }
  const runAttempt: Parameters<typeof runWithResilience>[0] = async (attempt) => {
    let ctx: Agent | undefined
    const tally = createAgentRunTally()
    let contextSettled = false
    const relinquishContext = (): void => {
      if (!ctx || contextSettled) return
      contextSettled = true
      opts.onContextSettled?.(ctx)
    }
    try {
      ctx = await opts.createContext(attempt, { modelCalls, tally })
      ctx.send(opts.message)
      opts.onContextStarted?.(ctx, attempt)
      const result = await ctx.done.catch((err: unknown): AgentRunResult => {
        if (isAbortError(err)) return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } }
        throw err
      })
      relinquishContext()
      const classified = opts.classifyResult ? opts.classifyResult(result) : result
      if (failureTerminal(classified.terminal)) await opts.onAttemptFailure?.(classified)
      return classified
    } catch (err) {
      if (err instanceof PersistenceWriteRefused) return { durationMs: 0, servedRequests: 0, terminal: { kind: "local_persistence_error", error: err } }
      if (err instanceof ProviderModelPreferencesError) {
        return { durationMs: 0, servedRequests: tally.served, terminal: { kind: "model_unavailable", missing: "preferences", message: err.message } }
      }
      if (err instanceof AgentTurnAborted) {
        return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } }
      }
      // An exhausted handoff correction is a broken handoff contract, and work
      // that cannot land is a local end. Neither is a failed request: as
      // api_error it would read as the provider rejecting the request.
      if (err instanceof HandoffCorrectionExhausted || err instanceof WorkNotLanded) throw err
      // A local fault, such as a store error, can clear, so a later run may
      // try again. The tally keeps the progress of a run that rejected.
      return { durationMs: 0, servedRequests: tally.served, terminal: { kind: "api_error", message: errorMessage(err), recovery: { kind: "retry" } } }
    } finally {
      relinquishContext()
    }
  }

  return runWithResilience(runAttempt, {
    ...opts.resilience,
  })
}
