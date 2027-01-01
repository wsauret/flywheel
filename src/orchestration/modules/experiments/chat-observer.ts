import { formatRuntimeNotification } from "../../../infra/providers/llm/runtime-notifications.js"
import type { ToolCallEventData } from "../../../infra/substrate/runtime-facts/runtime-event-payload-types.js"
import type { PendingExperimentResult } from "./operation-owner.js"
import type { ExperimentFact } from "./state/facts.js"
import type { ExperimentSnapshot } from "./state/projection.js"
import { renderRunRecord } from "./state/run-record.js"
import { experimentStopReason } from "./state/stop-rule.js"

const BENCHMARK_GUARDRAIL =
  "Be careful not to overfit to the benchmarks and do not cheat on the benchmarks."

const TURN_RESUME_TEXT = [
  "Run the next iteration now.",
  "Use the persisted experiment state as needed, pick the most promising hypothesis, screen it with your proxy if you use one, then call run_experiment + log_experiment.",
  BENCHMARK_GUARDRAIL,
].join(" ")

const RESUME_NOTIFICATION = formatRuntimeNotification({
  tag: "experiment_resume",
  handling: "Continue the active experiment loop now. Follow the experiment contract and do not ask the user for permission.",
  body: TURN_RESUME_TEXT,
})

const AUTO_RESUME_TURN_LIMIT = 200

export interface ExperimentChatObserverContext {
  /** The loop mode already read for the model request, without a store read. */
  readonly active: () => boolean
  readonly replay: () => Promise<ExperimentSnapshot | undefined>
  /** The measured result that log_experiment has not settled yet. */
  readonly pendingResult: () => Promise<PendingExperimentResult | undefined>
  /** What the person reads while an interrupted operation blocks the loop. */
  readonly interruption: () => Promise<string | undefined>
  readonly record: (fact: ExperimentFact) => Promise<void>
  readonly enqueueSilentSystem: (message: string) => void
  readonly showSystemMessage: (message: string) => void
}

export interface ExperimentChatObserver {
  onToolInput(toolUse: ToolCallEventData["tool_use"]): void
  onTurnComplete(reason: "turn_end"): Promise<void>
  resetContribution(): Promise<string | undefined>
}

/** Continues an active experiment from durable state when a turn that ran one
 *  ends, tells the person why the loop stopped or waits, and gives a context
 *  reset the run record. */
export function createExperimentChatObserver(
  context: ExperimentChatObserverContext,
): ExperimentChatObserver {
  /** When this turn first called run_experiment. */
  let experimentStartedAt: number | undefined
  /** The person was told of the interrupted operation that still stands. */
  let interruptionShown = false

  return {
    onToolInput(toolUse): void {
      if (toolUse.name === "run_experiment") experimentStartedAt ??= Date.now()
    },
    async onTurnComplete(reason): Promise<void> {
      const startedAt = experimentStartedAt
      experimentStartedAt = undefined
      // A run can have stopped the loop in this turn. Replay it even if the
      // request's shared projection already shows the stop.
      if (startedAt === undefined && !context.active()) {
        interruptionShown = false
        return
      }
      const snapshot = await context.replay()
      if (!snapshot) return
      // Every operation is refused until the person discards the interrupted
      // one (PI-AGENT-122). The loop waits for that and is not ended, because
      // an interruption is no end of a loop (PI-AGENT-013). The turn that
      // continues after a crash can end without run_experiment, so every turn
      // of an active loop reads the durable hold.
      const interruption = snapshot.mode.active ? await context.interruption() : undefined
      if (interruption !== undefined && !interruptionShown) context.showSystemMessage(interruption)
      interruptionShown = interruption !== undefined
      if (interruptionShown || startedAt === undefined || snapshot.configuration === null) return
      const stopReason = experimentStopReason(snapshot.configuration, snapshot.runs)
      if (!snapshot.mode.active) {
        // log_experiment stopped the loop with the run that it settled. Only
        // the turn that settled that run says so, not a later turn whose
        // run_experiment the stopped loop refused.
        const lastRun = snapshot.runs.at(-1)
        if (stopReason !== null && lastRun !== undefined && lastRun.timestamp > startedAt) context.showSystemMessage(stopReason)
        return
      }
      // A loop is active past its stop rule when the person started it again
      // and the agent did not initialize a new segment.
      const observedStop = stopReason ?? resumeLimitReason(snapshot)
      if (observedStop !== null) {
        await context.record({
          type: "experiment.mode.changed",
          version: 1,
          actor: "flywheel",
          payload: { active: false, workDir: snapshot.mode.workDir },
        })
        context.showSystemMessage(observedStop)
        return
      }
      await context.record({
        type: "experiment.resumed",
        version: 1,
        actor: "flywheel",
        payload: { turn: snapshot.resumedTurns + 1, reason },
      })
      context.enqueueSilentSystem(RESUME_NOTIFICATION)
    },
    async resetContribution() {
      const snapshot = await context.replay()
      return snapshot && renderRunRecord(snapshot, await context.pendingResult())
    },
  }
}

function resumeLimitReason(snapshot: ExperimentSnapshot): string | null {
  return snapshot.resumedTurns >= AUTO_RESUME_TURN_LIMIT
    ? `Experiment auto-resume limit reached (${AUTO_RESUME_TURN_LIMIT} turns)`
    : null
}
