import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../../infra/substrate/store/event-store-types.js"
import { liveChildRun, whenLiveChildRun, type LiveChildControl } from "../../../../session/control/live-session-control.js"
import { readUnreadMessages, type QueuedUserInputCell } from "../../../../session/conversation/queued-user-inputs.js"
import { readConversationBackgroundNotifications } from "../../../../session/conversation/queued-background-notifications.js"
import { tryOpenConversationTree } from "../../../../session/conversation/tree/conversation-tree-handle.js"
import { awaitsContinuation } from "../../../../session/control/owed-work.js"
import { dropCapacityWait } from "../../../../session/control/capacity-wait-cell.js"
import { isFinalSubagentRun } from "../../../../session/control/child-continuation.js"
import { settleUnreadMessages, wakeAfterSettlement } from "../../../../session/control/messaging/session-input-delivery.js"
import { readSubagentRuns, SUBAGENT_RUN_FACT_TYPES } from "../../history/subagent-run-projection.js"
import { buildSubagentCanceled, buildSubagentCompleted } from "../../history/subagent-run-fact-writers.js"
import { cancelledSubagentContent, stoppedSubagentContent } from "../result/result-resolver.js"
import { prepareSessionFactAppend } from "../../../../session/persistence/session-fact-writer.js"
import { reconcileChildSessionCompletions } from "../../../../session/control/children/child-session-reconciliation.js"
import { landKeptWork } from "../../../../agent-runtime/runner/agent-environment.js"
import { unlandedText } from "../../../../../infra/substrate/file-mutations/unlanded-work.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import type { ChildStopAnswer, ParentNotificationDelivery } from "../../../../module-contract/module-seams.js"

const log = Log.create({ service: "subagent-control" })

interface SubagentEndInput {
  readonly eventStore: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly projectRoot: string
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly deliverNotification?: ParentNotificationDelivery
}

/** How long a Stop waits for a run that is starting in this process to
 *  register its control. A dispatch or a Resume records the run as created a
 *  few store round trips before its control exists. A run that another
 *  process starts, such as a headless run's, never registers here. */
const STARTING_RUN_WAIT_MS = 5_000

const CONTENDED_CANCEL = "This child's run changed during Stop. Cancellation was not confirmed. Inspect its status before acting again."

/** The Cancel of one subagent by a person or by its parent agent, the
 *  module's `childSession.stop`. A Cancel makes every child that is not
 *  final final (ARCH-SESSIONS-016): a person's records `stopped`, and the
 *  parent's records `cancelled`. A run that is live in this process stops
 *  through its own control, which records the completion and answers the
 *  parent as the run ends; the Cancel resolves only after that run has
 *  settled, as a child deletion does. A run that is starting in this
 *  process is stopped the same way once its control registers. A run that
 *  an interrupt or an unexpected exit left waiting has no work to cut: the
 *  Cancel records its completion here, and the parent's reconciliation
 *  gives the waiting call its one result. So does a created run that no
 *  process holds: an `inactive` one, or one that an exit left for the
 *  runtime to continue; nothing continues a final run. A run that
 *  ended failed or partial keeps that result, which the parent's call
 *  already holds, and the Cancel records `subagent.canceled` over it. Both
 *  writes are guarded on the child's sequence, so that a concurrent Resume
 *  or Cancel wins once. A created run that another process holds is not
 *  changed.
 *
 *  The answer is ok only when the child's latest run is canceled after the
 *  Cancel, by this Cancel or an earlier one. A completed child refuses, and
 *  every other outcome says that the Cancel was not confirmed. Terminal
 *  results still reconcile to the parent. */
export async function stopSubagentSession(input: SubagentEndInput & { readonly by: "person" | "agent"; readonly inactive: boolean }): Promise<ChildStopAnswer> {
  let outcome = await endSubagentRun(input, input.by, input.inactive)
  let run = (await readSubagentRuns(input.projectionReader, input.childSessionId)).at(-1)
  // A live run can end before the Cancel's cut reaches it: failed or
  // partial on its own, or paused by an Interrupt that came first. It is
  // not final then, so it takes the Cancel as a run that no process runs.
  if (outcome === "live" && run !== undefined && run.status !== "created" && !isFinalSubagentRun(run.status)) {
    outcome = await endSubagentRun(input, input.by, true)
    run = (await readSubagentRuns(input.projectionReader, input.childSessionId)).at(-1)
  }
  if (!run) return { ok: false, error: "This child has no recorded run to stop." }
  if (run.status === "created" || run.status === "paused" || run.status === "interrupted") {
    return { ok: false, error: outcome === "contended"
      ? CONTENDED_CANCEL
      : "This child has no terminal result after Stop. Cancellation was not confirmed." }
  }
  // A live run schedules reconciliation after settlement. Join its parent lane
  // before returning so a following Resume cannot race the inactive write.
  await reconcileParent(input)
  if (run.status === "stopped" || run.status === "cancelled") return { ok: true, status: run.status }
  if (run.status === "completed") return { ok: false, error: "This child completed; there is nothing to cancel." }
  return { ok: false, error: outcome === "contended"
    ? CONTENDED_CANCEL
    : `This child's run is ${run.status} after Stop. Cancellation was not confirmed.` }
}

