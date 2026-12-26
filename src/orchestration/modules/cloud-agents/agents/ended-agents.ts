/** Which agents ended for good, as the project's store says it, for work that an exit kept from landing. */

import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { startedAgents } from "../../../../workflows/vm/host/host-commit-controller.js"
import { loadQueueSnapshotFromReader } from "../../../../workflows/vm/recovery/workflow-view.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import { readChildStop } from "../../../session/control/chat-session-run-evidence.js"
import { isFinalSubagentRun } from "../../../session/control/child-continuation.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { sessionDisplayName } from "../../../session/metadata/schemas.js"

export interface EndedAgent {
  readonly name: string
  /** Who hears of work that did not land. Absent for an agent whose session was deleted. */
  readonly parent?: { readonly sessionId: string; readonly conversationId: string }
}

/** The agent of a session when its run is over, or undefined while a runtime or a person can continue it. */
export async function readEndedAgent(reader: AsyncEventStateReadSurface, sessionId: string): Promise<EndedAgent | undefined> {
  const session = await readSessionMetadata(reader, sessionId)
  if (session === null) return { name: sessionId }
  const name = sessionDisplayName({ id: sessionId, session })
  if (session.kind === "subagent") {
    const run = (await installedChildSessionHistory().readRuns(reader, sessionId)).at(-1)
    if (run === undefined) return undefined
    // A run that failed waits for a message. Its machine has nothing to do until then.
    if (!isFinalSubagentRun(run.status) && run.status !== "failed" && run.status !== "partial") return undefined
    return { name, parent: { sessionId: session.launchedFrom.parentSessionId, conversationId: run.parentConversationId } }
  }
  if (session.kind !== "workflow-agent") return undefined
  const { workflowId } = session.workflowMembership
  const runs = workflowRunReader(reader)
  const run = await runs.read(workflowId)
  if (run === null) return { name }
  const { parentSessionId, conversationId } = run.launchedFrom
  const ended: EndedAgent = { name, parent: { sessionId: parentSessionId, conversationId } }
  if (await runs.readOpen(workflowId) === null || await readChildStop(reader, run.launchedFrom) !== undefined) return ended
  const started = startedAgents(await loadQueueSnapshotFromReader(reader, workflowId))
  return started.some((agent) => agent.conversationId === session.conversationId) ? undefined : ended
}
