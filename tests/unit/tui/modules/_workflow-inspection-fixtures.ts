import type { WorkflowInspection } from "../../../../src/tui/modules/workflows/inspection.js"
import type { LoadedWorkflowView } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { currentHeld } from "../../../helpers/current-held.js"

/** What a workflow's viewers read, with a plan that has answered once `view` holds one. */
export function workflowInspection(readings: Pick<WorkflowInspection, "detail" | "live"> & { readonly view: () => LoadedWorkflowView | undefined } & Partial<Pick<WorkflowInspection, "plan" | "retryPlan">>): WorkflowInspection {
  const { view, ...given } = readings
  return { plan: () => currentHeld<LoadedWorkflowView | null>(view()), retryPlan: () => {}, ...given }
}
