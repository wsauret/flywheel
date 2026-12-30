import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { AttachedRuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import type { ModuleDomainBinding } from "../../../../protocol/client/modules/module-domain.js"
import { createWorkflowReadings, type WorkflowReadings } from "../../../../protocol/client/work/workflow/workflow-readings.js"
import type { ProtocolModuleWorkflowDomain } from "../../../../protocol/modules.js"
import type { RuntimeUiPatchPayload } from "../../../../protocol/runtime/runtime-ui-protocol-types.js"

/** The shared workflow readings of one domain, with reactive reads. */
export interface WorkflowDomainIntake<View> extends WorkflowReadings<View> {
  readonly scope: "workflow"
  /** Each read tracks this workflow alone, also before anything holds it. */
  view(workflowId: string): View | undefined
}

interface ChangeCounts { [workflowId: string]: number }

export function createWorkflowDomainIntake<View>(
  binding: ModuleDomainBinding<ProtocolModuleWorkflowDomain, "workflow", RuntimeUiPatchPayload, View>,
  client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">,
): WorkflowDomainIntake<View> {
  const readings = createWorkflowReadings({ binding, client })
  onCleanup(readings.dispose)
  // The shared readings own each value. The store holds only a count of its
  // changes, so no view is wrapped in a store proxy.
  const [changes, setChanges] = createStore<ChangeCounts>({})
  readings.onChange((id) => setChanges(id, (count) => (count ?? 0) + 1))
  return {
    ...readings,
    scope: "workflow",
    reading(id) {
      void changes[id]
      return readings.reading(id)
    },
    view(id) {
      void changes[id]
      return readings.view(id) ?? undefined
    },
  }
}
