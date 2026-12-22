import { isSessionHistoryFailure, type AsyncEventStateReadSurface, type AsyncEventWriter, type EventStoreAppend } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { loadQueueSnapshotFromReader } from "../../../workflows/vm/recovery/workflow-view.js"
import { readWorkflowContinuationSequence, readWorkflowControls } from "../../../workflows/vm/recovery/recovery-fold.js"
import { admitsAnotherAttempt, readyAttempt } from "../../../workflows/vm/graph/frontier.js"
import { startedAgents } from "../../../workflows/vm/host/host-commit-controller.js"
import { addressReachesAgent } from "../../../workflows/context-bundle/context-facts.js"
import { WHOLE_WORKFLOW, type WorkflowDeliveryAddress } from "../conversation/addressed-workflow-messages.js"
import { installedChildSessionHistory, retainedOperationContinuations } from "./module-session-operations.js"
import type { ChildSessionRun, RetainedOperationContinuation, RetainedOperationContinuationTarget } from "../../module-contract/module-seams.js"
import { whenLiveChildRun, type LiveChildControl } from "./live-session-control.js"
import { readConversationTail, readWaitsAtRuntimeInterrupt, readWorkflowControlBoundary } from "./chat-session-run-evidence.js"
import { tryOpenConversationTree } from "../conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../conversation/tree/conversation-tree-writer.js"
import type { ControlInterruption, PlannedCutInterrupt } from "../conversation/turn-end-record.js"
import type { PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import type { SessionManager } from "../manager.js"
import type { SessionMetadataReader } from "../metadata/schemas.js"
import { readSessionMetadata } from "../metadata/catalog/session-metadata-store.js"
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import { authorizesConversationBoundary, continuationTargetId, conversationContinuationBoundary, decodedContinuations, plannedContinuationSwap, plannedContinuationWrite, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, readPlannedSessionContinuationAsync, type PlannedSessionContinuation } from "../conversation/tree/planned-continuation-cell.js"
import { workflowRunOwner, workflowRunReader } from "../../module-contract/module-catalog.js"
import { nextRunCut } from "../metadata/workflow-run-record.js"
import { workflowMembershipReader } from "../metadata/workflow-membership.js"
import type { WorkflowInterruptSelection } from "./messaging/workflow-addressing.js"

const log = Log.create({ service: "planned-session-continuation" })

/** The duration before a stop or interrupt continues past a stalled cut. */
export const PLANNED_CUT_LIMIT_MS = 30_000

/** Every continuation row of the project, or of `only` those sessions, that
 *  `select` keeps. */
async function plannedContinuationsWhere<T extends PlannedSessionContinuation>(reader: Pick<AsyncEventStateReadSurface, "sessionsWithInFlight" | "readInFlight">, select: (continuation: PlannedSessionContinuation) => continuation is T, only?: readonly string[]): Promise<readonly T[]> {
  const sessions = only ?? await reader.sessionsWithInFlight(PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND)
  return (await Promise.all(sessions.map(async (sessionId) =>
    decodedContinuations(await reader.readInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND), sessionId)
      .flatMap(({ continuation }) => select(continuation) ? [continuation] : [])))).flat()
}

/** Every session the replacement `handoffId` authorized to continue. */
export function plannedContinuationsFor(reader: AsyncEventStateReadSurface, handoffId: string): Promise<readonly PlannedSessionContinuation[]> {
  return plannedContinuationsWhere(reader, (continuation): continuation is PlannedSessionContinuation => continuation.handoffId === handoffId)
}

/** The row of a capacity wait, which names the time it continues at. */
export type CapacityWaitRow = PlannedSessionContinuation & { readonly continuesAt: number }

/** Every capacity wait's row of the project, or of `only` those sessions. */
export function capacityContinuations(reader: Pick<AsyncEventStateReadSurface, "sessionsWithInFlight" | "readInFlight">, only?: readonly string[]): Promise<readonly CapacityWaitRow[]> {
  return plannedContinuationsWhere(reader, (continuation): continuation is CapacityWaitRow => continuation.handoffId === undefined && continuation.continuesAt !== undefined, only)
}

/** What the continuation readers read beside the row: the durable facts and
 *  the session metadata that names a chat's conversation. */
interface ContinuationEvidence {
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly manager: SessionMetadataReader & Partial<Pick<SessionManager, "updateLifecycleState">>
}

/** The run `runId` of the child `sessionId`, read from its run facts. */
async function childRun(reader: AsyncEventStateReadSurface, sessionId: string, runId: string | undefined): Promise<ChildSessionRun | undefined> {
  const latest = (await installedChildSessionHistory().readRuns(reader, sessionId)).at(-1)
  return latest?.childRunId === runId ? latest : undefined
}

/** The reached conversations of the work a continuation names. Workflow
 * attempts remain independent while their session shares one successor row. */
