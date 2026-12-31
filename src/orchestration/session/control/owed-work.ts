/**
 * The work that the runtime owes its continuation (ARCH-SESSIONS-039).
 *
 * No record grants a continuation: the saved state decides it, so every
 * process that reads the store answers alike. A chat or a subagent is owed
 * one while its session is still active and its conversation ends at a cut
 * that an exit of the runtime made and that nothing continued
 * (`owesContinuation`). A workflow run has no lifecycle, so its hosted cell
 * stands for one (`hosted-workflow-cell.ts`), and its committed state says
 * whether it still needs a host. Continuing the work, interrupting it, and
 * closing its chat each change that same state, so none of them has
 * anything else to retire.
 *
 * A session whose agent waits for model capacity continues at its stated
 * time instead (`capacity-wait-cell.ts`).
 */

import { isSessionHistoryFailure, type AsyncEventStateReadSurface, type AsyncEventWriter, type InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"
import type { KeyedLanes } from "../../../infra/async/ordered-lane.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { interruptsRun } from "../../../workflows/run/run-facts.js"
import { loadQueueSnapshotFromReader } from "../../../workflows/vm/recovery/workflow-view.js"
import { readWorkflowControls } from "../../../workflows/vm/recovery/recovery-fold.js"
import { admitsAnotherAttempt, readyAttempt } from "../../../workflows/vm/graph/frontier.js"
import { startedAgents } from "../../../workflows/vm/host/host-commit-controller.js"
import type { PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import { workflowRunOwner, workflowRunReader } from "../../module-contract/module-catalog.js"
import { createConversationTreeWriter } from "../conversation/tree/conversation-tree-writer.js"
import { tryOpenConversationTree } from "../conversation/tree/conversation-tree-handle.js"
import { interruptedTurnEnd, isRuntimeInterruption, type ControlInterruption, type ExitCutInterrupt, type TurnInterruption } from "../conversation/turn-end-record.js"
import { readSessionMetadata } from "../metadata/catalog/session-metadata-store.js"
import { listActiveSessionCandidateIds } from "../metadata/session-metadata-projection.js"
import { workflowMembershipReader } from "../metadata/workflow-membership.js"
import { nextRunCut } from "../metadata/workflow-run-record.js"
import { capacityWaitRetirement, readCapacityWait, readCapacityWaits } from "./capacity-wait-cell.js"
import { readAttemptNeedsHost, readChildStop, readOwesContinuation } from "./chat-session-run-evidence.js"
import { dropHostedWorkflow, hostedWorkflowDrop, HOSTED_WORKFLOW_IN_FLIGHT_KIND, isHostedWorkflow } from "./hosted-workflow-cell.js"
import { liveWorkflowControl, notifyLiveSessionRemoved, whenLiveChildRun } from "./live-session-control.js"
import { installedChildSessionHistory } from "./module-session-operations.js"

const log = Log.create({ service: "owed-work" })

export type OwedWork =
  | { readonly kind: "chat" | "subagent"; readonly sessionId: string; readonly conversationId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }

/** The work of `id`, a session or a workflow run, that the runtime owes its
 *  continuation, or nothing. */
export async function readOwedWork(reader: AsyncEventStateReadSurface, id: string): Promise<OwedWork | undefined> {
  const session = await readSessionMetadata(reader, id)
  if (session === null) {
    return await workflowOwed(reader, id) ? { kind: "workflow", workflowId: id } : undefined
  }
  // An agent of a workflow continues inside its run, never on its own.
  if (session.kind === "workflow-agent" || session.lifecycleState !== "active") return undefined
  const { kind, conversationId } = session
  if (kind === "subagent") {
    const run = (await installedChildSessionHistory().readRuns(reader, id)).at(-1)
    if ((run?.status !== "created" && run?.status !== "paused") || run.conversationId !== conversationId) return undefined
  }
  if (!await readOwesContinuation(reader, conversationId) || await readCapacityWait(reader, id) !== undefined) return undefined
  return { kind, sessionId: id, conversationId }
}

/** Whether the runtime will continue `id` with no person's action: it owes
 *  the work its continuation, or the agent waits for model capacity. Every
 *  surface shows such work as running and offers its Interrupt, never its
 *  Resume (PI-REMOTE-012, PI-MODEL-039, PI-MODEL-063). */
export async function awaitsContinuation(reader: AsyncEventStateReadSurface, id: string): Promise<boolean> {
  return await readCapacityWait(reader, id) !== undefined || await readOwedWork(reader, id) !== undefined
}

async function workflowOwed(reader: AsyncEventStateReadSurface, workflowId: string): Promise<boolean> {
  if (!await isHostedWorkflow(reader, workflowId) || liveWorkflowControl(reader, workflowId)) return false
  const runs = workflowRunReader(reader)
  const run = await runs.readOpen(workflowId)
  const cut = await runs.readCut(workflowId)
  if (run === null || interruptsRun(cut) || await readChildStop(reader, run.launchedFrom) !== undefined) return false
  return await workflowNeedsHost(reader, workflowId, cut !== null)
}

/** Whether the committed state of a run needs a host again. A run that holds
 *  only agents that a person or a parent agent interrupted, or that wait for
 *  model capacity, does not. A run between two agents does: nothing else
 *  starts its next attempt. While an interrupt still holds the agents that
 *  have not started (`held`), only an agent that ran needs one. */
async function workflowNeedsHost(reader: AsyncEventStateReadSurface, workflowId: string, held: boolean): Promise<boolean> {
  const queue = await loadQueueSnapshotFromReader(reader, workflowId).catch((error: unknown) => {
    // A run whose attempts this build cannot read offers its own recovery
    // to the person, so no runtime continues it.
    if (!isSessionHistoryFailure(error)) throw error
    log.warn("a workflow's attempts cannot be read, so it is not continued", { workflowId })
    return null
  })
  if (queue === null || queue.status === "completed" || queue.status === "failed") return false
  const agents = startedAgents(queue)
  if (agents.length === 0 && !held) return true
  const sessionOf = new Map((await workflowMembershipReader(reader).list(workflowId)).map(({ conversationId, sessionId }) => [conversationId, sessionId]))
  const waiting = new Set((await readCapacityWaits(reader, [...sessionOf.values()])).map(({ sessionId }) => sessionId))
  const needs = await Promise.all(agents.map(async ({ conversationId }) =>
    !waiting.has(sessionOf.get(conversationId) ?? "") && await readAttemptNeedsHost(reader, conversationId)))
  return needs.some(Boolean) || await startsNextAgent(reader, workflowId, held)
}

/** Whether a run starts a ready agent by itself, whatever its started agents
 *  wait for. While an interrupt still holds the agents that have not started
 *  (`held`), only an agent that ran before starts. */
export async function startsNextAgent(reader: AsyncEventStateReadSurface, workflowId: string, held: boolean): Promise<boolean> {
  const control = (await readWorkflowControls(reader, [workflowId])).get(workflowId)?.control
  return control?.status === "executing" && admitsAnotherAttempt(control) && Boolean(readyAttempt(control, undefined, held))
}

/** One piece of work whose saved state could not be read. */
interface UnreadOwedWork {
  readonly id: string
  readonly error: unknown
}

/** All work of the project that the runtime owes its continuation. `settle`
 *  finishes the repair that an exit left a session before its state is read,
 *  because only the repair records the cut. Work that cannot be read never
 *  hides the rest. */
export async function listOwedWork(reader: AsyncEventStateReadSurface, settle: (sessionIds: readonly string[]) => Promise<void>): Promise<{ readonly owed: readonly OwedWork[]; readonly unread: readonly UnreadOwedWork[] }> {
  const [active, hostedIds] = await Promise.all([listActiveSessionCandidateIds(reader), reader.sessionsWithInFlight(HOSTED_WORKFLOW_IN_FLIGHT_KIND)])
  const hosted = new Set(hostedIds)
  const owed: OwedWork[] = []
  const unread: UnreadOwedWork[] = []
  for (const id of new Set([...active, ...hosted])) {
    try {
      await settle([id, ...hosted.has(id) ? (await workflowMembershipReader(reader).list(id)).map(({ sessionId }) => sessionId) : []])
      const work = await readOwedWork(reader, id)
      if (work) owed.push(work)
    } catch (error) {
      unread.push({ id, error })
    }
  }
  return { owed, unread }
}

/** The live runner that holds a session's conversation, which records an
 *  interrupt over an exit's cut through its own writer. */
interface ConversationHolder {
  interruptExitCut(by: ControlInterruption): Promise<ExitCutInterrupt>
}

interface OwedWorkPorts {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  /** Finishes the repair that an exit left the named sessions, because only
   *  the repair records the cut. Absent where no exit is repaired. */
  readonly settle?: (sessionIds: readonly string[]) => Promise<void>
  readonly manager: { updateLifecycleState(id: string, state: "inactive"): Promise<void> }
  /** Pauses the commands that the executor's keeper holds for a session at
   *  rest. Absent where no executor runs, so nothing holds them. */
  readonly pauseCommands?: (sessionId: string) => void
}

export interface OwedInterrupt extends OwedWorkPorts {
  readonly id: string
  /** Who interrupts: a person or a parent agent, or the runtime itself when
   *  the work refused its continuation, so the person can resume it. */
  readonly by: PausedBy
  /** The attempts of a workflow run that the interrupt names, or the whole
   *  run when absent. */
  readonly attemptIds?: readonly string[]
  readonly holder?: ConversationHolder
}

/** Interrupts work at rest that would continue on its own: work that the
 *  runtime owes its continuation, or whose agent waits for model capacity.
 *  Nothing runs to cut, so the interrupt records the turn end that names
 *  `by` over the exit's cut, and the work then waits for its Resume. Answers
 *  whether anything waited. */
export async function interruptOwedWork(input: OwedInterrupt): Promise<boolean> {
  const { reader, id, by } = input
  await input.settle?.([id])
  const session = await readSessionMetadata(reader, id)
  if (session === null) return await interruptOwedWorkflow(input)
  const wait = await readCapacityWait(reader, id)
  if (wait === undefined && await readOwedWork(reader, id) === undefined) return false
  const answer = isRuntimeInterruption(by) ? undefined : await input.holder?.interruptExitCut(by)
  if (answer === "running") return false
  if (answer !== "recorded") await endOwedTurn(input, { by, kind: session.kind, sessionId: id, conversationId: session.conversationId })
  log.info("an interrupt ended work that would have continued", { sessionId: id, by, capacity: wait !== undefined })
  return true
}

/** The members of a run in an interrupt's scope that would continue, and,
 *  for the whole run, the run itself. */
async function interruptOwedWorkflow(input: OwedInterrupt): Promise<boolean> {
  const { reader, id: workflowId, by, attemptIds } = input
  const members = await workflowConversations(reader, workflowId, attemptIds)
  await input.settle?.([...new Set([...members.values()].filter((id) => id !== undefined))])
  const owed = attemptIds === undefined && await workflowOwed(reader, workflowId)
  let interrupted = owed
  for (const [conversationId, sessionId] of members) {
    if (!await readOwesContinuation(reader, conversationId) && (sessionId === undefined || await readCapacityWait(reader, sessionId) === undefined)) continue
    if (sessionId === undefined) await recordInterrupt(input, { by, sessionId: workflowId, conversationId })
    else await endOwedTurn(input, { by, kind: "workflow-agent", sessionId, conversationId })
    interrupted = true
  }
  if (attemptIds === undefined && interrupted) {
    await recordRunInterrupt(input, workflowId, by)
  }
  if (interrupted) log.info("an interrupt ended a workflow that would have continued", { workflowId, by, whole: attemptIds === undefined })
  return interrupted
}

/** Ends the saved turn of a session that no runner holds and deactivates it.
 *  An interrupt of an agent pauses its work with it (ARCH-SESSIONS-018). */
export async function endOwedTurn(input: OwedWorkPorts, turn: {
  readonly by: Exclude<TurnInterruption, "exit">
  readonly kind: "chat" | "subagent" | "workflow-agent"
  readonly sessionId: string
  readonly conversationId: string
}): Promise<void> {
  const { by, kind, sessionId, conversationId } = turn
  if (kind !== "chat" && !isRuntimeInterruption(by)) await pauseOwedChildren(input, sessionId)
  if (kind === "subagent") {
    const history = installedChildSessionHistory()
    const run = (await history.readRuns(input.reader, sessionId)).at(-1)
    // Pause before the cut: either run status still allows continuation if
    // the cut has not landed, but a committed person cut must keep the parent waiting.
    if (run?.status === "created" && run.conversationId === conversationId) {
      await input.writer.append({ ...history.preparePaused(sessionId, run.childRunId, interruptedTurnEnd(by).pausedBy), urgent: !isRuntimeInterruption(by) })
    }
  }
  await recordInterrupt(input, turn, [capacityWaitRetirement])
  await input.manager.updateLifecycleState(sessionId, "inactive")
  // A script can wait for a child that no build started again.
  notifyLiveSessionRemoved(input.reader, sessionId)
}

/** Pauses the work of an agent at rest: its kept commands and each of its
 *  subagents that would continue. The agent may have saved its own interrupt
 *  after the supervisor stopped its children. */
export async function pauseOwedChildren(input: OwedWorkPorts, parentSessionId: string): Promise<void> {
  const { reader } = input
  input.pauseCommands?.(parentSessionId)
  for (const sessionId of (await readSessionMetadata(reader, parentSessionId))?.childSessionIds ?? []) {
    await input.settle?.([sessionId])
    const session = await readSessionMetadata(reader, sessionId)
    if (session?.kind !== "subagent" || !await awaitsContinuation(reader, sessionId)) continue
    await endOwedTurn(input, { by: "with-parent", kind: "subagent", sessionId, conversationId: session.conversationId })
  }
}

/** Close chat ends the chat's own owed turn and those of its subagents, not
 *  its workflows (PI-INTERACTION-119). Each takes its turn with the
 *  continuation of its session. It visits only active sessions and capacity
 *  waits, never every child that the chat launched. */
export async function closeOwedWork(input: OwedWorkPorts & { readonly lanes: KeyedLanes }, chatId: string): Promise<void> {
  const { reader, lanes } = input
  const candidates = new Set([
    ...await listActiveSessionCandidateIds(reader),
    ...(await readCapacityWaits(reader)).map(({ sessionId }) => sessionId),
  ])
  for (const id of candidates) {
    const session = await readSessionMetadata(reader, id)
    if (session === null || session.kind === "workflow-agent" || !await descendsFrom(reader, id, chatId)) continue
    const { conversationId, kind } = session
    await lanes.run(id, async () => {
      await input.settle?.([id])
      if (await awaitsContinuation(reader, id)) await endOwedTurn(input, { by: "close", kind, sessionId: id, conversationId })
    })
  }
}

/** Whether `sessionId` is `ancestorId` or a subagent below it, with no
 *  workflow between them. */
async function descendsFrom(reader: AsyncEventStateReadSurface, sessionId: string, ancestorId: string): Promise<boolean> {
  for (let id = sessionId; id !== ancestorId;) {
    const session = await readSessionMetadata(reader, id)
    if (session?.kind !== "subagent") return false
    id = session.launchedFrom.parentSessionId
  }
  return true
}

/** The conversations in an interrupt's scope and their member sessions. */
async function workflowConversations(reader: AsyncEventStateReadSurface, workflowId: string, attemptIds: readonly string[] | undefined): Promise<ReadonlyMap<string, string | undefined>> {
  const queue = await loadQueueSnapshotFromReader(reader, workflowId)
  const conversations = startedAgents(queue).flatMap(({ attemptId, conversationId }) => attemptIds === undefined || attemptIds.includes(attemptId) ? [conversationId] : [])
  if (conversations.length === 0) return new Map()
  const members = new Map((await workflowMembershipReader(reader).list(workflowId)).map(({ conversationId, sessionId }) => [conversationId, sessionId]))
  return new Map(conversations.map((id) => [id, members.get(id)]))
}

/** Persists a whole-run interrupt through the run's control owner. The write
 *  that records the cut also retires the run's hosted cell, so the interrupt
 *  waits for one save, and an exit cannot leave the cell behind the cut. */
async function recordRunInterrupt(input: Pick<OwedInterrupt, "reader" | "writer">, workflowId: string, by: PausedBy): Promise<void> {
  const current = await workflowRunReader(input.reader).readCut(workflowId)
  const next = nextRunCut(current, { by, timestamp: Date.now() })
  if (next === current) await dropHostedWorkflow(input.writer, workflowId)
  else await input.writer.append({ ...workflowRunOwner().cut(workflowId, next), inFlight: [hostedWorkflowDrop] })
}

/** Records the turn end of an interrupt at the tail of a conversation that
 *  no live runner holds, through the one conversation writer, which decides
 *  its text. */
async function recordInterrupt(
  ports: Pick<OwedInterrupt, "reader" | "writer">,
  { by, sessionId, conversationId }: { readonly by: Exclude<TurnInterruption, "exit">; readonly sessionId: string; readonly conversationId: string },
  inFlight?: readonly InFlightWrite[],
): Promise<void> {
  const tree = await tryOpenConversationTree({ conversationId, sessionId, store: ports.reader, writer: ports.writer })
  if (tree === null) throw new Error(`Conversation ${conversationId} has no tree to record the interrupt in`)
  try {
    await createConversationTreeWriter({ tree }).commitTurnEnd(by, inFlight)
  } finally {
    tree.dispose()
  }
}

/** How long a parent that the runtime continues waits for its children. The
 *  runtime continues them as soon as the parent's step has assembled the
 *  runtime they run under, so the bound covers only a child whose
 *  continuation fails. */
const OWED_CHILD_WAIT_MS = 10_000

/** Waits, before a continued step's first request, until each child of its
 *  conversation that the runtime owes a continuation runs again, so the step
 *  finds the work that it waits on (ARCH-SESSIONS-039). */
export async function awaitOwedChildren(input: { readonly reader: AsyncEventStateReadSurface; readonly liveStore: AsyncEventStateReadSurface; readonly parentSessionId: string; readonly parentConversationId: string }): Promise<void> {
  const { reader, liveStore, parentSessionId, parentConversationId } = input
  const owed: string[] = []
  for (const childId of (await readSessionMetadata(reader, parentSessionId))?.childSessionIds ?? []) {
    if ((await readOwedWork(reader, childId))?.kind !== "subagent") continue
    const run = (await installedChildSessionHistory().readRuns(reader, childId)).at(-1)
    if (run?.parentConversationId === parentConversationId) owed.push(childId)
  }
  if (owed.length === 0) return
  const waits = owed.map((childId) => whenLiveChildRun(liveStore, childId))
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), OWED_CHILD_WAIT_MS) })
  try {
    if (await Promise.race([Promise.all(waits.map(({ active }) => active)), bound]) === "timeout") {
      log.warn("a child that the runtime owes its continuation did not start; its parent continues without it", { parentSessionId, parentConversationId })
    }
  } finally {
    clearTimeout(timer)
    for (const wait of waits) wait.cancel()
  }
}
