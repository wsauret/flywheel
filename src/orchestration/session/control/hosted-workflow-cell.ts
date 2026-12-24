import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightPut, InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"

/** A workflow run that a served executor hosts. The executor puts the cell
 *  before the run's host starts and drops it once the run is at rest, and an
 *  exit of the runtime leaves it. It is to a run what the active lifecycle is
 *  to a session: a run has no lifecycle, and between two agents nothing else
 *  tells a run that an exit cut from one that rests (ARCH-SESSIONS-039). */
export const HOSTED_WORKFLOW_IN_FLIGHT_KIND = "workflow.hosted"

export const hostedWorkflowPut: InFlightPut = {
  op: "put", kind: HOSTED_WORKFLOW_IN_FLIGHT_KIND, key: HOSTED_WORKFLOW_IN_FLIGHT_KIND, payload: { version: 1 },
}

/** Retires the cell with the append that carries it. */
export const hostedWorkflowDrop: InFlightWrite = { op: "drop", kind: HOSTED_WORKFLOW_IN_FLIGHT_KIND, key: HOSTED_WORKFLOW_IN_FLIGHT_KIND }

export async function putHostedWorkflow(writer: AsyncEventWriter, workflowId: string): Promise<void> {
  const { kind, key, payload } = hostedWorkflowPut
  await writer.putInFlight(workflowId, kind, key, payload)
}

export async function dropHostedWorkflow(writer: AsyncEventWriter, workflowId: string): Promise<void> {
  await writer.dropInFlight(workflowId, HOSTED_WORKFLOW_IN_FLIGHT_KIND, HOSTED_WORKFLOW_IN_FLIGHT_KIND)
}

export async function isHostedWorkflow(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, workflowId: string): Promise<boolean> {
  return (await reader.readInFlight(workflowId, HOSTED_WORKFLOW_IN_FLIGHT_KIND)).length > 0
}