async function workConversations(input: ContinuationEvidence, continuation: PlannedSessionContinuation, address: WorkflowDeliveryAddress = WHOLE_WORKFLOW): Promise<readonly string[]> {
  if (continuation.target.kind === "subagent") {
    const id = (await childRun(input.projectionReader, continuation.target.sessionId, continuation.runId))?.conversationId
    return id === undefined ? [] : [id]
  }
  if (continuation.target.kind === "chat" || continuation.target.kind === "workflow-agent") {
    const session = await input.manager.read(continuation.target.sessionId)
    return session?.kind === continuation.target.kind ? [session.conversationId] : []
  }
  const queue = await loadQueueSnapshotFromReader(input.projectionReader, continuationTargetId(continuation.target)).catch((error: unknown) => {
    // A workflow whose attempt rows this build cannot read has no attempt to
    // continue: its Resume asks for a recovery message instead. So no
    // successor owes it a continuation, and the session still opens.
    if (!isSessionHistoryFailure(error)) throw error
    log.warn("planned continuation skipped: the workflow's attempt rows cannot be read", { workflowId: continuationTargetId(continuation.target) })
    return null
  })
  if (queue?.followUpConversationId !== undefined) return isTargeted(address) ? [] : [queue.followUpConversationId]
  if (queue?.status === "completed" || queue?.status === "failed") return []
  return startedAgents(queue).filter(({ agent }) => addressReachesAgent(address.addressedTo, agent)).map(({ conversationId }) => conversationId)
}

async function waitingConversations(input: ContinuationEvidence, continuation: PlannedSessionContinuation, address?: WorkflowDeliveryAddress): Promise<readonly string[]> {
  const conversations = await workConversations(input, continuation, address)
  return (await Promise.all(conversations.map(async (id) => await waitsAtAuthorizedBoundary(input.projectionReader, id, continuation) ? id : undefined)))
    .filter((id): id is string => id !== undefined)
}

async function waitsAtAuthorizedBoundary(reader: AsyncEventStateReadSurface, conversationId: string, continuation: PlannedSessionContinuation): Promise<boolean> {
  if (!continuation.boundary || continuation.boundary.kind === "workflow") return await readWaitsAtRuntimeInterrupt(reader, conversationId)
  if (continuation.boundary.conversationId !== conversationId) return false
  const tail = await readConversationTail(reader, conversationId)
  return tail !== undefined && authorizesConversationBoundary(continuation, conversationContinuationBoundary(conversationId, tail.entries))
}

function isTargeted(address: WorkflowDeliveryAddress | undefined): boolean {
  return address !== undefined && !address.addressedTo.some(({ _tag }) => _tag === "workflow")
}

/** What still waits at the authorized cut: a conversation with no Resume
 *  since the runtime stopped it, a workflow between model turns, or a
 *  retained operation that has not passed its dispatch point. */
export interface PlannedContinuationWork {
  readonly conversationId?: string
  readonly workflowId?: string
  readonly operations: readonly {
    readonly operation: RetainedOperationContinuation
    readonly target: RetainedOperationContinuationTarget
  }[]
}

async function waitingConversation(input: ContinuationEvidence, continuation: PlannedSessionContinuation): Promise<PlannedContinuationWork | undefined> {
  const operations = (await Promise.all((continuation.operations ?? []).map(async (operation) => {
    const owner = retainedOperationContinuations().find((candidate) => candidate.kind === operation.kind)
    const target = owner ? await owner.resolve({ reader: input.projectionReader, manager: input.manager, operation }) : null
    return target ? { operation, target } : null
  }))).filter((work): work is PlannedContinuationWork["operations"][number] => work !== null)
  if (operations.length > 0) return { operations }
  if (continuation.target.kind === "workflow") {
    const id = continuation.target.workflowId
    const cut = await workflowRunReader(input.projectionReader).readCut(id)
    if (cut?.by === "person" || cut?.by === "agent") return undefined
    if (continuation.boundary?.kind === "workflow"
      && await readWorkflowContinuationSequence(input.projectionReader, id) !== continuation.boundary.sequence) return undefined
  }
  if (continuation.target.kind === "subagent") {
    const conversationId = (await waitingChildRun(input, continuation))?.conversationId
    return conversationId ? { conversationId, operations: [] } : undefined
  }
  const conversationId = (await waitingConversations(input, continuation))[0]
  if (conversationId === undefined && continuation.target.kind === "workflow") {
    const { workflowId } = continuation.target
    const queue = await loadQueueSnapshotFromReader(input.projectionReader, workflowId)
    if (queue && (queue.status === "idle" || queue.status === "running" || queue.status === "paused")) {
      const agents = startedAgents(queue)
      if (agents.length === 0 || (await Promise.all(agents.map((agent) => readWorkflowControlBoundary(input.projectionReader, agent.conversationId)))).some(Boolean)) {
        return { workflowId, operations: [] }
      }
      // The last running sibling may be deliberately parked while a new
      // sibling has become ready but has no conversation yet.
      const control = (await readWorkflowControls(input.projectionReader, [workflowId])).get(workflowId)?.control
      if (control?.status === "executing" && admitsAnotherAttempt(control) && readyAttempt(control)) return { workflowId, operations: [] }
    }
  }
  return conversationId !== undefined
    ? { conversationId, operations: [] }
    : undefined
}

/** A graceful cut pauses the run. A crash leaves it created. Neither
 *  activation nor a second exit changes which conversation cut it owes. */
async function waitingChildRun(input: Pick<ContinuationEvidence, "reader" | "projectionReader">, continuation: PlannedSessionContinuation): Promise<ChildSessionRun | undefined> {
  const run = await childRun(input.projectionReader, continuationTargetId(continuation.target), continuation.runId)
  if (run?.status !== "paused" && run?.status !== "created") return undefined
  return run.conversationId !== undefined && await waitsAtAuthorizedBoundary(input.projectionReader, run.conversationId, continuation) ? run : undefined
}

/** The successor's resume of one session while that resume waits in, or
 *  runs in, the session's continuation lane: `pending` until its step
 *  dispatches it, `withdrawn` once a person's interrupt arrived first, so
 *  that it is never dispatched, and `dispatched` once it was. */