/** The settlement of a subagent child that a deletion removes, the module's
 *  `sessionDeletion`. Deleting a child cancels it as a person's Cancel does,
 *  so its parent's launching call gets one `stopped` result. A deletion is
 *  always the person's: their own delete, or their auto-delete setting,
 *  which deletes only whole inactive chats, so every parent that reads such
 *  a result is deleted by the same plan. Nothing continues a deleted child,
 *  so a run that only the next start or another process would continue is
 *  stopped too. The ended run settles its unread messages
 *  (ARCH-SESSIONS-031): the person's commit to its conversation, so the deleted history
 *  keeps what a person sent, and the parent's ride its `stopped` result. The
 *  parent is reconciled last, before the unlink, after which no
 *  reconciliation finds the child. */
export async function settleDeletedSubagent(input: SubagentEndInput & { readonly conversationId: string }): Promise<void> {
  const unread = await readUnreadMessages(input.projectionReader, input.childSessionId)
  await commitHeld(input, input.conversationId, unread.filter((cell) => cell.producer?.kind !== "session"))
  await endSubagentRun(input, "deletion")
  await reconcileParent(input)
}

/** Ends the child's current run as a Cancel by `owner`, or for a deletion,
 *  which a person's Cancel settles: through the control of a run live or
 *  starting in this process, which records its own completion, by a
 *  guarded completion of a run that no process runs, or, except for a
 *  deletion, by a guarded `subagent.canceled` over a run that ended failed
 *  or partial. `inactive` says that no process holds the child, so a
 *  created run with no control here waits on nothing. `stored` when this
 *  call recorded that completion or Cancel. */
async function endSubagentRun(input: SubagentEndInput, owner: "person" | "agent" | "deletion", inactive = false): Promise<"live" | "stored" | "contended" | "nothing-waits"> {
  const live = liveChildRun(input.eventStore, input.childSessionId)
  if (live) return await stopLive(input, live, owner, "live")
  // The guard is read before the run, so a Resume or Stop that lands after
  // this read makes the append below contend instead of completing a run
  // that a later write already moved on.
  const expectedSeq = await input.projectionReader.aggregateSeq(`session:${input.childSessionId}`) + 1
  const run = (await readSubagentRuns(input.projectionReader, input.childSessionId)).at(-1)
  // An exit left the run at rest, and the runtime has not continued it yet.
  const continues = run?.status === "created" && await awaitsContinuation(input.projectionReader, input.childSessionId)
  // A deletion settles the run where it stands: nothing continues a
  // deleted child, so it does not wait for one to start.
  if (owner !== "deletion" && run?.status === "created" && !continues) {
    if (await input.projectionReader.aggregateSeq(`session:${input.childSessionId}`) + 1 !== expectedSeq) {
      log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision: "contended", status: run.status })
      return "contended"
    }
    const starting = await startingRunControl(input)
    if (starting) {
      if (await input.projectionReader.aggregateSeq(`session:${input.childSessionId}`) + 1 !== expectedSeq
        || starting.child.runId !== run.childRunId
        || liveChildRun(input.eventStore, input.childSessionId) !== starting) {
        log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision: "contended", status: run.status })
        return "contended"
      }
      return await stopLive(input, starting, owner, "starting")
    }
  }
  if (owner !== "deletion" && (run?.status === "failed" || run?.status === "partial")) {
    const appended = await input.writer.appendBatchGuarded([{
      ...prepareSessionFactAppend(input.childSessionId, buildSubagentCanceled({ childRunId: run.childRunId, by: owner })),
      expectedSeq,
    }])
    const decision = appended.kind === "stored" ? "stored" : "contended"
    log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision, status: run.status })
    return decision
  }
  // A Cancel ends every run that is not final (ARCH-SESSIONS-016), except
  // a created run that another process may still start. Only a run with no
  // completion takes one: a failed or partial run already holds its own,
  // which a deletion keeps.
  const ends = run !== undefined && (run.status === "paused" || run.status === "interrupted"
    || (run.status === "created" && (owner === "deletion" || inactive || continues)))
  if (!run || !ends) {
    log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision: "nothing-waits", status: run?.status ?? "none" })
    return "nothing-waits"
  }
  // The landing can record facts in the child's session, so the guard moves behind them, but never past a Resume or a
  // Cancel, each of which writes one of these. A project that opens finishes an earlier deletion without a landing: no
  // agent can run there, which the absent delivery states, and a landing would hold the open.
  const landing = input.deliverNotification && await landKeptWork({
    reader: input.projectionReader, sessionId: input.childSessionId, projectRoot: input.projectRoot, executionCwd: run.executionCwd,
    publishes: run.agentType === "ship", needsThisComputer: run.needsThisComputer === true,
  })
  let guard = expectedSeq
  if (landing) {
    guard = await input.projectionReader.aggregateSeq(`session:${input.childSessionId}`) + 1
    const latest = await input.projectionReader.readLatestByAggregateAndTypes(`session:${input.childSessionId}`, [...SUBAGENT_RUN_FACT_TYPES, "session.lifecycle.changed"])
    if (latest.some((fact) => fact.seq >= expectedSeq)) {
      log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision: "contended", status: run.status })
      return "contended"
    }
  }
  const unlanded = landing?.unlanded
  // A run no process runs holds what arrived after it stopped reading. The
  // parent's messages ride the `stopped` result and retire with it, so they
  // return exactly once (ARCH-SESSIONS-031). A deletion leaves every other
  // sender's messages to its tombstone, whose notices name the deletion.
  const { conversationId } = run
  const outcome = await settleUnreadMessages({ reader: input.projectionReader, writer: input.writer }, {
    recipientSessionId: input.childSessionId,
    reason: owner === "deletion" ? "deleting" : "settled",
    parent: { sessionId: input.parentSessionId, conversationId: run.parentConversationId },
    end: async (parentReturn) => {
      const canceled = owner === "agent" ? cancelledSubagentContent(run.agentType, run.description) : stoppedSubagentContent(run.agentType, run.description)
      const content = unlanded ? `${canceled} ${unlandedText(unlanded)}` : canceled
      const appended = await input.writer.appendBatchGuarded([{
        ...prepareSessionFactAppend(input.childSessionId, buildSubagentCompleted({
          childRunId: run.childRunId,
          status: owner === "agent" ? "cancelled" : "stopped",
          isError: true,
          ...(unlanded ? { unlanded } : {}),
          content: parentReturn?.completion(content) ?? content,
          durationMs: 0,
        }), undefined, parentReturn?.retirements),
        expectedSeq: guard,
      }])
      return appended.kind === "stored"
    },
    commitHeld: async (person) => { if (conversationId) await commitHeld(input, conversationId, person) },
  })
  if (outcome.stored) {
    // A final run owes no continuation. Its capacity wait goes with it, so no
    // wake runs it again.
    await dropCapacityWait(input.writer, input.childSessionId)
    await wakeAfterSettlement(input.projectionReader, input.childSessionId, outcome.returned)
  }
  const decision = outcome.stored ? "stored" : "contended"
  log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision, status: run.status })
  return decision
}

