import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { workflowAgentTitle } from "../../../protocol/client/work/workflow/workflow-agent.js"
import { attemptNodeIdOf } from "../../../workflows/control-facts/graph-types.js"
import { createReplayingWorkflowView } from "../../../workflows/vm/recovery/workflow-view.js"

/** The human title of the session that runs `attemptId`, from its run's
 *  plan: its phase and its item key or agent id. The plan comes from the
 *  run's registered queue projection. Undefined when the plan is unreadable
 *  or holds no agent for the attempt. */
export async function readWorkflowAgentSessionTitle(reader: AsyncEventStateReadSurface, workflowId: string, attemptId: string): Promise<string | undefined> {
  const view = await createReplayingWorkflowView(reader, workflowId).read()
  const agentNodeId = attemptNodeIdOf(attemptId)
  return view === null || agentNodeId === null ? undefined : workflowAgentTitle({ attempts: [], tree: view.tree }, agentNodeId)
}
