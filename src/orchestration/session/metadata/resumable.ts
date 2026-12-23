import type { WorkflowView } from "../../../workflows/view/types.js"
import { isResumable, type SessionLifecycleState } from "./types.js"

interface WorkflowResumeCandidate {
  lifecycleState: SessionLifecycleState
  workflowState?: WorkflowView["status"]
}

/** Whether a workflow's lifecycle and control state can take a Resume: it
 *  rests and its control has not completed. It does not read finality: a
 *  canceled workflow is final too, which its caller reads from the
 *  launching call first (`isFinalWorkflow`). */
export function isWorkflowResumeCandidate(candidate: WorkflowResumeCandidate): boolean {
  return isResumable(candidate.lifecycleState)
    && candidate.workflowState !== undefined
    && candidate.workflowState !== "completed"
}