/** Commits what the child leaves held for its conversation: the person's
 *  unread messages, so a later run or the deleted history keeps what a
 *  person sent, then each notice that no run read. It commits through the
 *  tree itself, not an idle writer commit, which would also recover the
 *  messages of sessions that return to their senders. */
async function commitHeld(input: SubagentEndInput, conversationId: string, person: readonly QueuedUserInputCell[]): Promise<void> {
  const notices = await readConversationBackgroundNotifications(input.projectionReader, input.childSessionId, conversationId)
  if (person.length === 0 && notices.length === 0) return
  const tree = await tryOpenConversationTree({ conversationId, sessionId: input.childSessionId, store: input.projectionReader, writer: input.writer })
  if (!tree) return
  try {
    for (const cell of person) {
      if (cell.target === "conversation" && cell.conversationId === conversationId) await tree.commitQueuedUserInput(cell)
    }
    for (const notice of notices) await tree.commitQueuedBackgroundNotification(notice)
  } finally {
    await tree.dispose()
  }
}

async function stopLive(input: SubagentEndInput, control: LiveChildControl, owner: "person" | "agent" | "deletion", decision: "live" | "starting"): Promise<"live"> {
  log.info("subagent stop decision", { sessionId: input.childSessionId, owner, decision })
  control.child.stop(owner)
  await control.settled
  return "live"
}

/** The control of a run that a dispatch or a Resume in this process starts,
 *  once it registers, or nothing when none registers within the bound. */
async function startingRunControl(input: SubagentEndInput): Promise<LiveChildControl | undefined> {
  const wait = whenLiveChildRun(input.eventStore, input.childSessionId)
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), STARTING_RUN_WAIT_MS) })
  try {
    if (await Promise.race([wait.active, bound]) === "timeout") return undefined
    return liveChildRun(input.eventStore, input.childSessionId)
  } finally {
    clearTimeout(timer)
    wait.cancel()
  }
}

/** Records the parent's one result and holds its notification, then hands
 *  the notification to the parent's attached runner, as a live run's own
 *  completion does. Without that delivery, a parent that waits on the child
 *  would never hear that a person ended it. */
async function reconcileParent(input: SubagentEndInput): Promise<void> {
  const { deliverNotification, parentSessionId } = input
  await reconcileChildSessionCompletions({
    parentSessionId,
    reader: input.eventStore,
    projectionReader: input.projectionReader,
    writer: input.writer,
    ...(deliverNotification ? { deliverNotification: (notification) => deliverNotification(parentSessionId, notification) } : {}),
  })
}
