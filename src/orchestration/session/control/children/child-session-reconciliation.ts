import type { AggregateSeqConflict, AsyncEventStateReadSurface, AsyncEventWriter, GuardedEventStoreAppend, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { BackgroundWorkResult } from "../background-work/background-work-types.js"
import { liveWorkflowControl } from "../live-session-control.js"
import { childSessionBackgroundResult, quietChildHandoff, durableSubagentCompletionNotification, hasDurableSubagentNotificationEvidence } from "../background-work/background-work-notifications.js"
import { installedChildSessionHistory } from "../module-session-operations.js"
import type { ChildSessionRun, ModuleChildSessionHistory } from "../../../module-contract/module-seams.js"
import { readPendingTurnEnds } from "../chat-session-run-evidence.js"
import { subagentRunCut } from "../child-continuation.js"
import { extractToolContentFact } from "../../../../infra/substrate/runtime-facts/tool-content-extraction.js"
import { contentEvidence } from "../../../../infra/substrate/runtime-facts/content-evidence.js"
import { createOrderedLane, type OrderedLane } from "../../../../infra/async/ordered-lane.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { containSessionReads } from "../../../../infra/substrate/session-read-containment.js"
import { childSessionResultFact, isCompletionEntry, revisedCompletionEntryId, workflowCompletionEntryId } from "./child-session-completion.js"
import { isNestedToolCall } from "../../../../infra/substrate/runtime-facts/runtime-tool-records.js"
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { workflowCompletionContents } from "../../../../workflows/vm/recovery/workflow-completion.js"
import { readChildCompletionConversation } from "./child-completion-conversation.js"
import { createSessionPlacementProjection, createSingleSessionMetadataProjection, sessionMetadataStateOf } from "../../metadata/session-metadata-projection.js"
import type { Session } from "../../metadata/schemas.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import type { WorkflowRunRecord } from "../../metadata/workflow-run-record.js"
import { prepareSessionFactAppend } from "../../persistence/session-fact-writer.js"
import { buildSessionMetadataAppend } from "../../metadata/catalog/session-metadata-store.js"
import { createToolExecutionProjection } from "../../runtime-facts/tool-execution-projection.js"
import type { ToolExecutionEntry, ToolExecutionState } from "../../runtime-facts/tool-execution-types.js"
import type { EventProjection } from "../../../../infra/substrate/projection/event-projection.js"
import { readChildReconciliationChanges, readParentTools, type ChildReconciliationReadContext } from "./child-reconciliation-index.js"
import { sweepWithFaultNotice } from "./child-reconciliation-fault.js"
import { offerChildCompletion, reofferChildCompletions } from "./child-completion-delivery.js"
import { completionCandidate, settledNoticeKey, type SettledCandidate } from "./child-workflow-candidate.js"
import { createConversationTreeProjection } from "../../conversation/conversation-projection.js"
import {
  QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND,
  type HeldBackgroundNotification,
} from "../../conversation/queued-background-notifications.js"

const MAX_CONFLICT_RETRIES = 3
/** One child's unreadable history, a workflow's or a subagent's, must not
 *  stop its parent from taking a message or its siblings from settling. Such
 *  a child's call stays open, as it would before the child finished. */
const childReads = containSessionReads(Log.create({ service: "child-session-reconciliation" }), "reconcile child session")
const reconciliationLanes = new WeakMap<AsyncEventStateReadSurface, Map<string, OrderedLane>>()

interface ReconcileChildSessionCompletionsInput {
  readonly parentSessionId: string
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly deliverNotification?: (notification: HeldBackgroundNotification) => Promise<boolean>
  /** The parent's tool-execution projection when the caller holds it, such
   *  as an activation that repairs the same calls next: the parent's calls
   *  then fold once for both. */
  readonly parentTools?: EventProjection<ToolExecutionState>
}

/** What a session's caller adds to a sweep of its children. */
export type ChildSessionReconciliationOptions = Pick<ReconcileChildSessionCompletionsInput, "deliverNotification" | "parentTools">

interface ReconciliationContext extends ChildReconciliationReadContext {
  readonly input: ReconcileChildSessionCompletionsInput
  readonly childChanges: ReadonlyMap<string, readonly StoredFact[]>
  /** The runs, by child, that an earlier sweep withheld from the conversation and whose call holds a result now. */
  readonly reconsidered: ReadonlyMap<string, readonly string[]>
}

/** A sweep left the parent's lane, because it reads or writes these sessions and they are not settled yet. */
interface UnsettledSessions {
  readonly unsettled: readonly string[]
}

/** The fields of a child that the workspace placement fold keeps current,
 *  for each kind of session. Its label and lifecycle are not current there. */
type ChildPlacement = Session extends infer Variant ? Variant extends Session ? Pick<Variant, "kind" | "launchedFrom"> : never : never

export interface ChildSessionReconciliation {
  readonly reconciledCount: number
  /** Workflow aggregate reads performed by this reconciliation request. */
  readonly workflowAggregateReads: number
  readonly durableTerminalChildSessionIds?: readonly string[]
  readonly linkedNonterminalWorkflowToolUseIds?: readonly string[]
}

interface SubagentCompletionCandidate {
  readonly childSessionId: string
  readonly run: ChildSessionRun & { readonly isLaunchRun: boolean }
  readonly settlesLifecycle: boolean
  readonly tool: ToolExecutionEntry
  readonly result: BackgroundWorkResult
}

interface ReconciliationMeasurement {
  workflowAggregateReads: number
}

interface ChildReconciliation {
  readonly wrote: boolean
  readonly durable: boolean
  readonly terminalSequence?: number
  readonly linkedNonterminalToolUseId?: string
}

interface SubagentReconciliation {
  readonly reconciledCount: number
  readonly durableTerminalChildSessionIds: readonly string[]
  /** Children whose runs this sweep read in full; later sweeps read only their changes. */
  readonly seeded: readonly string[]
  /** The ended runs that this sweep withheld, by the open call of the script that waits for each. */
  readonly withheld: ReadonlyMap<string, string>
}

/** Reconstructs child completion delivery from terminal child facts, the durable
 * parent binding, and the bound parent tool. Result settlement and notification
 * admission share one writer-lane transaction. */
export async function reconcileChildSessionCompletions(
  input: ReconcileChildSessionCompletionsInput,
): Promise<ChildSessionReconciliation> {
  const reader = input.projectionReader
  /** Settles, through the reader, the parent and each subagent child that
   *  changed: the sessions that the sweep writes or reads a guard sequence of.
   *  The state Worker's reader recovers such a session first if it owes
   *  recovery. That recovery sweeps the same parent, so it must finish outside
   *  this sweep's turn in the parent's lane: started inside it, the recovery
   *  would wait behind the sweep forever. Only the lane's turn reads which
   *  children changed, so a turn that finds one not settled ends before it
   *  handles a change, and the sweep takes another. Other readers settle
   *  nothing. */
  const sweep = async (): Promise<ChildSessionReconciliation> => {
    const settled = new Set<string>()
    let unsettled: readonly string[] = [input.parentSessionId]
    for (;;) {
      await reader.settleBefore?.(unsettled)
      for (const id of unsettled) settled.add(id)
      const swept = await parentLane(input.reader, input.parentSessionId).run(async () => {
        const held = await reader.readInFlight(input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
        const pass = await reconcileChildSessionCompletionsNow(input, reader.settleBefore ? settled : undefined)
        if ("unsettled" in pass) return pass
        return pass.completeDelivery(await reofferChildCompletions(input, held, pass.wrote, sweepAfterCommit(input)))
      })
      if (!("unsettled" in swept)) return swept
      unsettled = swept.unsettled
    }
  }
  return sweepWithFaultNotice(input.reader, input.parentSessionId, sweep)
}

/** The ordered lane of one parent's sweeps. It is taken after each settle
 *  step, because a lane that went idle while the step waited is gone, and a
 *  second sweep would then run in a new lane beside it. */
function parentLane(reader: AsyncEventStateReadSurface, parentSessionId: string): OrderedLane {
  const lanes = reconciliationLanes.get(reader) ?? new Map<string, OrderedLane>()
  reconciliationLanes.set(reader, lanes)
  let lane = lanes.get(parentSessionId)
  if (!lane) {
    lane = createOrderedLane(() => { lanes.delete(parentSessionId) })
    lanes.set(parentSessionId, lane)
  }
  return lane
}

/** Runs the child and workflow passes of one sweep, or names the changed
 *  children that `settled` lacks and handles no change. `wrote` is true when a
 *  pass wrote a result or offered a held notification; every such pass also
 *  counts in `reconciledCount`, and the re-offer step reads the held
 *  notifications again only then. */
async function reconcileChildSessionCompletionsNow(
  input: ReconcileChildSessionCompletionsInput,
  settled: ReadonlySet<string> | undefined,
): Promise<UnsettledSessions | { wrote: boolean; completeDelivery: (heldKeys: ReadonlySet<string>) => Promise<ChildSessionReconciliation> }> {
  const reader = input.projectionReader
  const { index, batches, childChanges, reconsidered, first, changedChildren, changedWorkflows } = await readChildReconciliationChanges(reader, input.parentSessionId)
  // Nothing that a pass reads changed, and no delivered workflow completion
  // waits for its commit, so the passes would read and write nothing. Only
  // the re-offer of held notifications runs.
  if (!first && changedChildren.size === 0 && changedWorkflows.size === 0 && index.pendingWorkflows.size === 0) {
    index.consume(batches)
    return { wrote: false, completeDelivery: completeWorkflowDelivery({ input, index }, 0, 0) }
  }
  const context: ReconciliationContext = { input, index, childChanges, reconsidered, parentTools: input.parentTools ?? createToolExecutionProjection(reader, input.parentSessionId) }
  const measurement: ReconciliationMeasurement = { workflowAggregateReads: 0 }
  const parent = await readSession(context, input.parentSessionId)
  if (!parent) return { wrote: false, completeDelivery: async () => ({ reconciledCount: 0, workflowAggregateReads: 0, durableTerminalChildSessionIds: [], linkedNonterminalWorkflowToolUseIds: [] }) }

  if (first) for (const id of parent.childSessionIds ?? []) changedChildren.add(id)
  const unsettled = settled === undefined ? [] : [...changedChildren].filter((id) => !settled.has(id))
  if (unsettled.length > 0) return { unsettled }
  let reconciledCount = 0
  if (first) {
    for (const { workflowId, run } of await workflowRunReader(reader).listForParent(input.parentSessionId)) {
      index.workflows.add(workflowId)
      index.toolChildren.set(run.launchedFrom.toolUseId, workflowId)
      changedWorkflows.add(workflowId)
    }
    if (changedChildren.size > 0 || index.workflows.size > 0) {
      await context.parentTools.replay()
      if (parent.kind === "chat") await createConversationTreeProjection(reader, parent.conversationId).replay()
    }
  }
  // One replay of the workspace placement fold places every changed child.
  const placements = changedChildren.size === 0 ? undefined : await createSessionPlacementProjection(reader).replay()
  const children = [...changedChildren].map((id) => {
    const state = placements && sessionMetadataStateOf(placements, id)
    const session: ChildPlacement | null = !state || state.deleted[id] || state.errors[id] ? null : state.sessions[id] ?? null
    if (session?.kind === "subagent" && session.launchedFrom.parentSessionId === input.parentSessionId) {
      index.children.add(id)
      index.toolChildren.set(session.launchedFrom.toolUseId, id)
    }
    return { id, session }
  })
  const runs = (await Promise.all([...changedWorkflows].map(async (workflowId) => {
    const run = await childReads.read(workflowId, () => workflowRunReader(reader).read(workflowId), null)
    // A member that another parent adopted, or that was deleted, leaves.
    if (!run || run.launchedFrom.parentSessionId !== input.parentSessionId) {
      index.workflows.delete(workflowId)
      index.durable.delete(workflowId)
      index.nonterminal.delete(workflowId)
      return null
    }
    index.workflows.add(workflowId)
    index.toolChildren.set(run.launchedFrom.toolUseId, workflowId)
    return { workflowId, run }
  }))).filter((run) => run !== null)
  const workflowToolUseIds = runs.map(({ run }) => run.launchedFrom.toolUseId)
  const parentToolSequence = runs.length === 0 ? -1 : await reader.aggregateSeq(`session:${input.parentSessionId}`)
  const workflowTools = await readParentTools(context, workflowToolUseIds)
  const workflows = await Promise.all(runs.map(async ({ workflowId: id, run: child }) => {
    const candidate = await childReads.read(id, () => completionCandidate(context, parent, id, child, measurement, workflowTools.get(child.launchedFrom?.toolUseId ?? "")), null)
    return { id, child, candidate }
  }))
  for (const workflow of workflows) {
    if (!workflow) continue
    const childSessionId = workflow.id
    const reconciliation = await reconcileChild(context, parent, childSessionId, workflow.child, measurement, workflow.candidate, parentToolSequence)
    if (reconciliation.wrote) reconciledCount += 1
    if (reconciliation.durable) {
      index.durable.add(childSessionId)
      index.pendingWorkflows.delete(childSessionId)
    } else {
      index.durable.delete(childSessionId)
    }
    if (reconciliation.durable && reconciliation.terminalSequence !== undefined) liveWorkflowControl(input.reader, childSessionId)?.acknowledgeCompletion?.(reconciliation.terminalSequence)
    if (reconciliation.linkedNonterminalToolUseId) index.nonterminal.set(childSessionId, reconciliation.linkedNonterminalToolUseId)
    else index.nonterminal.delete(childSessionId)
  }
  const subagents = await reconcileSubagentCompletions(context, children)
  reconciledCount += subagents.reconciledCount
  for (const id of subagents.durableTerminalChildSessionIds) index.durable.add(id)
  index.consume(batches, subagents)
  return { wrote: reconciledCount > 0, completeDelivery: completeWorkflowDelivery(context, reconciledCount, measurement.workflowAggregateReads) }
}

/** Marks durable each workflow completion that the parent's conversation now
 *  holds and that no notification holds back, acknowledges it to the
 *  workflow's runner, and states the sweep's result. */
function completeWorkflowDelivery(
  context: Pick<ReconciliationContext, "input" | "index">,
  reconciledCount: number,
  workflowAggregateReads: number,
): (heldKeys: ReadonlySet<string>) => Promise<ChildSessionReconciliation> {
  const { input, index } = context
  return async (heldKeys) => {
    const conversations = new Map<string, Awaited<ReturnType<typeof readChildCompletionConversation>>>()
    try {
      for (const [id, notification] of index.pendingWorkflows) {
        if (heldKeys.has(notification.key)) continue
        let tree = conversations.get(notification.conversationId)
        if (!conversations.has(notification.conversationId)) {
          tree = await readChildCompletionConversation(context, input.parentSessionId, notification.conversationId)
          conversations.set(notification.conversationId, tree)
        }
        if (!tree || !await tree.getEntry(notification.key)) continue
        index.pendingWorkflows.delete(id)
        index.durable.add(id)
        if (notification.sequence !== undefined) liveWorkflowControl(input.reader, id)?.acknowledgeCompletion?.(notification.sequence)
      }
    } finally { for (const tree of conversations.values()) tree?.dispose() }
    const linkedNonterminalWorkflowToolUseIds = [...index.nonterminal.values()]
    return {
      reconciledCount,
      workflowAggregateReads,
      durableTerminalChildSessionIds: [...index.durable],
      ...(linkedNonterminalWorkflowToolUseIds.length > 0 ? { linkedNonterminalWorkflowToolUseIds } : {}),
    }
  }
}

async function reconcileSubagentCompletions(
  context: ReconciliationContext,
  children: readonly { readonly id: string; readonly session: ChildPlacement | null }[],
): Promise<SubagentReconciliation> {
  const { input } = context
  const reader = input.projectionReader
  const pending: Array<Omit<SubagentCompletionCandidate, "tool"> & { readonly toolUseId: string }> = []
  const durableTerminalChildSessionIds = new Set<string>()
  const subagents = children.flatMap(({ id, session }) => session?.kind === "subagent" && session.launchedFrom.parentSessionId === input.parentSessionId ? [id] : [])
  // One fold of the parent's children serves all of them: a child seen in a
  // finished sweep reads only the runs that its new facts name, and the
  // withheld run of a call that got its result. The fold keeps a child's
  // unreadable history inside that child, which then has no runs, so its
  // siblings still settle. A read that throws is the parent's shared read, so
  // it holds back every subagent child and none of the parent's workflows.
  const none: Awaited<ReturnType<ModuleChildSessionHistory["readParentReconciliationRuns"]>> = new Map()
  const histories = subagents.length === 0 ? none : await childReads.read(input.parentSessionId,
    () => installedChildSessionHistory().readParentReconciliationRuns(reader, input.parentSessionId,
      new Map(subagents.map((id) => [id, context.index.seenChildren.has(id) ? { facts: context.childChanges.get(id) ?? [], runIds: context.reconsidered.get(id) ?? [] } : undefined]))),
    none)
  const cuts = await readPendingTurnEnds(reader, [...histories.values()].flatMap(({ runs }) =>
    runs.flatMap((run) => run.status === "paused" ? [run.conversationId] : [])))
  for (const [childSessionId, { runs, latestRunId }] of histories) {
    let active = context.index.activeByChild.get(childSessionId) ?? 0
    const activeRuns = context.index.activeByRun.get(childSessionId) ?? new Map<string, boolean>()
    for (const run of runs) {
      if (run.childSessionId !== childSessionId || run.parentSessionId !== input.parentSessionId) continue
      const wasActive = activeRuns.get(run.childRunId) ?? false
      const cut = run.status === "paused" ? subagentRunCut(run, cuts.get(run.conversationId)) : undefined
      const isActive = run.status === "created" || (cut?.kind === "interrupt" && cut.by === "person")
      active += Number(isActive) - Number(wasActive)
      activeRuns.set(run.childRunId, isActive)
      if (run.status === "created") {
        continue
      }
      if (run.status === "paused") {
        continue
      }
      if (run.status === "interrupted" && run.interruptionReason === "runtime_restarted") continue
      pending.push({
        childSessionId,
        run,
        settlesLifecycle: run.childRunId === latestRunId,
        toolUseId: run.parentToolUseId,
        result: childSessionBackgroundResult(settledAttempt(run)),
      })
    }
    context.index.active += active - (context.index.activeByChild.get(childSessionId) ?? 0)
    context.index.activeByChild.set(childSessionId, active)
    context.index.activeByRun.set(childSessionId, activeRuns)
  }
  const toolsById = await readParentTools(context, pending.map(({ toolUseId }) => toolUseId))
  const candidates = pending.flatMap(({ toolUseId, ...candidate }) => {
    const tool = toolsById.get(toolUseId)
    if (!tool || tool.toolName !== "subagent" || tool.traceKind !== "subagent" || !tool.childHasOwnViewport) return []
    durableTerminalChildSessionIds.add(candidate.childSessionId)
    return [{ ...candidate, tool }]
  })

  let reconciledCount = 0
  const byConversation = new Map<string, SubagentCompletionCandidate[]>()
  for (const candidate of candidates) {
    const conversationId = candidate.run.parentConversationId
    const group = byConversation.get(conversationId) ?? []
    group.push(candidate)
    byConversation.set(conversationId, group)
  }
  for (const [conversationId, group] of byConversation) {
    reconciledCount += await publishSubagentCompletions(context, conversationId, group, context.index.active)
  }
  return {
    reconciledCount,
    durableTerminalChildSessionIds: [...durableTerminalChildSessionIds],
    seeded: [...histories.keys()].filter((id) => !context.index.seenChildren.has(id)),
    withheld: new Map(candidates.flatMap(({ run, tool }) => run.isScriptResult && awaitedByScript(tool) ? [[tool.toolUseId, run.childRunId]] : [])),
  }
}

async function publishSubagentCompletions(
  context: ReconciliationContext,
  conversationId: string,
  candidates: readonly SubagentCompletionCandidate[],
  remainingActive: number,
): Promise<number> {
  const { input } = context
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    const reader = input.projectionReader
    // Bind publication to a sequence read before the evidence. A Stop can
    // settle a parent call outside this reconciliation's ordered lane.
    const parentExpectedSeq = await reader.aggregateSeq(`session:${input.parentSessionId}`) + 1
    const tree = await readChildCompletionConversation(context, input.parentSessionId, conversationId)
    if (!tree) return 0
    const state = await tree.getState()
    const currentTools = await readParentTools(context, candidates.map(({ tool }) => tool.toolUseId))
    const currentCandidates = candidates.flatMap((candidate) => {
      const tool = currentTools.get(candidate.tool.toolUseId)
      return tool ? [{ ...candidate, tool }] : []
    })
    const held = await reader.readInFlight(input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    const published = currentCandidates.filter(({ run, tool, result }) =>
      !(run.quietSuccess && quietChildHandoff(result)) && (!run.isScriptResult || (!awaitedByScript(tool) && !takenByScript(tool))))
    const notices = published.flatMap((candidate) => subagentNotices(candidate)
      .filter(({ notice }) => !hasDurableSubagentNotificationEvidence(state.completedNotificationRunIds, held, notice.childRunId)))
    const missingResults = published.filter(({ run, tool }) =>
      (isNestedToolCall(tool) ? run.isScriptResult : run.isLaunchRun) && (tool.status === "called" || tool.status === "interrupted"))
    // A child whose result a script reads settles here all the same.
    const settling = notices.length > 0 || missingResults.length > 0 ? candidates : currentCandidates.filter((candidate) => !published.includes(candidate))
    if (settling.length === 0) {
      tree.dispose()
      return 0
    }

    const notification = notices.length > 0
      ? durableSubagentCompletionNotification(notices.map(({ notice }) => notice), remainingActive)
      : null
    const resultAppends: GuardedEventStoreAppend[] = missingResults.map((candidate, index) => ({
      ...prepareSessionFactAppend(
        input.parentSessionId,
        childSessionResultFact(candidate.tool, candidate.result.content, isNestedToolCall(candidate.tool) ? scriptCallOutcome(settledAttempt(candidate.run)) : subagentToolOutcome(settledAttempt(candidate.run))),
      ),
      expectedSeq: parentExpectedSeq + index,
    }))
    if (notification && resultAppends.length > 0) {
      const last = resultAppends.at(-1)
      if (!last) throw new Error("Subagent completion batch has no terminal append")
      resultAppends[resultAppends.length - 1] = {
        ...last,
        inFlight: [{
          op: "put",
          kind: QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND,
          key: notification.key,
          payload: { conversationId, text: notification.text },
        }],
      }
    }
    const now = new Date().toISOString()
    const latestCandidateByChild = new Map<string, SubagentCompletionCandidate>()
    for (const candidate of settling) {
      if (candidate.settlesLifecycle) latestCandidateByChild.set(candidate.childSessionId, candidate)
    }
    const lifecycleAppends = await prepareLifecycleAppends(context, [...latestCandidateByChild.values()], now)
    const appends: GuardedEventStoreAppend[] = [...resultAppends, ...lifecycleAppends]
    tree.dispose()
    if (appends.length > 0) {
      const result = await input.writer.appendBatchGuarded(appends)
      if (result.kind === "conflict") {
        const child = [...latestCandidateByChild.keys()].some((id) => result.conflict.aggregateId === `session:${id}`)
        if ((!child && !isRetryableConflict(result.conflict, input.parentSessionId, conversationId)) || attempt === MAX_CONFLICT_RETRIES) {
          throw new Error("Subagent completion reconciliation stayed contended", { cause: result.conflict })
        }
        continue
      }
    }
    if (notification && resultAppends.length === 0) {
      await input.writer.putInFlight(
        input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, notification.key,
        { conversationId, text: notification.text },
      )
    }
    if (notification) await offerChildCompletion(input, notification)
    return new Set([...missingResults, ...notices.map(({ candidate }) => candidate)].map((candidate) => candidate.run.childRunId)).size
  }
  return 0
}

/** The attempt that the parent's call holds. A Cancel after a failed or
 *  partial attempt makes the run final and leaves that attempt's result. */
function settledAttempt(run: ChildSessionRun): ChildSessionRun {
  return run.canceledAfter ? { ...run, status: run.canceledAfter } : run
}

/** What the parent reads about one settled run: its result, and a Cancel
 *  recorded after that result. Each notice has its own delivery identity,
 *  so each reaches the parent once, also when the result reached it before
 *  the Cancel. */
function subagentNotices(candidate: SubagentCompletionCandidate) {
  const { run } = candidate
  const notice = { type: "subagent" as const, description: run.description, toolUseId: run.parentToolUseId, sessionId: candidate.childSessionId }
  const canceled = run.cancellationNotice === undefined ? [] : [{ candidate, notice: {
    ...notice,
    childRunId: `${run.childRunId}:canceled`,
    result: { status: run.status === "stopped" ? "stopped" as const : "cancelled" as const, content: run.cancellationNotice },
  } }]
  return [{ candidate, notice: { ...notice, childRunId: run.childRunId, result: candidate.result } }, ...canceled]
}

/** The appends that mark each child inactive whose newest run `candidates`
 *  settles. Each guard sequence is read before the evidence, so an append
 *  conflicts with any child fact that the evidence did not see, such as a
 *  run that started since the candidates were read. */
async function prepareLifecycleAppends(context: ReconciliationContext, candidates: readonly SubagentCompletionCandidate[], now: string): Promise<GuardedEventStoreAppend[]> {
  if (candidates.length === 0) return []
  const reader = context.input.projectionReader
  const sequences = await Promise.all(candidates.map((candidate) => reader.aggregateSeq(`session:${candidate.childSessionId}`)))
  const current = await installedChildSessionHistory().readParentReconciliationRuns(reader, context.input.parentSessionId,
    new Map(candidates.map(({ childSessionId, run }) => [childSessionId, { facts: [], runIds: [run.childRunId] }])))
  const appends = await Promise.all(candidates.map(async (candidate, index) => {
    const runs = current.get(candidate.childSessionId)
    const latest = runs?.runs.find((run) => run.childRunId === runs.latestRunId)
    if (latest?.childRunId !== candidate.run.childRunId || latest.status !== candidate.run.status) return null
    const session = await readSession(context, candidate.childSessionId)
    if (session?.lifecycleState !== "active") return null
    return {
      ...buildSessionMetadataAppend(candidate.childSessionId, {
        type: "session.lifecycle.changed",
        version: 1,
        actor: "flywheel",
        payload: { lifecycleState: "inactive", lastUpdated: now },
      }),
      expectedSeq: (sequences[index] ?? 0) + 1,
    }
  }))
  return appends.filter((append) => append !== null)
}

/** Whether a script waits for this call. The script's nested batch records an end for each of its calls, also when the
 *  script is cut, and the recovery of a session whose process died records each call that it left open as interrupted.
 *  So a nested call without a result has a live script, or a recovery that sweeps after it repairs the call
 *  (ARCH-SESSIONS-056). */
function awaitedByScript(tool: ToolExecutionEntry): boolean {
  return isNestedToolCall(tool) && tool.status === "called"
}

/** Whether a script took the child's result, so that only what the script returns enters the conversation. */
function takenByScript(tool: ToolExecutionEntry): boolean {
  return isNestedToolCall(tool) && tool.resultOutcome === "ok"
}

/** A script never reads unfinished work as done, so its call of a run that stopped at its budget failed
 *  (PI-AGENT-019). */
function scriptCallOutcome(run: ChildSessionRun): ToolOutcome {
  return run.status === "partial" ? "error" : subagentToolOutcome(run)
}

function subagentToolOutcome(run: ChildSessionRun): ToolOutcome {
  if (run.status === "completed" || run.status === "partial") return "ok"
  if (run.status === "cancelled" || run.status === "stopped") return run.status
  if (run.status === "interrupted") return "interrupted"
  return "error"
}

async function reconcileChild(
  context: ReconciliationContext,
  parent: Session,
  childSessionId: string,
  child: WorkflowRunRecord,
  measurement: ReconciliationMeasurement,
  initialCandidate: Awaited<ReturnType<typeof completionCandidate>>,
  parentToolSequence: number,
): Promise<ChildReconciliation> {
  const { input } = context
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    let candidate = attempt === 0 ? initialCandidate
      : await childReads.read(childSessionId, () => completionCandidate(context, parent, childSessionId, child, measurement), null)
    if (!candidate) return { wrote: false, durable: false }
    if (candidate.kind === "nonterminal") return { wrote: false, durable: false, linkedNonterminalToolUseId: candidate.toolUseId }
    if (candidate.kind === "delivered") return { wrote: false, durable: true }
    const reader = input.projectionReader
    const parentExpectedSeq = await reader.aggregateSeq(`session:${input.parentSessionId}`) + 1
    // An unmoved aggregate proves the batched evidence is still current.
    // Any writer, including our preceding child, invalidates that evidence.
    const tool = attempt === 0 && parentExpectedSeq === parentToolSequence + 1 && candidate.kind === "terminal"
      ? candidate.tool
      : (await readParentTools(context, [child.launchedFrom?.toolUseId ?? ""])).get(child.launchedFrom?.toolUseId ?? "")
    if (!tool) return { wrote: false, durable: false }
    if (candidate.kind === "settled" || tool.resultEventId !== candidate.tool.resultEventId) {
      candidate = await childReads.read(childSessionId, () => completionCandidate(context, parent, childSessionId, child, measurement, tool), null)
      if (!candidate) return { wrote: false, durable: false }
      if (candidate.kind === "nonterminal") return { wrote: false, durable: false, linkedNonterminalToolUseId: candidate.toolUseId }
      if (candidate.kind === "delivered") return { wrote: false, durable: true }
    }
    if (candidate.kind === "settled") return await deliverSettledNotification(context, candidate)

    const tree = await readChildCompletionConversation(context, input.parentSessionId, candidate.conversationId)
    if (!tree) return { wrote: false, durable: false }
    const state = await tree.getState()
    const notificationId = `workflow-completion:${childSessionId}`
    const existingBaseEntry = state.entriesById[notificationId]
    if (candidate.unchangedSinceResult && existingBaseEntry) {
      tree.dispose()
      return { wrote: false, durable: true, terminalSequence: candidate.terminal.aggregateSeq }
    }
    const held = await reader.readInFlight(input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    const heldBase = held.find((row) => row.key === notificationId)
    const completion = { ...candidate, ...candidate.terminal, label: candidate.notificationLabel, sessionId: childSessionId }
    const words = workflowCompletionContents(completion)
    const resultMissing = candidate.tool.status === "called" || candidate.tool.status === "interrupted"
    const priorResultEventId = candidate.tool.resultEventId
    const expectedOutcome = "ok"
    // Restore a missing half in the exact words of the other. A later run
    // cannot inherit an earlier result merely because the old renderer hid
    // its changed join. Its revision also separates two outstanding holds.
    const recorded = candidate.unchangedSinceResult || (resultMissing && (existingBaseEntry || heldBase))
      ? [words.current, words.previous]
      : []
    if (typeof heldBase?.payload.text === "string" && candidate.unchangedSinceResult) recorded.push(heldBase.payload.text)
    const message = recorded.find((text) => {
      if (candidate.unchangedSinceResult) return candidate.tool.contentSha256 === contentEvidence(text).sha256
      const revision = revisedCompletionEntryId(childSessionId, candidate.terminal.aggregateSeq, contentEvidence(text).sha256)
      return isCompletionEntry(existingBaseEntry, text) || isCompletionEntry(state.entriesById[revision], text)
        || held.some((row) => (row.key === notificationId || row.key === revision) && row.payload.text === text)
    }) ?? words.current
    const expectedContent = contentEvidence(message)
    const resultCorrection = !resultMissing && !candidate.unchangedSinceResult && priorResultEventId !== undefined
      && (candidate.tool.resultOutcome !== expectedOutcome || candidate.tool.contentSha256 !== expectedContent.sha256)
    const entryId = !existingBaseEntry && heldBase && heldBase.payload.text !== message
      ? revisedCompletionEntryId(childSessionId, candidate.terminal.aggregateSeq, expectedContent.sha256)
      : workflowCompletionEntryId(childSessionId, candidate.terminal.aggregateSeq, message, existingBaseEntry)
    const existingEntry = state.entriesById[entryId]
    if (existingEntry && !isCompletionEntry(existingEntry, message)) {
      tree.dispose()
      return { wrote: false, durable: false }
    }
    const notificationHeld = held.some((row) => row.key === entryId)
    const durable = existingEntry !== undefined
    if (!durable) context.index.pendingWorkflows.set(childSessionId, { conversationId: candidate.conversationId, key: entryId, sequence: candidate.terminal.aggregateSeq })
    const delivery = !durable && !notificationHeld ? { key: entryId, text: message } : null
    tree.dispose()
    if (!resultMissing && !resultCorrection && !delivery) return {
      wrote: false, durable, terminalSequence: candidate.terminal.aggregateSeq,
    }
    const appends: GuardedEventStoreAppend[] = []
    if (resultMissing) {
      const fact = childSessionResultFact(candidate.tool, message, expectedOutcome)
      const extracted = extractToolContentFact(fact)
      appends.push({
        ...prepareSessionFactAppend(input.parentSessionId, extracted.fact, extracted.contentRows),
        expectedSeq: parentExpectedSeq,
      })
    }
    if (resultCorrection) {
      appends.push({
        ...prepareSessionFactAppend(input.parentSessionId, {
          type: "workflow.tool_result.corrected",
          version: 1,
          actor: "flywheel",
          payload: {
            toolUseId: candidate.tool.toolUseId,
            childSessionId,
            workflowDefinitionId: candidate.workflowDefinitionId,
            description: candidate.description,
            priorResultEventId,
            outcome: expectedOutcome,
            ...expectedContent,
          },
        }),
        expectedSeq: parentExpectedSeq,
      })
    }
    if (delivery && appends.length > 0) {
      const last = appends.at(-1)
      if (!last) throw new Error("Workflow completion batch has no terminal append")
      appends[appends.length - 1] = {
        ...last,
        inFlight: [{
          op: "put",
          kind: QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND,
          key: delivery.key,
          payload: { conversationId: candidate.conversationId, text: delivery.text },
        }],
      }
    }

    if (appends.length > 0) {
      const result = await input.writer.appendBatchGuarded(appends)
      if (result.kind === "conflict") {
        if (!isRetryableConflict(result.conflict, input.parentSessionId, candidate.conversationId) || attempt === MAX_CONFLICT_RETRIES) {
          throw new Error("Child workflow reconciliation stayed contended", { cause: result.conflict })
        }
        continue
      }
    }
    if (delivery && appends.length === 0) {
      await input.writer.putInFlight(
        input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, delivery.key,
        { conversationId: candidate.conversationId, text: delivery.text },
      )
    }
    if (delivery) await offerChildCompletion(input, delivery, sweepAfterCommit(input))
    return {
      wrote: true, durable, terminalSequence: candidate.terminal.aggregateSeq,
    }
  }
  return { wrote: false, durable: false }
}

/** Holds and delivers the notification a settled child owes its parent,
 *  once. The Stop or the start failure itself committed the tool result;
 *  this is the part a restart between the two may have left undone. */
async function deliverSettledNotification(context: ReconciliationContext, candidate: SettledCandidate): Promise<ChildReconciliation> {
  const { input } = context
  const tree = await readChildCompletionConversation(context, input.parentSessionId, candidate.conversationId)
  if (!tree) return { wrote: false, durable: false }
  const state = await tree.getState()
  const heldRows = await input.projectionReader.readInFlight(input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
  const entryId = settledNoticeKey(input.projectionReader, candidate, state, heldRows)
  const existing = state.entriesById[entryId]
  if (!existing) context.index.pendingWorkflows.set(candidate.childSessionId, { conversationId: candidate.conversationId, key: entryId })
  tree.dispose()
  const held = heldRows.some((row) => row.key === entryId)
  if (existing || held) return { wrote: false, durable: existing !== undefined }
  const payload = { conversationId: candidate.conversationId, text: candidate.content }
  await input.writer.putInFlight(input.parentSessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, entryId, payload)
  const notification = { key: entryId, text: candidate.content }
  await offerChildCompletion(input, notification, sweepAfterCommit(input))
  return { wrote: true, durable: false }
}

/** The parent's next sweep, which finds a delivered workflow completion
 *  committed and acknowledges it to the workflow's runner. */
function sweepAfterCommit(input: ReconcileChildSessionCompletionsInput): () => Promise<void> {
  return async () => { await reconcileChildSessionCompletions(input) }
}

// The metadata projection is the one reader of session rows (ARCH-SUBSTRATE-012):
// it errors the session when an identity row is unreadable.
async function readSession(context: Pick<ReconciliationContext, "input">, sessionId: string): Promise<Session | null> {
  const state = await createSingleSessionMetadataProjection(context.input.projectionReader, sessionId).replay()
  if (state.deleted[sessionId] || state.errors[sessionId]) return null
  return state.sessions[sessionId] ?? null
}

function isRetryableConflict(conflict: AggregateSeqConflict, parentSessionId: string, conversationId: string): boolean {
  return conflict.aggregateId === `session:${parentSessionId}` || conflict.aggregateId === `conversation:${conversationId}`
}

