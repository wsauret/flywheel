import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import { readSessionMetadata } from "../../metadata/catalog/session-metadata-store.js"
import type { BackgroundWorkMeta } from "../background-work/background-work-types.js"
import type { BackgroundWorkTracking } from "../background-work/background-work.js"
import { readPendingTurnEnds } from "../chat-session-run-evidence.js"
import { installedChildSessionHistory } from "../module-session-operations.js"
import { awaitOwedChildren } from "../owed-work.js"

/** Gives a parent that a new process restores the child work its wait
 *  parks on, before its loop reads that work. Each child that a person
 *  interrupted is the parent's work again, as it was in the process that
 *  ended (PI-AGENT-025), and each child that the exit cut runs again. */
export async function restoreChildWork(input: {
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly parentSessionId: string
  readonly parentConversationId: string
  readonly tasks: Pick<BackgroundWorkTracking, "processRecord" | "track">
}): Promise<void> {
  const interrupted = await personInterruptedChildren(input)
  await awaitOwedChildren({ ...input, reader: input.projectionReader, liveStore: input.reader })
  for (const meta of interrupted) {
    // A person can resume the child while this parent opens.
    if (input.tasks.processRecord(meta.id)) continue
    input.tasks.track({ meta, done: Promise.resolve({ status: "interrupted", interruptedBy: "person", content: "" }) })
  }
}

async function personInterruptedChildren({ projectionReader: reader, parentSessionId, parentConversationId }: {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly parentSessionId: string
  readonly parentConversationId: string
}): Promise<readonly BackgroundWorkMeta[]> {
  const childSessionIds = (await readSessionMetadata(reader, parentSessionId))?.childSessionIds ?? []
  const histories = childSessionIds.length === 0 ? new Map<string, never>()
    : await installedChildSessionHistory().readParentReconciliationRuns(reader, parentSessionId, new Map(childSessionIds.map((id) => [id, undefined])))
  const paused = [...histories].flatMap(([sessionId, { runs, latestRunId }]) => {
    const run = runs.find(({ childRunId }) => childRunId === latestRunId)
    return run?.status === "paused" && run.conversationId !== undefined && run.parentConversationId === parentConversationId
      ? [{ sessionId, run, conversationId: run.conversationId }] : []
  })
  // The run saves the parent agent's interrupt as a person's. The child's
  // turn end is the authority for who interrupted it.
  const ends = await readPendingTurnEnds(reader, paused.map(({ conversationId }) => conversationId))
  const subagents = paused.flatMap(({ sessionId, run, conversationId }): BackgroundWorkMeta[] => {
    const end = ends.get(conversationId)
    if (end?.reason !== "paused" || end.pausedBy !== "person") return []
    const meta = {
      id: run.childRunId, type: "subagent", description: run.description,
      ...(run.parentToolUseId === undefined ? {} : { toolUseId: run.parentToolUseId }),
    }
    return [run.model === undefined ? meta : { ...meta, model: run.model, roleSessionId: sessionId }]
  })
  const runs = workflowRunReader(reader)
  const launched = (await runs.listOpen()).filter(({ run }) => run.launchedFrom.parentSessionId === parentSessionId && run.launchedFrom.conversationId === parentConversationId)
  const workflows = await Promise.all(launched.map(async ({ workflowId, run }): Promise<BackgroundWorkMeta[]> =>
    (await runs.readCut(workflowId))?.by === "person" ? [{ id: workflowId, type: "workflow", description: run.workflowDefinitionId, toolUseId: run.launchedFrom.toolUseId }] : []))
  return [...subagents, ...workflows.flat()]
}
