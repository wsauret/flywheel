import type { TurnParkedContext, TurnParkState } from "../../../infra/substrate/events/agent-loop-events.js"
import { createTurnCut, type TurnCut } from "../../session/control/messaging/turn-cut.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import { interruptedTurnEnd, isRuntimeInterruption, isVisibleTurnEnd, type TurnInterruption } from "../../session/conversation/turn-end-record.js"
import type { Agent } from "../../agent-runtime/types.js"
import type { WorkflowAgentInput } from "./agent-inputs.js"

/** The interruptions of one workflow turn owner, an agent's worker. It knows
 *  who the next turn end that the owner's loop records names, and records it
 *  through the owner's own conversation writer (ARCH-WORKFLOWS-020). */
export interface WorkflowTurnInterruptions {
  /** What cuts only the turn of an agent that has the person's unread message. */
  readonly turnCut: TurnCut
  /** Whether the loop that parked as `park` goes on with the message that its turn was cut for, so no surface shows
   *  the park and the agent keeps its environment and its background work. When the message did not come, the agent is
   *  interrupted here, and the park is an ordinary one. */
  continuesWithMessage(park: TurnParkState): Promise<boolean>
  /** The owner holds its conversation from now on, and `commitTurnEnd`
   *  records a turn end there. The returned function ends the hold, before
   *  the owner disposes its writer. */
  hold(commitTurnEnd: (by: TurnInterruption) => Promise<ConversationMessage>): () => void
  /** The owner's loop records its interrupted turn end through the held
   *  conversation, naming who cut the turn. */
  record(): Promise<ConversationMessage>
  /** A new cut landed on the turn. A cut that surfaces show (an exit's is
   *  not one, PI-INTERACTION-102) shows at once. While its save is pending
   *  (`WorkflowAgentInput.saving`), the saves of a cut that the runtime did
   *  not make pass those of other sessions (ARCH-SESSIONS-055). */
  cut(): void
  /** Records a cut between runs and waits for an admitted hand-back without taking the next run's input. */
  parkCutWait(
    agentInput: Pick<WorkflowAgentInput, "cut" | "takeOpeningInterrupt" | "waitForHandBack">,
    onTurnParked: (context: TurnParkedContext) => Promise<void>,
    awaitedTaskCount: () => number,
    signal: AbortSignal,
  ): Promise<void>
}

export function createWorkflowTurnInterruptions({ agentInput: input, session, attemptId, endPause, runner }: {
  readonly agentInput: Pick<WorkflowAgentInput, "cut" | "interruptionToRecord" | "interruptWithoutMessage" | "queue" | "saving">
  readonly session: Parameters<typeof createTurnCut>[0]["session"]
  readonly attemptId: string
  readonly endPause: () => void
  readonly runner: () => Agent | null
}): WorkflowTurnInterruptions {
  const ended = Promise.withResolvers<void>()
  const turnCut = createTurnCut({
    session, runId: attemptId, queue: input.queue, endPause, runSettled: ended.promise,
    interruptTurn: () => runner()?.interruptGeneration?.() === true,
    interruptRun: input.interruptWithoutMessage,
  })
  let held: ((by: TurnInterruption) => Promise<ConversationMessage>) | null = null
  function record(): Promise<ConversationMessage> {
    if (held === null) return Promise.reject(new Error("No workflow turn holds a conversation to record its turn end in"))
    return held(input.interruptionToRecord())
  }
  return {
    hold(commitTurnEnd) {
      held = commitTurnEnd
      return () => {
        if (held === commitTurnEnd) held = null
        ended.resolve()
      }
    },
    turnCut,
    async continuesWithMessage(park) {
      // An interrupt of the run that came after the cut holds the agent.
      if (park !== "interrupted" || !turnCut.active || input.cut !== undefined) return false
      if (await turnCut.continues()) return true
      input.interruptWithoutMessage()
      return false
    },
    record,
    cut() {
      const by = input.interruptionToRecord()
      if (!isVisibleTurnEnd(interruptedTurnEnd(by))) return
      if (input.saving && !isRuntimeInterruption(by)) session.eventWriter.openInterruptWindow(input.saving)
      session.emit("agent.turn.interrupted", { sessionId: session.sessionId, data: {}, ...(input.cut === undefined ? {} : { timestamp: input.cut.timestamp }) })
    },
    async parkCutWait(agentInput, onTurnParked, awaitedTaskCount, signal) {
      do {
        agentInput.takeOpeningInterrupt()
        await record()
        await onTurnParked({
          park: "interrupted", userResumeRequired: true, handoffWritten: false, turnCount: 0,
          activeBackgroundCount: awaitedTaskCount(), parkedOnBackgroundWork: false, waitRequested: false,
        })
        await agentInput.waitForHandBack(signal)
        // Another interrupt can overtake the hand-back before it reaches the worker.
      } while (!signal.aborted && agentInput.cut !== undefined)
    },
  }
}
