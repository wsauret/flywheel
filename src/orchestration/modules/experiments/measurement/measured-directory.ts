import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { within } from "../../../agent-runtime/tools/files/tool-paths.js"
import { treeRootSessionIdOf } from "../../../session/control/messaging/session-messaging.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { createExperimentProjection } from "../state/projection.js"

/** Whether an agent works in the directory where the experiment of its chat measured the baseline and the noise floor
 *  (PI-CLOUD-005). An experiment belongs to the chat at the root of the tree. */
export async function measuredInExperiment(reader: AsyncEventStateReadSurface, agent: { readonly sessionId: string; readonly executionCwd: string }): Promise<boolean> {
  const chatId = await treeRootSessionIdOf({ read: (id) => readSessionMetadata(reader, id) }, agent.sessionId)
  const configuration = (await createExperimentProjection(reader, chatId).replay())?.configuration
  return configuration ? within(agent.executionCwd, configuration.workDir) : false
}