interface LaneResume {
  state: "pending" | "withdrawn" | "dispatched"
}

/** One session's continuation lane. */
interface ContinuationLane {
  /** Settles once every step queued in the lane so far has settled. */
  tail: Promise<void>
  /** The steps queued in the lane and not settled; the lane ends at zero. */
  steps: number
  /** The successor's resumes queued in the lane and not settled. */
  readonly resumes: Set<LaneResume>
}

/** The continuation lanes of one executor, one for each session a step is
 *  queued for. The steps that decide a session's planned continuation take
 *  turns in its lane, so none acts on a turn end that another is about to
 *  change: each step of a planned replacement's cut of the session, the
 *  cut's own and the stop's, the successor's resume of it, and the one
 *  Interrupt of it by a person or the parent agent, whether the session is
 *  a chat, a workflow, or a child.
 *  The executor's composition creates the one registry and passes it to
 *  each owner of such a step: the runtime supervisor, the subagents
 *  module's controls, and the successor's continuation. A lane orders work
 *  and holds nothing any surface reads: whether a session is owed its
 *  continuation is read from its row and its conversation, in every
 *  process. */
export interface ContinuationLanes {
  /** Runs `step` in the session's lane, once every earlier step there has
   *  settled. Each step of a planned replacement's cut of the session runs
   *  here, the cut's own and the stop's: its continuation row, the
   *  runtime's interrupt, and the wait until the cut turn has settled and
   *  its turn end is durable. An interrupt that arrives meanwhile waits for
   *  the step, so it never races the cut's own interrupt: it then finds the
   *  turn the cut ended, at rest, and records its own turn end over it. A second step of the cut for the same session waits too,
   *  and then finds that turn ended. */
  run<T>(sessionId: string, step: () => Promise<T>): Promise<T>
  /** Withdraws a pending Resume immediately and orders Close chat after
   *  any cut or Resume that already started. */
  close<T>(sessionId: string, step: () => Promise<T>): Promise<T>
  /** Whether a step runs or waits in the session's lane now. */
  busy(sessionId: string): boolean
  /** Runs `step`, the successor's resume of `sessionId`, in the session's
   *  lane. The step calls `mayDispatch` at once before it dispatches the
   *  resume. It answers false when an interrupt of the session arrived
   *  first: the interrupt wins, the step dispatches nothing, and the
   *  interrupt, next in the lane, records its turn end over the cut and
   *  retires the row. Once it has answered true,
   *  an interrupt waits until the step has ended, and the resume it
   *  dispatched is then a running turn, or one about to open, which the
   *  ordinary interrupt cuts. */
  resume<T>(sessionId: string, step: (mayDispatch: () => boolean) => Promise<T>): Promise<T>
  /** The one Interrupt of one session, by a person or the parent agent
   *  (`interruptInLane`). */
  interrupt(input: SessionInterrupt): Promise<boolean>
}

/** Creates one executor's continuation lanes. An interrupt waits for its
 *  turn in a lane for at most `interruptWaitLimitMs`, the cut limit unless
 *  a caller sets another. */
export function createContinuationLanes(options: { readonly interruptWaitLimitMs?: number } = {}): ContinuationLanes {
  const interruptWaitLimitMs = options.interruptWaitLimitMs ?? PLANNED_CUT_LIMIT_MS
  const lanes = new Map<string, ContinuationLane>()
  const laneOf = (sessionId: string): ContinuationLane => {
    const lane = lanes.get(sessionId) ?? { tail: Promise.resolve(), steps: 0, resumes: new Set() }
    lanes.set(sessionId, lane)
    return lane
  }
  const run = <T,>(sessionId: string, step: () => Promise<T>): Promise<T> => {
    const lane = laneOf(sessionId)
    const before = lane.tail
    const settled = Promise.withResolvers<void>()
    lane.tail = before.then(() => settled.promise)
    lane.steps += 1
    return before.then(step).finally(() => {
      settled.resolve()
      lane.steps -= 1
      if (lane.steps === 0 && lanes.get(sessionId) === lane) lanes.delete(sessionId)
    })
  }
  const resume = <T,>(sessionId: string, step: (mayDispatch: () => boolean) => Promise<T>): Promise<T> => {
    const entry: LaneResume = { state: "pending" }
    const { resumes } = laneOf(sessionId)
    resumes.add(entry)
    return run(sessionId, async () => {
      try {
        return await step(() => {
          if (entry.state === "withdrawn") return false
          entry.state = "dispatched"
          return true
        })
      } finally {
        resumes.delete(entry)
      }
    })
  }
  const interrupt = (input: SessionInterrupt): Promise<boolean> => interruptInLane(input, { lane: lanes.get(input.sessionId), run, waitLimitMs: interruptWaitLimitMs })
  function close<T>(sessionId: string, step: () => Promise<T>): Promise<T> {
    withdrawPending(lanes.get(sessionId))
    return run(sessionId, step)
  }
  return { run, close, busy: (sessionId) => lanes.has(sessionId), resume, interrupt }
}

function withdrawPending(lane: ContinuationLane | undefined): boolean {
  let withdrew = false
  for (const resume of lane?.resumes ?? []) {
    if (resume.state !== "pending") continue
    resume.state = "withdrawn"
    withdrew = true
  }
  return withdrew
}

