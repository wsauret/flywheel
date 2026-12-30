import { mountSessionSwitch } from "../../../app/sheets/session-switch/session-switch-fixture.js"
import { NO_READING } from "../inspection.js"
import { WorkflowModelsSheet } from "./models-sheet.js"

/** The model settings of one run, over the runtime that the other surfaces of the shared behaviour test use. */
export function mountWorkflowModels() {
  return mountSessionSwitch((client, followRun) => (
    <WorkflowModelsSheet host={client} workflowId="run" onClose={() => {}} inspect={(_id, listener) => { followRun((detail) => { listener({ ...NO_READING, detail }) }); return () => {} }} />
  ))
}
