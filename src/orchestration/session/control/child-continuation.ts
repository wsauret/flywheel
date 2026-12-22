import type { PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import type { ChildRunStatus, StoppedBy } from "../../../protocol/runtime/app-service-types.js"
import type { TurnEnd } from "../conversation/turn-end-record.js"
import type { WorkflowAgentTurnEnd } from "./chat-session-run-evidence.js"
import { WHOLE_WORKFLOW, type WorkflowDeliveryAddress } from "../conversation/addressed-workflow-messages.js"
import { addressReachesAgent } from "../../../workflows/context-bundle/context-facts.js"

/** The latest cut of a child's work, as its parent's continuation reads it:
 *  - `interrupt`: a person, the parent agent, or the runtime interrupted it.
 *  - `exit`: the process that ran it exited unexpectedly.
 *  - `cancel`: a person or the parent agent canceled it. A Cancel is final:
 *    nothing continues the child (ARCH-SESSIONS-016).
 *  - `attempt`: its attempt ended on its own without completing, as a failed
 *    or partial run does. */
export type ChildCut =
  | { readonly kind: "interrupt"; readonly by: PausedBy }
  | { readonly kind: "exit" }
  | { readonly kind: "cancel"; readonly by: StoppedBy }
  | { readonly kind: "attempt" }

/** The one admission of a parent agent's continuation of its own child,
 *  which decides both its Resume and whether its message hands the child
 *  back: the parent may continue every non-final cut that a person did not
 *  make (ARCH-SESSIONS-019). The person's latest decision wins
 *  (ARCH-SESSIONS-018), so work that a person interrupted continues only
 *  when a person continues it, and a Cancel admits no continuation at all.
 *  A person's own Resume and message do not read this: they continue every
 *  cut that is not final. */
export function parentMayContinue(cut: ChildCut): boolean {
  switch (cut.kind) {
    case "exit":
    case "attempt": return true
    case "interrupt": return cut.by !== "person"
    case "cancel": return false
  }
}

/** Why the parent agent may not continue a child that a person interrupted:
 *  the person's latest decision wins. */
export const PERSON_INTERRUPT_REFUSAL = "A person interrupted this child, so only a person can continue it, with Resume or a message."

/** The strongest cut among reached attempts: person, parent, runtime, then
 *  unexpected exit. Sibling evidence outside the address grants no authority. */
export function workflowStepCut(agents: readonly WorkflowAgentTurnEnd[], address: WorkflowDeliveryAddress = WHOLE_WORKFLOW): ChildCut | undefined {
  const ends = agents.filter(({ agent }) => addressReachesAgent(address.addressedTo, agent)).map(({ turnEnd }) => turnEnd?.end)
  for (const by of ["person", "agent", "runtime"] as const) {
    if (ends.some((end) => end?.reason === "paused" && end.pausedBy === by)) return { kind: "interrupt", by }
  }
  return ends.some((end) => end?.reason === "crash") ? { kind: "exit" } : undefined
}

/** Whether a subagent's latest run status makes the child final: it
 *  completed, or a person (`stopped`) or its parent agent (`cancelled`)
 *  canceled it. Final work admits no Resume, message, or Cancel; failed,
 *  partial, and interrupted runs are not final (PI-AGENT-072). */
export function isFinalSubagentRun(status: ChildRunStatus): boolean {
  return status === "completed" || status === "stopped" || status === "cancelled"
}

/** The cut that a subagent's latest run ended with, or nothing for a run
 *  that runs or completed. A paused or interrupted run names its
 *  interrupter from the newest turn-end record of its conversation
 *  (`readPendingTurnEnd`), the one authority for who interrupted it. A
 *  paused run's own `pausedBy` stands only for a conversation that holds no
 *  such record. An interrupted run with no such record exited unexpectedly. */
export function subagentRunCut(run: { readonly status: ChildRunStatus; readonly pausedBy?: PausedBy }, recorded: TurnEnd | undefined): ChildCut | undefined {
  const recordedBy = recorded?.reason === "paused" ? recorded.pausedBy : undefined
  switch (run.status) {
    case "paused": {
      const by = recordedBy ?? run.pausedBy
      return by ? { kind: "interrupt", by } : { kind: "exit" }
    }
    case "interrupted": return recordedBy ? { kind: "interrupt", by: recordedBy } : { kind: "exit" }
    case "stopped": return { kind: "cancel", by: "person" }
    case "cancelled": return { kind: "cancel", by: "agent" }
    case "failed":
    case "partial": return { kind: "attempt" }
    case "created": return recordedBy ? { kind: "interrupt", by: recordedBy } : undefined
    case "completed": return undefined
  }
}