/** The session's continuation row of a handoff. */
async function handoffContinuation(reader: AsyncEventStateReadSurface, sessionId: string): Promise<PlannedSessionContinuation | undefined> {
  const rows = decodedContinuations(await reader.readInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND), sessionId)
  return rows.find((stored) => stored.continuation.handoffId !== undefined)?.continuation
}

/** The conversation of `sessionId` whose turn a successor will continue,
 *  or nothing when no successor will: the session holds the continuation
 *  row of a handoff, and its work still waits where the runtime interrupted
 *  it (`waitingConversation`). The row stays until the successor's resume
 *  settles, so every process that reads the store answers the same, the
 *  account's history included. */
export async function plannedContinuationWork(input: ContinuationEvidence, sessionId: string): Promise<PlannedContinuationWork | undefined> {
  const continuation = await handoffContinuation(input.projectionReader, sessionId)
  return continuation === undefined ? undefined : await waitingConversation(input, continuation)
}

/** Whether a successor will continue `sessionId`, or is continuing it now,
 *  or its agent waits for model capacity: until that continuation settles
 *  every surface shows the session working and offers its Interrupt, never
 *  its Resume, across an unexpected exit too (PI-REMOTE-012, PI-MODEL-039, PI-MODEL-063). */
export async function awaitsPlannedContinuation(input: ContinuationEvidence, sessionId: string): Promise<boolean> {
  return await plannedContinuationWork(input, sessionId) !== undefined
    || (await capacityContinuations(input.projectionReader, [sessionId])).length > 0
}

/** Module-owned work accepted in a chat but not yet past its deterministic
 * publication-to-dispatch safe point. */
export async function pendingRetainedOperationContinuations(
  input: ContinuationEvidence & { readonly sessionId: string; readonly conversationId: string },
): Promise<readonly RetainedOperationContinuation[]> {
  const operations = await Promise.all(retainedOperationContinuations().map((owner) => owner.pending({
    reader: input.projectionReader,
    manager: input.manager,
    sessionId: input.sessionId,
    conversationId: input.conversationId,
  })))
  return operations.flat()
}

async function withdrawRetainedOperations(input: ContinuationEvidence & { readonly writer: AsyncEventWriter }, operations: readonly RetainedOperationContinuation[]): Promise<void> {
  await Promise.all(operations.map(async (operation) => {
    const owner = retainedOperationContinuations().find((candidate) => candidate.kind === operation.kind)
    await owner?.withdraw({ reader: input.projectionReader, writer: input.writer, manager: input.manager, operation })
  }))
}

/** A live runner that holds a session's conversation. */
interface PlannedCutOwner {
  /** Records the turn end that names `by` over the planned cut through the
   *  runner's own conversation writer and shows it as an ordinary interrupt
   *  by `by` shows, or answers why it did not (`PlannedCutInterrupt`). */
  interruptPlannedCut(by: ControlInterruption, address?: WorkflowDeliveryAddress): Promise<PlannedCutInterrupt>
}

/** What the one Interrupt of one session reads and runs. */
interface SessionInterrupt extends ContinuationEvidence {
  readonly writer: AsyncEventWriter
  readonly sessionId: string
  /** Who interrupts: a person, or the parent agent of a child. Every rule
   *  here decides alike for both. */
  readonly by: ControlInterruption
  /** Resolved workflow coverage. A whole-workflow address has the same
   * successor-withdrawal semantics as an absent address. */
  readonly address?: WorkflowDeliveryAddress
  /** The state Worker's explicit settlement for an Interrupt at rest. */
  readonly settleRecovery?: (sessionIds: readonly string[]) => Promise<void>
  /** Whether a turn of the session runs in this process now. */
  readonly runs: () => boolean
  /** The ordinary interrupt, which cuts what runs of the session. */
  readonly interrupt: () => boolean | Promise<boolean>
  /** The live runner that holds the session's conversation, if one does. */
  readonly owner?: () => PlannedCutOwner | undefined
}

/** Persists a whole-run interrupt through the workflow run's control owner. */
export async function recordWorkflowControlInterrupt(input: {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly workflowId: string
  readonly by: ControlInterruption
}): Promise<void> {
  const { projectionReader, writer, workflowId, by } = input
  const current = await workflowRunReader(projectionReader).readCut(workflowId)
  const next = nextRunCut(current, { by, timestamp: Date.now() })
  if (next === current) return
  await writer.append(workflowRunOwner().cut(workflowId, next))
  log.info("workflow continuation interrupted", { workflowId, by })
}

/** The current member conversations in the interrupt's scope. An attempt
 * may reuse an older member's conversation; its current attempt id is the
 * selector, but the member that owns the conversation records the cut. */
export async function workflowInterruptConversations(
  reader: AsyncEventStateReadSurface,
  workflowId: string,
  reaches: (agent: ReturnType<typeof startedAgents>[number]) => boolean,
  whole: boolean,
): Promise<ReadonlyMap<string, string>> {
  const queue = await loadQueueSnapshotFromReader(reader, workflowId)
  const conversations = queue?.followUpConversationId !== undefined
    ? whole ? [queue.followUpConversationId] : []
    : startedAgents(queue).filter(reaches).map(({ conversationId }) => conversationId)
  if (conversations.length === 0) return new Map()
  const members = new Map((await workflowMembershipReader(reader).list(workflowId)).map(({ conversationId, sessionId }) => [conversationId, sessionId]))
  return new Map(conversations.map((id) => [id, members.get(id) ?? workflowId]))
}

