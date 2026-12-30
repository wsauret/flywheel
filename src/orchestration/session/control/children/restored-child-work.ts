import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { interruptsRun } from "../../../../workflows/run/run-facts.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import type { TurnEnd } from "../../conversation/turn-end-record.js"
import { readSessionMetadata } from "../../metadata/catalog/session-metadata-store.js"
import { childRunSummary, type BackgroundWorkMeta } from "../background-work/background-work-types.js"
import type { BackgroundWorkRegistry } from "../background-work/background-work.js"
import { readPendingTurnEnds } from "../chat-session-run-evidence.js"
import type { ChildSessionControl } from "../messaging/child-session-control.js"
import { installedChildSessionHistory } from "../module-session-operations.js"
import { awaitOwedChildren } from "../owed-work.js"

const log = Log.create({ service: "restored-child-work" })

/** The conversation of a parent, and the registry that tracks its work. */
interface ParentWork {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly parentSessionId: string
  readonly parentConversationId: string
  readonly tasks: Pick<BackgroundWorkRegistry, "processRecord" | "track">
}

/** An agent that an interrupt pauses with its subagents: the control that
 *  continues them, and whether an interrupt holds the agent now. */
interface PausableParent {
  readonly children: Pick<ChildSessionControl, "resume">
  readonly isPaused: () => boolean
}

/** Gives a parent that a new process restores the child work its wait
 *  parks on, before its loop reads that work. Each child that a person
 *  interrupted is the parent's work again, as it was in the process that
 *  ended (PI-AGENT-025), and each child that the exit cut runs again. For an
 *  `agent`, unlike a chat, each subagent that its own interrupt paused runs
 *  again too, unless the agent is still interrupted. */
export async function restoreChildWork(input: ParentWork & { readonly reader: AsyncEventStateReadSurface; readonly agent?: PausableParent | undefined }): Promise<void> {
  const { tasks, agent } = input
  const subagents = await pausedSubagents(input)
  const interrupted = [
    ...subagents.flatMap(({ meta, end }) => end.pausedBy === "person" ? [meta] : []),
    ...await personInterruptedWorkflows(input),
  ]
  await awaitOwedChildren({ ...input, reader: input.projectionReader, liveStore: input.reader })
  if (agent && !agent.isPaused()) await continueWithParent({ ...input, agent }, subagents)
  for (const meta of interrupted) {
    // A person can resume the child while this parent opens.
    if (tasks.processRecord(meta.id)) continue
    tasks.track({ meta, done: Promise.resolve({ status: "interrupted", interruptedBy: "person", content: "" }) })
  }
}

/** Continues each subagent that the interrupt of its parent agent paused,
 *  through the parent's Resume of a child, once a hand-back continues the
 *  parent (PI-AGENT-177). The child's turn end tells it from a child that a
 *  person, the parent agent, or another cut of the runtime interrupted,
 *  which stays as it is. */
export async function continuePausedChildren(input: ParentWork & { readonly tasks: Pick<BackgroundWorkRegistry, "pausedSubagentsSettled">; readonly agent: PausableParent }): Promise<void> {
  // A Resume can come while a subagent still stops.
  await input.tasks.pausedSubagentsSettled()
  await continueWithParent(input, await pausedSubagents(input))
}

interface PausedSubagent {
  readonly sessionId: string
  readonly meta: BackgroundWorkMeta
  readonly end: Extract<TurnEnd, { reason: "paused" }>
}

async function continueWithParent({ parentSessionId, tasks, agent }: ParentWork & { readonly agent: PausableParent }, subagents: readonly PausedSubagent[]): Promise<void> {
  const paused = subagents.filter(({ end }) => end.withParent === true)
  if (paused.length === 0) return
  log.info("the Resume of an agent continues the subagents that its interrupt paused", { parentSessionId, childSessionIds: paused.map(({ sessionId }) => sessionId) })
  await Promise.all(paused.map(async ({ sessionId, meta }) => {
    const answer = await agent.children.resume(parentSessionId, sessionId).catch((error: unknown) => ({ ok: false as const, error: errorMessage(error) }))
    // Another interrupt that overtook this Resume leaves the child to the next one.
    if (answer.ok || agent.isPaused()) return
    // A person's own Resume of the child can come first.
    const status = tasks.processRecord(meta.id)?.status
    if (status === "running" || status === "stopping") return
    log.warn("a subagent that its parent's interrupt paused could not continue; its parent is told", { parentSessionId, childSessionId: sessionId, refusal: answer.error })
    tasks.track({ meta, done: Promise.resolve({ status: "interrupted", interruptedBy: "runtime", content: "" }) })
  }))
}

/** The subagents of the conversation whose latest run is paused, each with
 *  the turn end that names its interrupter. */
async function pausedSubagents({ projectionReader: reader, parentSessionId, parentConversationId }: ParentWork): Promise<readonly PausedSubagent[]> {
  const childSessionIds = (await readSessionMetadata(reader, parentSessionId))?.childSessionIds ?? []
  if (childSessionIds.length === 0) return []
  const histories = await installedChildSessionHistory().readParentReconciliationRuns(reader, parentSessionId, new Map(childSessionIds.map((id) => [id, undefined])))
  const paused = [...histories].flatMap(([sessionId, { runs, latestRunId }]) => {
    const run = runs.find(({ childRunId }) => childRunId === latestRunId)
    return run?.status === "paused" && run.parentConversationId === parentConversationId
      ? [{ sessionId, run }] : []
  })
  // The run saves the parent agent's interrupt as a person's. The child's
  // turn end is the authority for who interrupted it.
  const ends = await readPendingTurnEnds(reader, paused.map(({ run }) => run.conversationId))
  return paused.flatMap(({ sessionId, run }): PausedSubagent[] => {
    const end = ends.get(run.conversationId)
    if (end?.reason !== "paused") return []
    const meta = { id: run.childRunId, type: "subagent", description: run.description, ...childRunSummary(run.agentType, run.description), toolUseId: run.parentToolUseId }
    return [{ sessionId, end, meta: run.model === undefined ? meta : { ...meta, model: run.model, roleSessionId: sessionId } }]
  })
}

async function personInterruptedWorkflows({ projectionReader: reader, parentSessionId, parentConversationId }: ParentWork): Promise<readonly BackgroundWorkMeta[]> {
  const runs = workflowRunReader(reader)
  const launched = (await runs.listOpen()).filter(({ run }) => run.launchedFrom.parentSessionId === parentSessionId && run.launchedFrom.conversationId === parentConversationId)
  const workflows = await Promise.all(launched.map(async ({ workflowId, run }): Promise<BackgroundWorkMeta[]> => {
    const cut = await runs.readCut(workflowId)
    return interruptsRun(cut) && cut.by === "person" ? [{ id: workflowId, type: "workflow", description: run.workflowDefinitionId, ...childRunSummary("workflow", run.workflowDefinitionId), toolUseId: run.launchedFrom.toolUseId }] : []
  }))
  return workflows.flat()
}
