import { createEffect, createMemo, onCleanup, untrack, type Accessor } from "solid-js"
import type { WorkflowDetail } from "../../../protocol/modules/workflows.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../protocol/session/workflow-view-protocol-types.js"
import type { ModuleDomainIntakes } from "../../hooks/state/domains/create-module-domain-intakes.js"
import { hold, IDLE, type Held } from "../../../protocol/runtime/reading.js"
import { workflowSurfaceReads } from "../../../protocol/client/work/workflow/workflow-surface.js"

export interface WorkflowInspection {
  readonly detail: Accessor<WorkflowDetail | undefined>
  /** The workflow's plan. A ready null means that the workflow has none. */
  readonly plan: Accessor<Held<LoadedWorkflowView | null>>
  /** Reads the plan again, as for Retry. */
  readonly retryPlan: () => void
  readonly live: Accessor<readonly WorkflowAgentLive[]>
}

/** Holds only workflow cursors. Agent output and activation use the real session. */
export function createWorkflowInspection(intakes: ModuleDomainIntakes, workflowId: Accessor<string>): WorkflowInspection {
  createEffect(() => {
    const id = workflowId()
    const reads = workflowSurfaceReads({ kind: "page" })
    const holds = untrack(() => [
      ...(reads.detail ? [intakes.workflow_detail.retain(id)] : []),
      ...(reads.view ? [intakes.workflow_view.retain(id)] : []),
      ...(reads.live ? [intakes.workflow_live.retain(id)] : []),
    ])
    onCleanup(() => { for (const held of holds) held.release() })
  })
  const plan = createMemo<Held<LoadedWorkflowView | null>>((shown) => hold(shown, workflowId(), intakes.workflow_view.reading(workflowId())), IDLE)
  return {
    detail: () => intakes.workflow_detail.view(workflowId()),
    plan,
    retryPlan: () => { intakes.workflow_view.refresh(untrack(workflowId)) },
    live: () => intakes.workflow_live.view(workflowId())?.agents ?? [],
  }
}