async function settleInterruptRecovery(input: SessionInterrupt): Promise<void> {
  const { projectionReader: reader, address, sessionId, settleRecovery } = input
  if (!settleRecovery) return
  if (address === undefined) return settleRecovery([sessionId])
  const members = await workflowInterruptConversations(reader, sessionId, ({ agent }) => addressReachesAgent(address.addressedTo, agent), !isTargeted(address))
  await settleRecovery([...new Set([sessionId, ...members.values()])])
}

/** The session's lane as an interrupt enters it. */
interface InterruptLane {
  /** The session's lane, when a step runs or waits in it. */
  readonly lane: ContinuationLane | undefined
  readonly run: ContinuationLanes["run"]
  /** How long the interrupt waits for its turn in the lane. */
  readonly waitLimitMs: number
}

/** The one Interrupt of one session, by a person (Escape, or any surface's
 *  control) or by the parent agent of a child (its `process` tool). The
 *  rules below decide alike for both, and the turn end each records names
 *  who interrupted.
 *  A session whose turn runs while its continuation lane holds no step takes
 *  the ordinary interrupt at once. A session that no replacement touches
 *  takes it in its turn in the lane, once the read there finds nothing owed. A
 *  session at rest that a successor owes its continuation has nothing
 *  running to cut: the runtime's planned cut ended its turn, and the
 *  successor would resume it. Its interrupt records the person's turn end
 *  over the cut instead, through the live runner's writer or, with no runner
 *  live or one that has ended, through the conversation's writer, and then
 *  retires the session's row for a whole-session interrupt, so no successor
 *  resumes it, and every surface shows it interrupted by the person, with
 *  its Resume (PI-REMOTE-012, PI-REMOTE-020). While a step of the lane is in flight, the
 *  interrupt takes its turn after it. After a step of the cut, the cut's own
 *  or the stop's, the interrupt finds the cut turn at rest and records the
 *  person's turn end over it: an ordinary interrupt during the cut would
 *  reach a turn that the cut already aborted, which never parks to record
 *  it. A targeted workflow interrupt preserves the successor row and pending
 *  resume, so siblings can continue. A whole interrupt wins over every resume that
 *  the successor has not dispatched yet, and that resume's step then
 *  dispatches nothing. A resume already dispatched is a running turn once it
 *  settles, which the ordinary interrupt cuts. The wait for its turn is
 *  bounded by the cut limit (`interruptPastLane`). Answers whether anything
 *  was interrupted. */
async function interruptInLane(input: SessionInterrupt, { lane, run, waitLimitMs }: InterruptLane): Promise<boolean> {
  const { sessionId } = input
  if (lane === undefined && input.runs()) return await input.interrupt()
  // Decided in the tick the interrupt arrives, before it waits in the lane:
  // a resume's step reads its state at once before it dispatches, so a
  // resume withdrawn here is never dispatched. The interrupt enters the lane
  // in this same tick, so a resume that arrives later queues behind it. Any
  // read here would let such a resume pass it. The interrupt reads the row
  // and the work in its turn (`interruptInTurn`), and takes the ordinary
  // interrupt when nothing is owed.
  const withdrew = !isTargeted(input.address) && withdrawPending(lane)
  if (lane !== undefined) log.info("an interrupt waits for its turn in the session's continuation lane", { sessionId, by: input.by, turnRuns: input.runs(), withdrewResume: withdrew })
  // Which of the two ends the wait, the interrupt's turn or the cut limit,
  // is decided once: a turn that comes after the limit does nothing.
  let turn: "waiting" | "taken" | "passed" = "waiting"
  const limit = Promise.withResolvers<"passed">()
  const timer = setTimeout(() => {
    if (turn !== "waiting") return
    turn = "passed"
    limit.resolve("passed")
  }, waitLimitMs)
  const inTurn = run(sessionId, async () => {
    if (turn === "passed") return true
    turn = "taken"
    return await interruptInTurn(input, withdrew)
  })
  try {
    const outcome = await Promise.race([inTurn, limit.promise])
    if (outcome !== "passed") return outcome
  } finally {
    clearTimeout(timer)
  }
  return await interruptPastLane(input)
}

/** An interrupt in its turn in the session's continuation lane. */
async function interruptInTurn(input: SessionInterrupt, withdrew: boolean): Promise<boolean> {
  const { sessionId } = input
  // A resume this interrupt withdrew leaves its row for the interrupt to
  // retire, whatever the interrupt finds, so the row never outlives the
  // continuation it no longer authorizes.
  if (!input.runs()) await settleInterruptRecovery(input)
  const continuation = input.runs() ? undefined : await handoffContinuation(input.projectionReader, sessionId)
  const interrupted = await interruptContinuation(input, continuation)
  if (withdrew && !interrupted && continuation?.handoffId !== undefined) {
    await retirePlannedSessionContinuation({ reader: input.projectionReader, writer: input.writer, sessionId, handoffId: continuation.handoffId })
  }
  return interrupted
}

/** An interrupt whose turn in the session's continuation lane has
 *  not come within the cut limit, because a step ahead of it still runs: a
 *  cut whose turn never settles, or a resume whose dispatch takes that long.
 *  The person's intent still wins, and the person's turn end is the last
 *  one, recorded by the writer that holds the conversation. A live chat or
 *  workflow runner whose turn the runtime cut records it through its own
 *  writer (`PlannedCutInterrupt`). A turn that runs and that no cut ended,
 *  such as the one a slow resume opened, takes the ordinary interrupt, and
 *  its runner records it when it parks. Only when no runner takes it is it
 *  recorded at the tail of the session's work conversation through the
 *  conversation's writer. A whole interrupt retires the session's row, so no
 *  successor resumes the session, and its turn in the lane, when it comes,
 *  does nothing. A session that holds no row of a handoff owes nothing, so
 *  it takes the ordinary interrupt. */
