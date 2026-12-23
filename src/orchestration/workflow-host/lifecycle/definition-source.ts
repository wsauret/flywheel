/** The recorded definition each workflow operation runs (ARCH-WORKFLOWS-013).
 *  A workflow file that a chat agent launched by path comes from that file at
 *  launch, and from the `definition.loaded` record of its run after that:
 *  the run never reads the file again, so a resume works after the file is
 *  deleted or edited. Admission resolves the definition once and every layer
 *  below it receives the object. */

import type { AsyncEventReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { readRunDefinitionLineage } from "../../../workflows/run/definition-provenance-projection.js"
import { recordedWorkflow } from "../../../workflows/definitions/loader.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { WorkflowDefinitionResolution, WorkflowDefinitionResolver } from "./workflow-admission.js"

/** The definition an existing run executes. A run that a workflow file
 *  started rebuilds its definition from the record its launch committed: the
 *  inline briefs and contracts are in the record. A record that the current
 *  grammar does not decode, and a run without a record, refuses execution but
 *  keeps its history viewable. */
export function runDefinition(input: {
  readonly reader: AsyncEventReadSurface
  readonly sessionId: string
  readonly workflowDefinitionId: string
}): WorkflowDefinitionResolver {
  return async (): Promise<WorkflowDefinitionResolution> => {
    const recorded = (await readRunDefinitionLineage(input.reader, input.sessionId)).definitions[`workflow:${input.workflowDefinitionId}`]
    if (recorded?.provenance === undefined) return { ok: false, reason: `the run recorded no definition of workflow ${input.workflowDefinitionId}` }
    try {
      return { ok: true, workflow: recordedWorkflow(recorded.definition, recorded.provenance) }
    } catch (error) {
      return { ok: false, reason: `the recorded definition of workflow ${input.workflowDefinitionId} cannot be read: ${errorMessage(error)}` }
    }
  }
}
