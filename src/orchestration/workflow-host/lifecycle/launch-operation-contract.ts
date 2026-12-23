import { moduleHostHandle } from "../../../infra/definitions/modules/retained-operation-hosts.js"
import type { ChildCut } from "../../session/control/child-continuation.js"
import type { WorkflowDeliveryAddress } from "../../session/conversation/addressed-workflow-messages.js"
import type { BackgroundWorkTracking } from "../../session/control/background-work/background-work.js"
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import type { ResumeAnswer, ResumeWindow } from "../../session/control/resume-deadline.js"

/** The host a composition binds for the workflows that chats launched: the
 *  workflow controller, through which the workflows module stops and resumes
 *  them. */
export interface WorkflowLaunchHost {
  /** Observes an existing live run from a replacement parent, without starting work. */
  restoreLaunchTracking(childSessionId: string, tasks: BackgroundWorkTracking): Promise<void>
  /** The one Stop of a launched workflow, whatever its origin: it records
   *  the Stop as the result of the parent's launching call and answers a
   *  model's waiting call from it. It then starts the parent's
   *  reconciliation and the child's teardown, and it resolves without
   *  waiting for either. It reads the child's durable binding, so it needs
   *  no memory of the launch. A Stop of a call that already holds a result
   *  changes nothing. */
  stopLaunch(childSessionId: string, stoppedBy: "person" | "agent"): Promise<void>
  /** The latest cut that a launched workflow waits on: the interrupt that
   *  its live runner carries or recorded, else its agent's turn end, or
   *  nothing for a workflow that no cut ended. */
  launchCut(childSessionId: string, address?: WorkflowDeliveryAddress): Promise<ChildCut | undefined>
  /** The parent agent's Resume of the workflow its call launched. It is
   *  admitted only when `parentMayContinue` admits the latest cut, and then
   *  continues the workflow as a person's Resume does. When `window`
   *  closes before the new run starts, the Resume rejects with its reason
   *  and starts nothing. `turnBudget` is the budget of the agents that the Resume runs
   *  again in a new attempt, in place of their default (PI-AGENT-139). A
   *  live run whose addressed agents work, or none of whose addressed
   *  agents waits, answers `nothingToResume` and changes nothing
   *  (PI-AGENT-141). */
  resumeLaunch(childSessionId: string, address?: WorkflowDeliveryAddress, window?: ResumeWindow, turnBudget?: TurnBudget): Promise<ResumeAnswer>
}

export const workflowLaunchHost = moduleHostHandle<WorkflowLaunchHost>("workflow-launch")