async function interruptPastLane(input: SessionInterrupt): Promise<boolean> {
  const { sessionId } = input
  if (!input.runs()) await settleInterruptRecovery(input)
  const continuation = await handoffContinuation(input.projectionReader, sessionId)
  log.info("an interrupt passed the cut limit in the session's continuation lane; it acts without its turn", { sessionId, by: input.by, owed: continuation !== undefined })
  return interruptContinuation(input, continuation, true)
}

async function interruptContinuation(input: SessionInterrupt, continuation: PlannedSessionContinuation | undefined, pastLane = false): Promise<boolean> {
  const { sessionId, projectionReader: reader, writer, by, address } = input
  if (continuation === undefined) return input.interrupt()
  const work = await waitingConversation(input, continuation)
  if (work === undefined && !pastLane) return input.interrupt()
  const whole = !isTargeted(address)
  const operations = whole ? work?.operations ?? [] : []
  if (operations.length > 0) await withdrawRetainedOperations(input, operations.map(({ operation }) => operation))
  const workflow = continuation.target.kind === "workflow"
  let interrupted = whole && (operations.length > 0 || (workflow && work !== undefined))
  if (work?.conversationId !== undefined || (pastLane && operations.length === 0)) {
    const answer = await input.owner?.()?.interruptPlannedCut(by, address)
    const runs = answer === "running" || (answer === undefined && input.runs())
    if (answer === "recorded" || (runs && await input.interrupt())) interrupted = true
    else if (runs && !pastLane) return false
    else {
      const conversations = await waitingConversations(input, continuation, address)
      const members = workflow && conversations.length > 0
        ? await workflowInterruptConversations(reader, sessionId, ({ agent }) => addressReachesAgent((address ?? WHOLE_WORKFLOW).addressedTo, agent), whole)
        : undefined
      for (const conversationId of conversations) await recordInterrupt(input, by, members?.get(conversationId) ?? sessionId, conversationId)
      interrupted ||= conversations.length > 0
    }
  }
  if (whole && interrupted) {
    if (workflow) await recordWorkflowControlInterrupt({ projectionReader: reader, writer, workflowId: sessionId, by })
    await retirePlannedSessionContinuation({ reader, writer, sessionId, ...(continuation.handoffId === undefined ? {} : { handoffId: continuation.handoffId }) })
  }
  return interrupted
}

/** Close chat also interrupts subagents, not workflows (PI-INTERACTION-119).
 *  The live host has stopped. Visit only outstanding continuations and
 *  their parent links, not every child the chat has ever launched. */
export async function withdrawClosedChat(input: ContinuationEvidence & {
  readonly writer: AsyncEventWriter
  readonly sessionId: string
  readonly lanes?: ContinuationLanes
}): Promise<boolean> {
  const { sessionId, projectionReader: reader, writer } = input
  const pending = await reader.sessionsWithInFlight(PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND)
  async function close(id: string): Promise<boolean> {
    const row = await readPlannedSessionContinuationAsync(reader, id)
    if (!row || (row.target.kind !== "chat" && row.target.kind !== "subagent")) return false
    const work = row.continuesAt === undefined ? await waitingConversation(input, row) : undefined
    if (work?.operations.length) await withdrawRetainedOperations(input, work.operations.map(({ operation }) => operation))
    const conversationId = row.continuesAt === undefined ? work?.conversationId : (await workConversations(input, row))[0]
    if (conversationId) await recordInterrupt(input, "close", id, conversationId)
    return retirePlannedSessionContinuation({ reader, writer, sessionId: id })
  }
  const results = await Promise.all(pending.map(async (id) => {
    if (id === sessionId) return close(id)
    let current = await input.manager.read(id)
    while (current?.kind === "subagent") {
      const parent = current.launchedFrom.parentSessionId
      if (parent === sessionId) return input.lanes ? input.lanes.close(id, () => close(id)) : close(id)
      current = await input.manager.read(parent)
    }
    return false
  }))
  return results.some(Boolean)
}

/** A person's interrupt of `sessionId` that no executor serves, such as one
 *  the account answers while the successor's executor recovers from an exit
 *  with no restart scheduled, so no lane or runner of the session exists.
 *  Nothing runs to cut. When a successor owes the session its continuation,
 *  the person's turn end is recorded over the planned cut through the
 *  conversation's writer and the session's row is retired, so the next
 *  executor resumes nothing. A session whose agent waits for model capacity
 *  is owed its continuation alike: the person's turn end is recorded at the
 *  tail of the agent's conversation, and the capacity row is retired, so no
 *  wake continues it (PI-MODEL-063). Answers whether it recorded one. */
