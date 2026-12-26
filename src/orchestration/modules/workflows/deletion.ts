import type { ModuleWorkflowRuns } from "../../module-contract/module-seams.js"
import { recordChildWorkflowStop } from "../../session/control/children/child-workflow-result.js"
import { reconcileChildSessionCompletions } from "../../session/control/children/child-session-reconciliation.js"
import { endRunWork } from "../../workflow-host/attempt/kept-work.js"

/** The launching call settles before teardown, which can wait on its parent. The teardown can leave the parent another
 *  notice, about agents' work that did not land, which goes to the parent after it. A project that opens finishes an
 *  earlier deletion without `abort`: no agent can run there, and a landing would hold the open. */
export const settleWorkflowDeletion: ModuleWorkflowRuns["settleDeletion"] = async (input) => {
  const { run, abort, deliverNotification } = input
  const { parentSessionId, toolUseId } = run.launchedFrom
  await recordChildWorkflowStop({
    reader: input.reader, projectionReader: input.projectionReader, writer: input.writer,
    parentSessionId, toolUseId,
    childSessionId: input.workflowId, workflowDefinitionId: run.workflowDefinitionId, stoppedBy: "person",
  })
  await reconcileChildSessionCompletions({
    parentSessionId, reader: input.reader,
    projectionReader: input.projectionReader, writer: input.writer,
    ...(deliverNotification ? { deliverNotification: (notice) => deliverNotification(parentSessionId, notice) } : {}),
  })
  if (!abort) return
  for (const notice of await endRunWork(input, () => abort(input.workflowId))) await deliverNotification?.(parentSessionId, notice)
}