export async function recordOwedPersonInterrupt(input: ContinuationEvidence & {
  readonly writer: AsyncEventWriter
  readonly sessionId: string
  readonly workflowInterrupt?: WorkflowInterruptSelection
  readonly by?: ControlInterruption
}): Promise<boolean> {
  const { writer, projectionReader: reader, sessionId, workflowInterrupt } = input
  const continuation = await handoffContinuation(reader, sessionId)
  if (workflowInterrupt || continuation?.target.kind === "workflow" || (await input.manager.read(sessionId))?.kind === "workflow") {
    const by = workflowInterrupt?.by ?? "person"
    const attempts = workflowInterrupt?.attemptIds && new Set(workflowInterrupt.attemptIds)
    const members = await workflowInterruptConversations(reader, sessionId, ({ attemptId }) => !attempts || attempts.has(attemptId), !attempts)
    const memberIds = [...new Set(members.values())].filter((id) => id !== sessionId)
    if (memberIds.length > 0) await reader.settleBefore?.(memberIds)
    const wholeWork = !attempts && continuation && await waitingConversation(input, continuation)
    let interrupted = false
    if (continuation) {
      for (const [conversationId, member] of members) {
        if (!await waitsAtAuthorizedBoundary(reader, conversationId, continuation)) continue
        await recordInterrupt(input, by, member, conversationId)
        interrupted = true
      }
    }
    const capacity = await interruptCapacityWaits(input, by, memberIds)
    if (!attempts && (wholeWork || capacity)) {
      await recordWorkflowControlInterrupt({ projectionReader: reader, writer, workflowId: sessionId, by })
      if (continuation?.handoffId !== undefined) await retirePlannedSessionContinuation({ reader, writer, sessionId, handoffId: continuation.handoffId })
      return true
    }
    return interrupted || capacity
  }
  const by = input.by ?? "person"
  if (await interruptContinuation({ ...input, by, runs: () => false, interrupt: () => false }, continuation)) {
    log.info("a person's interrupt of a session no executor holds is recorded over the planned cut", { sessionId })
    return true
  }
  return interruptCapacityWaits(input, by, [sessionId])
}

async function interruptCapacityWaits(input: ContinuationEvidence & { readonly writer: AsyncEventWriter }, by: ControlInterruption, sessionIds: readonly string[]): Promise<boolean> {
  const { projectionReader: reader, writer } = input
  const waits = await capacityContinuations(reader, sessionIds)
  for (const continuation of waits) {
    const sessionId = continuationTargetId(continuation.target)
    for (const id of await workConversations(input, continuation)) await recordInterrupt(input, by, sessionId, id)
    await retirePlannedSessionContinuation({ reader, writer, sessionId, capacity: true })
    log.info("an interrupt of a session no executor holds ends its capacity wait", { sessionId, by })
  }
  return waits.length > 0
}

/** Records the turn end of an interrupt by `by` at the tail of `conversationId` through the
 *  one conversation writer, which decides its text: where no live runner
 *  records it, because none holds the conversation or the one that held it
 *  has ended. The runtime records an ordinary stop this way when the
 *  successor of a planned cut could not attach the session it cut. */
export async function recordInterrupt(input: Pick<SessionInterrupt, "projectionReader" | "writer">, by: PausedBy | "close", sessionId: string, conversationId: string): Promise<void> {
  const tree = await tryOpenConversationTree({ conversationId, sessionId, store: input.projectionReader, writer: input.writer })
  if (tree === null) throw new Error(`Conversation ${conversationId} has no tree to record the interrupt in`)
  try {
    await createConversationTreeWriter({ tree }).commitTurnEnd(by)
  } finally {
    tree.dispose()
  }
}
/** Records that replacement `handoffId` authorizes this session to continue,
 *  replacing any row the session held before. Written before the runtime
 *  interrupts the session, so a crash between the two leaves the session
 *  resumable rather than lost. */
export async function authorizePlannedSessionContinuation(input: {
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight">
  readonly writer: AsyncEventWriter
  readonly continuation: Omit<PlannedSessionContinuation, "version">
}): Promise<void> {
  const { reader, writer, continuation } = input
  const sessionId = continuationTargetId(continuation.target)
  for (const row of await reader.readInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND)) {
    if (row.key !== sessionId) await writer.dropInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, row.key)
  }
  const stored = plannedContinuationWrite({ version: 3, ...continuation })
  await writer.putInFlight(sessionId, stored.kind, stored.key, stored.payload)
}

/** Retires the session's continuation authority, or with `handoffId` only
 *  the row of that handoff, or with `capacity` only a capacity wait's row,
 *  and reports whether this caller retired any. Each retirement is a
 *  compare-and-swap on the row it read, so a row that changed meanwhile,
 *  such as one a later replacement wrote, is left as it is. */
export async function retirePlannedSessionContinuation(input: {
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight">
  readonly writer: AsyncEventWriter
  readonly sessionId: string
  readonly handoffId?: string
  readonly capacity?: true
  readonly expectedRaw?: string
}): Promise<boolean> {
  const { reader, writer, sessionId } = input
  let retired = false
  for (const { row, continuation } of decodedContinuations(await reader.readInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND), sessionId)) {
    if (input.handoffId !== undefined && continuation.handoffId !== input.handoffId) continue
    if (input.capacity && (continuation.handoffId !== undefined || continuation.continuesAt === undefined)) continue
    if (input.expectedRaw !== undefined && row.raw !== input.expectedRaw) continue
    if (await writer.swapInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, row.key, row.raw, null)) retired = true
  }
  if (retired) for (const listener of retirementListeners.get(reader) ?? []) listener(sessionId)
  return retired
}

/** The listeners of each project's retirements, by the reader that the
 *  retirement reads its rows through. */
const retirementListeners = new WeakMap<object, Set<(sessionId: string) => void>>()

/** Calls `listener` with the session each time a continuation row of the
 *  project that `reader` reads retires. A retirement writes no fact: a
 *  refused resume leaves committed control as the cut left it, so a reader
 *  that presents an owed session as running (`awaitsPlannedContinuation`)
 *  reads it again only after this call. */
export function onPlannedContinuationRetired(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, listener: (sessionId: string) => void): () => void {
  const listeners = retirementListeners.get(reader) ?? new Set<(sessionId: string) => void>()
  retirementListeners.set(reader, listeners)
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Prepares activation of the same child run. The batch guards the authority;
 *  a handoff row retires only with the conversation's continuation entry. */
export async function preparePlannedSessionContinuationConsumption(input: {
  readonly reader: AsyncEventStateReadSurface
  readonly sessionId: string
  readonly runId: string
  /** The turn budget that the continued run runs with, which the
   *  consuming fact records (PI-AGENT-139). */
  readonly maxTurns?: TurnBudget
}): Promise<(EventStoreAppend & { readonly inFlight: readonly [ReturnType<typeof plannedContinuationSwap>] }) | null> {
  const stored = decodedContinuations(
    await input.reader.readInFlight(input.sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND),
    input.sessionId,
  )
  if (stored.length > 1) throw new Error(`Session ${input.sessionId} has multiple planned continuation authorizations`)
  const authority = stored[0]
  if (!authority || authority.continuation.target.kind !== "subagent" || authority.continuation.runId !== input.runId) return null
  const history = installedChildSessionHistory()
  const run = await childRun(input.reader, input.sessionId, input.runId)
  // The runtime authorizes a run while it runs and then interrupts it, which
  // saves it as paused; an exit between the two leaves it created.
  if (!run || (run.status !== "created" && run.status !== "paused")) return null
  if (authority.continuation.handoffId && !await waitingChildRun({ reader: input.reader, projectionReader: input.reader }, authority.continuation)) return null
  const boundary = authority.continuation.boundary
  return {
    ...history.prepareResumed(input.sessionId, {
      childRunId: input.runId,
      authorizationId: `planned:${boundary && boundary.kind !== "workflow" ? boundary.entryId : authority.continuation.handoffId ?? authority.row.key}`,
      continuation: (run.continuationCount ?? 0) + 1,
      ...(input.maxTurns === undefined ? {} : { maxTurns: input.maxTurns }),
    }),
    inFlight: [plannedContinuationSwap(authority.row, authority.continuation.handoffId ? authority.continuation : null)],
  }
}

/** A planned replacement's step for one running child: its continuation
 *  row for `handoffId`, then the runtime's interrupt at its save point. The
 *  cut runs it, in the child's continuation lane, for every child it finds
 *  running, and the stop of an executor whose cut has begun runs it for
 *  every running child whose lane holds no step and whose row does not name
 *  the run it runs now. Returns whether it interrupted the run: a run whose
 *  end was already decided completes, and its successor retires the row. */
export async function interruptChildForReplacement(input: {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly control: LiveChildControl
  readonly handoffId: string
}): Promise<boolean> {
  const { control } = input
  await authorizePlannedSessionContinuation({ reader: input.projectionReader, writer: input.writer, continuation: {
    target: { sessionId: control.sessionId, kind: "subagent" },
    handoffId: input.handoffId,
    runId: control.child.runId,
  } })
  return await control.child.interrupt("replacement")
}

/** How long a step re-entered after a planned replacement waits for its
 *  children. The successor resumes them as soon as the step has assembled
 *  the runtime they run under, so the bound only covers a resume the
 *  successor never makes, which leaves the child interrupted for a person. */
const PLANNED_CHILD_RESUME_WAIT_MS = 10_000

/** Waits, before a step's first request, until each child its conversation
 *  dispatched that a successor owes its continuation runs again (ARCH-SESSIONS-039):
 *  the child holds a row of a handoff, and the run the row names waits where
 *  the runtime interrupted it (`waitingChildRun`). The successor resumes
 *  such a child through the step's own module runtimes, so the child cannot
 *  resume before the step re-enters; this wait keeps the step's first
 *  request from running before the child it waits on. The step reads the
 *  parent's children from its session metadata. When the parent aggregate
 *  holds a corrupt row, the recovery fold supplies the children, so the step
 *  waits on the children it can still read and does not fail. A deleted
 *  parent, or a parent whose creation fact is unreadable, has no children to
 *  wait on. A link fact that the fold cannot decode adds no child. */
export async function awaitPlannedChildResumes(input: {
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly parentSessionId: string
  readonly parentConversationId: string
}): Promise<void> {
  const { reader, projectionReader, parentSessionId, parentConversationId } = input
  const parent = await readSessionMetadata(projectionReader, parentSessionId)
  const interrupted: string[] = []
  for (const childSessionId of parent?.childSessionIds ?? []) {
    const continuation = await handoffContinuation(projectionReader, childSessionId)
    if (continuation?.target.kind === "subagent" && (await waitingChildRun(input, continuation))?.parentConversationId === parentConversationId) interrupted.push(childSessionId)
  }
  if (interrupted.length === 0) return
  const waits = interrupted.map((childSessionId) => whenLiveChildRun(reader, childSessionId))
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), PLANNED_CHILD_RESUME_WAIT_MS) })
  try {
    const outcome = await Promise.race([Promise.all(waits.map((wait) => wait.active)), bound])
    if (outcome === "timeout") log.warn("a child the replacement interrupted was not resumed; the step continues without it", { parentSessionId, parentConversationId })
  } finally {
    clearTimeout(timer)
    for (const wait of waits) wait.cancel()
  }
}


