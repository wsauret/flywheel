import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { CorruptEventRowError, InFlightSwapConflictError, isSessionHistoryFailure, readCapturedFacts, type AsyncEventStateReadSurface, type AsyncEventWriter, type InFlightSwap, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { authDir, resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { isStorageFailure } from "../../../../infra/platform/files/system-error.js"
import { InvariantViolation } from "../../../../infra/guards/invariant.js"
import { summarizeSessionHistoryFailures, type SessionHistoryFailure } from "../../../../infra/substrate/session-history-failure-summary.js"
import { recordRecurringCondition } from "../../../../infra/diagnostics/recurring-condition.js"
import { createSessionUsageSettlement, recoverSessionUsageSettlements, USAGE_SETTLEMENT_IN_FLIGHT_KIND } from "../../../session/history/usage-settlement.js"
import { createHeadlessUsageAuthorityOwner } from "../../auth/headless/headless-usage-authority.js"
import { recoverSessionHistory, workflowRunReader } from "../../../module-contract/module-catalog.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { recoverQuestions } from "../../../session/history/agent-input-reconciliation.js"
import { hasUnfinishedExecutions, restoreRecordedReplies } from "../../../session/history/tool-exchange-recovery.js"
import { parseConversationTreeFact } from "../../../session/conversation/conversation-facts.js"
import { readReplyWaits } from "../../../session/conversation/reply-wait-cells.js"
import { tryOpenConversationTree } from "../../../session/conversation/tree/conversation-tree-handle.js"
import type { ConversationTree } from "../../../session/conversation/tree/conversation-tree.js"
import { historyCorrected } from "../../../session/conversation/tree/conversation-history-correction-pass.js"
import { abandonedExchangeResults } from "../../../session/conversation/tree/conversation-history-correction.js"
import { createToolExecutionProjection } from "../../../session/runtime-facts/tool-execution-projection.js"
import { FILE_MUTATION_IN_FLIGHT_KIND } from "../../../session/file-mutations/file-mutation-fact-writers.js"
import { loadSessionPendingFileMutations, reconcilePendingFileMutations } from "../../../session/file-mutations/file-mutation-recovery.js"
import { recoverFinalizedToolResultCheckpoints, retireLegacyFinalizedToolResultCheckpoints } from "../../../agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND } from "../../../session/history/finalized-tool-result-checkpoint-schema.js"
import { createSessionManager, type SessionManager } from "../../../session/manager.js"
import { indexedWorkflowOwners, isSessionOwnedBy, isSessionOwnerGone, ownedByGeneration, releaseWorkflowOwner } from "../../../session/pid-lock.js"
import type { DurableSessionCatalogRow } from "../../../session/metadata/catalog/session-catalog-types.js"
import { workflowMembershipReader } from "../../../session/metadata/workflow-membership.js"
import { createSessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../session/persistence/tool-execution-store.js"
import { reconcileChildSessionCompletions } from "../../../session/control/children/child-session-reconciliation.js"
import { recordCutEpisode } from "../../../session-store/duration.js"
import {
  capacityContinuations,
  recordInterrupt,
  recordOwedPersonInterrupt,
  recordWorkflowControlInterrupt,
  retirePlannedSessionContinuation,
  withdrawClosedChat,
  workflowInterruptConversations,
} from "../../../session/control/planned-session-continuation.js"
import { PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, continuationTargetId, readPlannedSessionContinuationAsync, type PlannedSessionContinuation, authorizesConversationBoundary, conversationContinuationBoundary, plannedContinuationSwap, readPlannedContinuationCell, type ContinuationBoundary } from "../../../session/conversation/tree/planned-continuation-cell.js"
import { readChildStop, readPendingTurnEnds } from "../../../session/control/chat-session-run-evidence.js"
import { readWorkflowContinuationSequence, readWorkflowControl, readWorkflowControls } from "../../../../workflows/vm/recovery/recovery-fold.js"
import { admitsAnotherAttempt, readyAttempt } from "../../../../workflows/vm/graph/frontier.js"
import type { ProjectRecovery } from "../project-state-operation.js"
import {
  CHILD_SESSION_DELETION_IN_FLIGHT_KIND,
  childSessionDeletionPlan,
  decodeRetainedChildSessionDeletion,
  executeChildSessionDeletionPlan,
} from "../../../session/control/children/child-session-deletion.js"
import type { WorkflowView } from "../../../../workflows/view/types.js"
import { loadQueueSnapshotFromReader } from "../../../../workflows/vm/recovery/workflow-view.js"
import { liveWorkflowConversations } from "../../../../workflows/view/live-conversations.js"
import { createMutationEvidenceRecovery } from "../../../session/history/mutation-evidence-recovery.js"
import { createSessionRecoveryGate, settlingGuardReads, type OwedRecovery, type SessionRecoveryGate } from "./session-recovery-gate.js"
import { createProjectStateSessionsService } from "../project-state-sessions.js"
import { recoverChatTurnStop } from "../../../session/control/chat-turn-stops.js"
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { WorkflowInterruptSelection } from "../../../session/control/messaging/workflow-addressing.js"
import type { ControlInterruption } from "../../../session/conversation/turn-end-record.js"

const log = Log.create({ service: "project-state-recovery" })

/** One per session that a dead owner left and whose recovery has not finished. */
const SESSION_RECOVERY_OWED_IN_FLIGHT_KIND = "session.recovery_owed"

/** The conversations of a workflow's settled attempts. Only the follow-up, or
 *  the attempts in flight before one exists, can hold a turn their dead owner
 *  left unfinished, and parallel agents can be in flight at once. A settled
 *  attempt ends at its handoff's result with no reply after it, and the
 *  session's later work lies past its last reply, which a sweep there would
 *  claim as an unexpected exit of an attempt that finished. */
function settledAttemptConversations(queue: WorkflowView | null): ReadonlySet<string> {
  if (!queue) return new Set()
  const live = new Set(liveWorkflowConversations(queue))
  return new Set(queue.attempts.flatMap((attempt) => attempt.lastConversationId !== undefined && !live.has(attempt.lastConversationId) ? [attempt.lastConversationId] : []))
}

/** A process start claims only proven-gone owners. A closed generation
 *  also releases its sessions held by the still-live account process. */
type ProjectRecoveryScope = "closed-generation" | "ownerless"

/** The project's directories and the store that recovery reads and writes. */
interface ProjectRecoveryPorts {
  readonly directories: ProjectDirectories
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}

/** The state Worker's one projection reader over its store. It normalizes
 *  historical mutation evidence once, and each of its sequence reads settles
 *  the session it names first (see settlingGuardReads). The projection
 *  registry holds folds by reader identity, so every owner in the Worker must
 *  read through this one object: a second wrapper over the same store folds
 *  the same history again from its start, and holds a second copy of it. */
function projectStateReadSurface(gate: Pick<SessionRecoveryGate, "settle">) {
  return (reader: AsyncEventStateReadSurface, writer: Pick<AsyncEventWriter, "stageSessionContentNodes" | "swapInFlight">): AsyncEventStateReadSurface =>
    settlingGuardReads(createMutationEvidenceRecovery(reader, writer).reader, gate)
}

type ProjectStateOwners = ReturnType<typeof createProjectStateOwners>

interface ProjectStateStartup {
  readonly directories: ProjectDirectories
  readonly executionCwd: string
  readonly dbFile?: string
  /** Handoff predecessors proven no longer serving: a clean claim, cleared
   * holders, or this pid's previous image before startup admits session work. */
  readonly predecessorPids?: readonly number[]
  readonly recovery?: ProjectRecovery
}

/** The state Worker's whole session composition, in the two steps its store
 *  runtime forces. `readSurface` builds the store's one projection reader,
 *  which the runtime constructs; `open` then builds the owners over the reader
 *  and writer that the runtime hands back, with the recovery gate they share.
 *  The gate's reads settle only sessions that `owe` named, and those come from
 *  the claim that `open` returns, so no recovery runs before `open`. */
export function projectStateComposition(input: ProjectStateStartup) {
  let owners: ProjectStateOwners | undefined
  const gate = createSessionRecoveryGate(async (owed) => {
    if (!owners) throw new Error(`session ${owed.sessionId} owes recovery before the project state owners exist`)
    await owners.recover(owed)
  })
  return {
    readSurface: projectStateReadSurface(gate),
    open(projectionReader: AsyncEventStateReadSurface, writer: AsyncEventWriter): ProjectStateOwners & { readonly gate: SessionRecoveryGate } {
      owners = createProjectStateOwners({ ...input, projectionReader, writer, gate })
      return { ...owners, gate }
    },
  }
}

/** The state Worker's session owners, which all read through its one
 *  projection reader: the sole session manager, the session work the Worker
 *  serves beside it, and project recovery. */
function createProjectStateOwners(input: ProjectStateStartup & {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly gate: SessionRecoveryGate
  readonly writer: AsyncEventWriter
}) {
  const { directories, projectionReader: reader, writer } = input
  const manager = createSessionManager({ projectRoot: directories.projectRoot, executionCwd: input.executionCwd, projectionReader: reader, writer })
  const sessions = createProjectStateSessionsService(manager, {
    deferRecovery: (sessionId, onUse) => input.gate.owe([{ sessionId, cause: "crash", onUse }]),
    withoutRepair: input.gate.withoutRepair,
    recoverOrphanedRuns: () => recoverOrphanedChildRuns({ directories, reader, writer, manager, dbFile: input.dbFile ?? resolveEventStoreDbFile(directories.projectRoot) }),
    // The account asks this while no executor holds the project, so this
    // Worker's writer is the conversation's one writer.
    async interruptOwed(sessionId, by, workflowInterrupt) {
      const ports = { reader, projectionReader: reader, writer, manager, sessionId }
      if (by !== "close") return recordOwedPersonInterrupt({ ...ports, ...(workflowInterrupt === undefined ? {} : { workflowInterrupt }) })
      // Close also withdraws subagents that the parent's repair did not
      // reach, including those of an already idle parent.
      await input.gate.settle(input.gate.owed("continuations"))
      return withdrawClosedChat(ports)
    },
    content: reader,
  })
  const recovery = createProjectRecovery({ ...input, reader, manager })
  async function recoverClosedGeneration(ids: readonly string[], witness?: ProjectRecovery, selections?: readonly WorkflowInterruptSelection[]): Promise<void> {
    const { owed, interrupted, releaseAfterInterrupt } = await recovery.claim("closed-generation", ids, witness, selections)
    input.gate.owe(owed)
    await input.gate.settle(interrupted)
    for (const id of releaseAfterInterrupt) releaseWorkflowOwner(directories.projectRoot, id)
  }
  return { manager, sessions, ...recovery, recoverClosedGeneration }
}

/** Recovery of the sessions a dead owner left, in two halves. `claim` finds
 *  them without reading any history: the sessions left active and the
 *  sessions holding an in-flight cell another process must finish, among
 *  those the scope claims, plus the sessions an earlier pass claimed and did
 *  not finish. It records a `session.recovery_owed` cell for each one and then
 *  pauses the sessions left active, so a crash between the two leaves every
 *  claimed session findable. `recover` repairs one owed session and retires
 *  its cell. The state Worker runs `claim` before it serves, and `recover` for
 *  each owed session before that session's next write and in the background
 *  after clients connect (ARCH-SUBSTRATE-032). Every other session recovers lazily at its
 *  own load, so a project with a long history reopens in the time its cut
 *  sessions take. Domain owners publish recovery evidence without invoking
 *  tools. Indeterminate file mutations settle without attribution and retire
 *  their cells. A session whose history this release cannot read is reported and left
 *  paused; it never holds the project, a sibling session, or a later append
 *  (ARCH-SUBSTRATE-013). */
function createProjectRecovery(input: ProjectRecoveryPorts & ProjectStateStartup & {
  readonly manager: SessionManager
  readonly gate: SessionRecoveryGate
}) {
  const { reader: projectionReader, writer, manager, directories } = input
  const runReader = workflowRunReader(projectionReader)
  const sweepChildren = (parentSessionId: string) => reconcileChildSessionCompletions({
    parentSessionId, reader: projectionReader, projectionReader, writer,
  })

  /** `interruptedSessionIds` names the sessions a person was interrupting
   *  when the account ended the closed generation to stop them: the turn it
   *  cut is the person's interrupt, not an unexpected exit (PI-INTERACTION-101). */
  async function claim(scope: ProjectRecoveryScope, interruptedSessionIds: readonly string[] = [], recovery = scope === "ownerless" ? input.recovery : undefined, workflowInterrupts: readonly WorkflowInterruptSelection[] = []) {
    const interruptions = new Map<string, ControlInterruption>(interruptedSessionIds.map((id) => [id, "person"]))
    const workflowCuts = new Map<string, ControlInterruption>()
    // Only the serving generation the account fenced may authorize a new
    // cut. An absent owner file suffices for repair but proves no handoff.
    const matches = (id: string, kind: "session" | "workflow") =>
      recovery !== undefined && ownedByGeneration(id, directories.projectRoot, kind, recovery.ownerStamps)
    const ownerGone = (sessionId: string, kind: "workflow" | "session"): boolean =>
      (scope === "closed-generation" && (!recovery || matches(sessionId, kind)))
      || isSessionOwnerGone(sessionId, directories.projectRoot, kind, scope === "ownerless" ? input.predecessorPids : undefined)
    const claimed = async (sessionIds: readonly string[]): Promise<string[]> => {
      const candidates = await Promise.all(sessionIds.map(async (sessionId) =>
        ({ sessionId, kind: (await runReader.read(sessionId)) ? "workflow" as const : "session" as const })))
      return candidates.filter(({ sessionId, kind }) => ownerGone(sessionId, kind)).map(({ sessionId }) => sessionId)
    }
    const degraded = await recoverRetainedDeletions({ ...input, claimed })
    const active = await manager.listActive()
    // The catalog lists sessions only, never a workflow.
    const live = active.sessions.filter((session) => ownerGone(session.id, "session"))
    const [earlier, ...inFlightSessions] = await Promise.all([
      projectionReader.sessionsWithInFlight(SESSION_RECOVERY_OWED_IN_FLIGHT_KIND),
      projectionReader.sessionsWithInFlight(USAGE_SETTLEMENT_IN_FLIGHT_KIND),
      projectionReader.sessionsWithInFlight(FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND),
      projectionReader.sessionsWithInFlight(FILE_MUTATION_IN_FLIGHT_KIND),
      projectionReader.sessionsWithInFlight(PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND),
    ])
    // Between attempts the workflow has no live member and its chat can
    // be closed. Its own executor lock and the index still name it.
    // Read only verified current owners, not the retained run catalog.
    const workflows = new Set<string>()
    const fencedWorkflowOwners = new Set<string>()
    if (recovery) {
      for (const workflowId of indexedWorkflowOwners(directories.projectRoot)) {
        if (!matches(workflowId, "workflow") || !ownerGone(workflowId, "workflow")) continue
        fencedWorkflowOwners.add(workflowId)
        const open = await runReader.readOpen(workflowId).catch((error: unknown) => {
          if (!isSessionHistoryFailure(error) || isStorageFailure(error)) throw error
          log.warn("workflow ownership unreadable; workflow will not restart", { handoffId: recovery.handoffId, workflowId })
          return null
        })
        if (open) workflows.add(workflowId)
      }
    }
    const affected = new Set(workflows)
    for (const session of live) {
      if (session.kind === "workflow-agent" && !workflows.has(session.workflowMembership.workflowId)) continue
      if (matches(session.id, "session")) affected.add(session.id)
    }
    const earlierIds = new Set(earlier)
    for (const selection of workflowInterrupts) {
      const { workflowId, by, attemptIds } = selection
      if (!workflows.has(workflowId)) continue
      const attempts = attemptIds && new Set(attemptIds)
      const members = await workflowInterruptConversations(projectionReader, workflowId, ({ attemptId }) => !attempts || attempts.has(attemptId), !attempts)
      for (const member of members.values()) {
        if (member === workflowId || (!affected.has(member) && !earlierIds.has(member) && !ownerGone(member, "session"))) continue
        if (interruptions.get(member) !== "person") interruptions.set(member, by)
        affected.add(member)
      }
      if (!attempts && workflowCuts.get(workflowId) !== "person") workflowCuts.set(workflowId, by)
    }
    // Claim before deactivation: closing a session removes its owner record.
    const sessionIds = new Set([
      ...live.map((session) => session.id),
      ...workflows,
      ...await claimed([...new Set(inFlightSessions.flat())]),
      ...[...interruptions.keys()].filter((id) => affected.has(id) || earlierIds.has(id)),
    ])
    const owed: OwedRecovery[] = []
    for (const sessionId of await claimed(earlier)) {
      if (interruptions.has(sessionId)) continue
      owed.push(await readOwedRecovery(projectionReader, sessionId))
      sessionIds.delete(sessionId)
    }
    const previous = owed.length
    // Claim writes must not trigger an idle repair before the fenced
    // generation's claim replaces it. That repair cannot authorize work.
    await input.gate.whileClaiming(new Set([...affected, ...interruptions.keys()]), async () => {
      for (const sessionId of sessionIds) {
        const by = interruptions.get(sessionId)
        const cause = by ? "interrupted" : "crash"
        const handoffId = cause === "crash" && affected.has(sessionId) && !workflowCuts.has(sessionId) ? recovery?.handoffId : undefined
        const cell = { cause, ...(by === "agent" ? { by } : {}), ...(handoffId ? { handoffId } : {}) } as const
        await writer.putInFlight(sessionId, SESSION_RECOVERY_OWED_IN_FLIGHT_KIND, OWED_KEY, cell)
        owed.push({ sessionId, ...cell })
      }
      for (const session of live) await recordCutEpisodeOf(projectionReader, writer, session.id)
      for (const session of live) await manager.updateLifecycleState(session.id, "inactive")
      for (const [workflowId, by] of workflowCuts) {
        await recordWorkflowControlInterrupt({ projectionReader, writer, workflowId, by })
        const cell = await readPlannedContinuationCell(projectionReader, workflowId)
        if (cell?.continuation.target.kind === "workflow") {
          await retirePlannedSessionContinuation({ reader: projectionReader, writer, sessionId: workflowId, expectedRaw: cell.row.raw })
        }
      }
    })
    const selectedWorkflows = new Set(workflowInterrupts.map(({ workflowId }) => workflowId))
    const releaseAfterInterrupt: string[] = []
    for (const workflowId of fencedWorkflowOwners) {
      // A failed cut must keep its stamp so a retry can resolve this same run.
      if (selectedWorkflows.has(workflowId)) releaseAfterInterrupt.push(workflowId)
      else releaseWorkflowOwner(directories.projectRoot, workflowId)
    }
    log.info("project recovery claimed", { owed: owed.length, earlier: previous, affected: affected.size, degraded: degraded.length })
    return { owed, degraded, releaseAfterInterrupt, interrupted: owed.filter(({ sessionId }) => interruptions.has(sessionId)).map(({ sessionId }) => sessionId) }
  }

  /** Repairs one owed session and retires its cell. Returns the error that
   *  degraded it, or null. */
  async function recover({ sessionId, cause, by, onUse, handoffId }: OwedRecovery): Promise<string | null> {
    const startedAt = performance.now()
    const workflow = (await runReader.read(sessionId)) ?? undefined
    const owner = workflow ? { kind: "workflow" as const, workflowId: sessionId } : { kind: "session" as const, sessionId }
    const row = workflow ? undefined : (await manager.listForIds([sessionId])).sessions[0]
    // Claim removes the former owner's record. A record that appeared
    // since then is a new owner, not the predecessor the claim fenced.
    const mayRecover = () => isSessionOwnerGone(sessionId, directories.projectRoot)
      || (onUse === "idle" && isSessionOwnedBy(sessionId, directories.projectRoot, process.pid))
    if (!workflow && !mayRecover()) {
      log.info("session recovery left to a new owner", { sessionId, cause })
      return null
    }
    const facts = createSessionFactWriter({ owner, writer })
    const errors: unknown[] = []
    try {
      const usage = {
        owner, reader: projectionReader, writer: facts,
        async acquireAuthority(profileId: string) {
          const profileDir = authDir(directories.userDataRoot, profileId)
          const authority = createHeadlessUsageAuthorityOwner({ id: profileId, directory: profileDir })
          const lease = await authority.acquire({ profileId, profileDir })
          return { ...lease, async release() { await lease.release(); await authority.settled() } }
        },
      }
      await recoverSessionUsageSettlements(usage, createSessionUsageSettlement(usage))
      const pendingFiles = await loadSessionPendingFileMutations(projectionReader, sessionId)
      errors.push(...pendingFiles.unreadableCells.map((cell) => new Error(`File mutation ${cell.key}: ${cell.reason}`)))
      const reconcileErrors = await reconcilePendingFileMutations({ sessionId, store: projectionReader, writer, initial: pendingFiles })
      for (const error of reconcileErrors) if (isStorageFailure(error)) throw error
      errors.push(...reconcileErrors)
      const handoff = cause === "crash" && !onUse && !errors.length ? handoffId : undefined
      if (workflow && handoff) {
        // A workflow owns its run even between attempts. A whole-run cut
        // or Cancel supersedes that ownership, as does terminal control.
        if (!await runReader.readCut(sessionId) && !await readChildStop(projectionReader, workflow.launchedFrom)
          && await workflowNeedsHost(projectionReader, sessionId)) {
          const existing = await readPlannedContinuationCell(projectionReader, sessionId)
          if (!existing || existing.continuation.target.kind === "workflow") {
            const sequence = await readWorkflowContinuationSequence(projectionReader, sessionId)
            if (sequence === undefined) throw new Error(`Workflow ${sessionId} has no committed recovery boundary`)
            const boundary = { kind: "workflow", sequence } as const
            const prior = existing?.continuation
            const plannedHandoff = prior?.boundary === undefined ? prior?.handoffId : undefined
            const swap = plannedContinuationSwap(existing?.row, {
              ...prior, version: 3, target: { kind: "workflow", workflowId: sessionId }, handoffId: plannedHandoff ?? handoff, boundary,
            })
            if (!await writer.swapInFlight(sessionId, swap.kind, swap.key, swap.expectedRaw, swap.payload)) {
              throw new InFlightSwapConflictError(sessionId, swap.kind, swap.key)
            }
          }
        }
      } else if (!workflow) {
        const settled = row?.kind === "workflow-agent" && await isSettledMember(projectionReader, row.workflowMembership.workflowId, sessionId)
        // A damaged page of a saved fold repeats the conversation repairs
        // over the facts; each repair reads what an earlier one committed.
        await recoverProjectionPages(() => recoverSessionConversations(sessionId, cause, row, settled, mayRecover, onUse !== undefined, handoff, by))
        if (cause === "interrupted") await recordOwedPersonInterrupt({ reader: projectionReader, projectionReader, writer, manager, sessionId, by: by ?? "person" })
      }
    } catch (error) {
      if (!unreadableRecoveryHistory(error)) throw error
      errors.push(error)
    } finally {
      facts.dispose()
    }
    // The recovery of a claimed child and the repairs above change what the
    // reconciliation of this session and its parent reads.
    for (const parentSessionId of new Set([...(workflow ? [] : [sessionId]), ...(workflow ? [workflow.launchedFrom.parentSessionId] : row?.parentSessionId ? [row.parentSessionId] : [])])) {
      try {
        await sweepChildren(parentSessionId)
      } catch (error) {
        if (!unreadableRecoveryHistory(error)) throw error
        log.warn("child completion recovery degraded; the parent stays paused", { sessionId: parentSessionId, error: errorMessage(error) })
      }
    }
    if (!onUse) await writer.dropInFlight(sessionId, SESSION_RECOVERY_OWED_IN_FLIGHT_KIND, OWED_KEY)
    log.info("owed session recovered", { sessionId, cause, degraded: errors.length > 0, durationMs: Math.round(performance.now() - startedAt) })
    if (errors.length === 0) return null
    const error = errors.map(errorMessage).join("; ")
    log.warn("session recovery degraded; the session stays paused and its bytes are untouched", { sessionId, error })
    return error
  }

  /** A fenced process is not enough: a tab may be idle or its last turn
   *  may have failed. The newest chat start or the child's current open
   *  run identifies the work the tree can authorize at a fresh cut. */
  async function continuation(row: DurableSessionCatalogRow, handoffId: string, existing?: PlannedSessionContinuation): Promise<PlannedSessionContinuation | "workflow-agent" | undefined> {
    if (row.degraded) return undefined
    if (existing && (!existing.handoffId || existing.target.kind !== row.kind)) return undefined
    const sessionId = row.id
    if (row.kind === "workflow-agent") return "workflow-agent" as const
    if (row.kind === "subagent") {
      const run = (await installedChildSessionHistory().readRuns(projectionReader, sessionId)).at(-1)
      if (run?.status !== "created" || run.childSessionId !== sessionId || run.conversationId !== row.conversationId) return undefined
      return { version: 3, target: { kind: "subagent", sessionId }, handoffId, runId: run.childRunId }
    }
    return row.conversationId !== undefined && await hasOpenChatTurn(projectionReader, sessionId, row.conversationId)
      ? { version: 3, target: { kind: "chat", sessionId }, handoffId } : undefined
  }

  /** How the cut record of one conversation grants its continuation. A cut
   *  or settled question that already waits keeps its place in history, so
   *  its row is bound to it here and the record grants nothing. */
  async function cutAuthority({ sessionId, conversationId, tree, existing, questionSettled, granted }: {
    readonly sessionId: string
    readonly conversationId: string
    readonly tree: Pick<ConversationTree, "holdsUnreadableFact" | "getBranchTail">
    readonly existing: Awaited<ReturnType<typeof readPlannedContinuationCell>>
    readonly questionSettled: boolean
    readonly granted: PlannedSessionContinuation | "workflow-agent" | undefined
  }): Promise<((boundary: ContinuationBoundary) => InFlightSwap) | "workflow-agent" | undefined> {
    if (typeof granted !== "object") return granted
    const sameRun = existing?.continuation.runId === granted.runId ? existing?.continuation : undefined
    const pendingPlan = sameRun?.boundary === undefined ? sameRun : undefined
    const swap = (boundary: ContinuationBoundary) => plannedContinuationSwap(existing?.row, { ...granted, ...pendingPlan, boundary })
    const waiting = tree.holdsUnreadableFact() ? undefined : conversationContinuationBoundary(conversationId, await tree.getBranchTail())
    if (!waiting) return swap
    const stillOwed = waiting.kind === "question" ? questionSettled : sameRun !== undefined && authorizesConversationBoundary(sameRun, waiting)
    if (!stillOwed) return swap
    // Bind an earlier build's pending planned cut without displacing its
    // handoff or the retained operations it owns.
    const prior = existing && authorizesConversationBoundary(existing.continuation, waiting) ? existing.continuation : undefined
    const plannedHandoff = waiting.kind === "cut" && prior?.boundary === undefined ? prior?.handoffId : undefined
    const cell = plannedContinuationSwap(existing?.row, {
      ...prior, ...granted, ...(plannedHandoff ? { handoffId: plannedHandoff } : {}), boundary: waiting,
    })
    if (!await writer.swapInFlight(sessionId, cell.kind, cell.key, cell.expectedRaw, cell.payload)) {
      throw new InFlightSwapConflictError(sessionId, cell.kind, cell.key)
    }
    return undefined
  }

  async function recoverSessionConversations(sessionId: string, cause: OwedRecovery["cause"], row: DurableSessionCatalogRow | undefined, settledMember: boolean, mayRecover: () => boolean, onUse: boolean, handoffId?: string, by?: "agent"): Promise<void> {
    const fallbackConversationId = row?.conversationId
    const owner = { kind: "session" as const, sessionId }
    const facts = createSessionFactWriter({ owner, writer })
    const projection = createToolExecutionProjection(projectionReader, sessionId)
    const tools = createSessionToolExecutionStore({ sessionId, projectionReader, projection })
    try {
      const conversationIds = onUse && fallbackConversationId ? new Set([fallbackConversationId]) : new Set((await readCapturedFacts(projectionReader, { sessionId, types: ["chat.tree.created"] })).map((event) =>
        parseProjectionFact(event, parseConversationTreeFact).payload.conversationId))
      for (const conversationId of conversationIds) await historyCorrected(projectionReader, conversationId, sessionId)
      await retireLegacyFinalizedToolResultCheckpoints({
        sessionId, store: projectionReader, writer, conversationIds,
        openConversation: (conversationId) => tryOpenConversationTree({ sessionId, conversationId, store: projectionReader, writer }),
      })
      // A workflow's launching call waits for its child, which can run on
      // after the parent's owner is gone, so its missing result is no crash.
      // Reconciliation names the calls whose child has not ended, as it does
      // when a chat runner starts, and the repair below leaves them waiting.
      // It also records the result of each call whose child has ended and
      // holds that child's notification. So the crash record below never
      // names the call as unfinished, and it restores the held notification
      // after itself, as it restores all queued input of a dead owner.
      const childWorkflows = await sweepChildren(sessionId)
      // The predecessor of a planned replacement still holds the session's
      // continuation row, and its successor continues the cut wait with its
      // deadline. With no row, the dead owner held that wait last.
      const existing = await readPlannedContinuationCell(projectionReader, sessionId)
      const cutsRestoredWait = existing === undefined
      const recovery = handoffId && row && !settledMember ? await continuation(row, handoffId, existing?.continuation) : undefined
      const openReplyWaits = new Set((await readReplyWaits(projectionReader, sessionId)).map((wait) => wait.toolUseId))
      const protectedToolUseIds = new Set(childWorkflows.linkedNonterminalWorkflowToolUseIds)
      // A stop is owed only when no work of the dead owner still owes the
      // chat a result: no person's interrupt, no successor or capacity wait
      // that holds its continuation, no open reply wait, and, below, no
      // question or running child workflow.
      const stopMayBeOwed = row?.kind === "chat" && cause === "crash" && cutsRestoredWait && openReplyWaits.size === 0
      // Conversations whose unanswered turn recovery recorded; any other is held back.
      const recovered = new Set<string>()
      for (const conversationId of conversationIds) {
        const options = { conversationId, sessionId, store: projectionReader, writer, projectRoot: directories.projectRoot }
        const tree = await tryOpenConversationTree(options)
        if (!tree) continue
        try {
          if (!mayRecover()) return
          const hadExchange = abandonedExchangeResults(tree.lastExchange()).length > 0
          await recoverFinalizedToolResultCheckpoints({ ...options, tree })
          const executions = await projection.replay()
          if (!mayRecover()) return
          await restoreRecordedReplies({ ...options, tree, executions, protectedToolUseIds, openReplyWaits })
          const interaction = await recoverQuestions({ ...options, protectedToolUseIds, interactionScope: "conversation", exchangeOwner: "gone" }, tree)
          for (const id of interaction.protectedToolUseIds) protectedToolUseIds.add(id)
          if (!interaction.protectedPending && !settledMember) {
            if (!mayRecover()) return
            // Close the exchange in the record's own batch. A separate
            // interruption result would hide the work that the cut lost.
            const authority = await cutAuthority({
              sessionId, conversationId, tree, existing, questionSettled: interaction.completedLeaf,
              granted: conversationId === fallbackConversationId ? recovery : undefined,
            })
            await tree.recordInterruptedTurn(cause, {
              ...(by === undefined ? {} : { interruptedBy: by }),
              ownerDead: !onUse || hadExchange, cutsRestoredWait, holdsWait: (id) => openReplyWaits.has(id), protectedToolUseIds,
              recovery: authority,
              waitingOnWork: recovery !== undefined && (openReplyWaits.size > 0 || [...executions.unfinished].some((id) => {
                const tool = executions.tools[id]
                return tool?.executionMode === "background" && tool.input?.watch !== true
              })),
            })
            const selected = cause === "interrupted" && conversationId === fallbackConversationId
            const cutMember = selected && row?.kind === "workflow-agent"
              && conversationContinuationBoundary(conversationId, await tree.getBranchTail())
            const cutAnswer = selected && row?.kind === "chat" && interaction.completedLeaf
              && await hasOpenChatTurn(projectionReader, sessionId, conversationId)
            if (cutMember || cutAnswer) {
              await recordInterrupt({ projectionReader, writer }, by ?? "person", sessionId, conversationId)
            }
            recovered.add(conversationId)
          }
        } finally { tree.dispose() }
      }
      await recoverSessionHistory({ sessionId, reader: projectionReader, projectionReader, writer, projectRoot: directories.projectRoot, fallbackConversationId, protectedToolUseIds })
      if (hasUnfinishedExecutions(await projection.replay()) && mayRecover()) await repairInterruptedToolExecutions(tools, facts, protectedToolUseIds)
      if (stopMayBeOwed && protectedToolUseIds.size === 0) {
        // Only the conversation that the newest start names is read, once that
        // start shows that a stop can be owed.
        await recoverChatTurnStop({
          reader: projectionReader, writer: facts, sessionId,
          branchOf: async (conversationId) => {
            if (!recovered.has(conversationId)) return undefined
            const tree = await tryOpenConversationTree({ conversationId, sessionId, store: projectionReader, writer })
            if (!tree) return undefined
            try { return await tree.getBranchTail() } finally { tree.dispose() }
          },
        })
      }
    } finally {
      tools.dispose()
      facts.dispose()
    }
  }

  return { claim, recover }
}

function unreadableRecoveryHistory(error: unknown): boolean {
  return (error instanceof CorruptEventRowError || error instanceof InvariantViolation) && !isStorageFailure(error)
}

async function hasOpenChatTurn(reader: AsyncEventStateReadSurface, sessionId: string, conversationId: string): Promise<boolean> {
  const latest = await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, ["chat.turn.started", "chat.turn.stopped"])
  const start = latest.toSorted((a, b) => b.position - a.position)[0]
  return start?.type === "chat.turn.started" && start.payload.conversationId === conversationId
}

/** A live host can be holding only deliberate parks or capacity waits.
 *  Control between attempts, a runnable sibling, and a started attempt
 *  not yet given its brief all still need a host. */
async function workflowNeedsHost(reader: AsyncEventStateReadSurface, workflowId: string): Promise<boolean> {
  const evidence = (await readWorkflowControls(reader, [workflowId])).get(workflowId)
  if (!evidence) {
    // The batch reader isolates both unavailable requests and corrupt
    // workflows. The strict read lets this claim distinguish the two.
    await readWorkflowControl(reader, workflowId)
    throw new Error(`Workflow ${workflowId} has no current control evidence`)
  }
  const { control, completed } = evidence
  if (completed || (control.status !== "executing" && control.status !== "ready")) return false
  const running = new Set(control.attempts.flatMap((attempt) =>
    attempt.state._tag === "running" && attempt.conversationId ? [attempt.conversationId] : []))
  if (!running.size || (admitsAnotherAttempt(control) && readyAttempt(control))) return true
  const members = (await workflowMembershipReader(reader).list(workflowId)).filter((member) => running.has(member.conversationId))
  const ids = members.map((member) => member.sessionId)
  // The handoff duty joins its member claims separately before dispatch.
  // Reading the current tails here must not settle every member in one task.
  const waits = new Set((await capacityContinuations(reader, ids)).map((wait) => continuationTargetId(wait.target)))
  const ends = await readPendingTurnEnds(reader, [...running])
  return members.some(({ sessionId, conversationId }) => {
    if (waits.has(sessionId)) return false
    const end = ends.get(conversationId)
    return end?.reason === "paused" ? end.pausedBy === "runtime" && !end.closed : end?.reason !== "crash" || end.recovery === true
  })
}

/** Whether a workflow agent's attempt settled before its owner died: its
 *  conversation then ends at its handoff, and a sweep would claim a finished
 *  attempt as an unexpected exit. */
async function isSettledMember(reader: AsyncEventStateReadSurface, workflowId: string, sessionId: string): Promise<boolean> {
  const settled = settledAttemptConversations(await loadQueueSnapshotFromReader(reader, workflowId))
  return (await workflowMembershipReader(reader).list(workflowId)).some((member) => member.sessionId === sessionId && settled.has(member.conversationId))
}

const OWED_KEY = "recovery"

/** The cause an earlier pass recorded. A cell this build cannot read is named
 *  in a warning and recovers as an unexpected exit, the cause every pass
 *  assumes when no person's interrupt is known. */
async function readOwedRecovery(reader: AsyncEventStateReadSurface, sessionId: string): Promise<OwedRecovery> {
  const payload = (await reader.readInFlight(sessionId, SESSION_RECOVERY_OWED_IN_FLIGHT_KIND)).find((row) => row.key === OWED_KEY)?.payload
  if (typeof payload === "object" && payload !== null && "cause" in payload) {
    if (payload.cause === "interrupted") return { sessionId, cause: "interrupted", ...("by" in payload && payload.by === "agent" ? { by: "agent" } : {}) }
    // A claim with no handoff only repairs history. This includes every
    // claim written before 2026-12-21.
    if (payload.cause === "crash" && !("handoffId" in payload)) return { sessionId, cause: "crash" }
    if (payload.cause === "crash" && "handoffId" in payload && typeof payload.handoffId === "string" && payload.handoffId) {
      return { sessionId, cause: "crash", handoffId: payload.handoffId }
    }
  }
  log.warn("owed recovery cell has a shape this build cannot read; the session recovers as an unexpected exit", { sessionId })
  return { sessionId, cause: "crash" }
}

/** A session left active may have been cut inside an episode, and the
 *  active time of that episode reached no record. The fold is bookkeeping:
 *  a failure is recorded and never degrades the session's recovery. */
async function recordCutEpisodeOf(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter, sessionId: string): Promise<void> {
  try {
    const cutMs = await recordCutEpisode(reader, writer, sessionId)
    if (cutMs > 0) log.info("cut episode folded into the session duration", { sessionId, cutMs })
  } catch (cause) {
    log.warn("cut episode could not be folded; the session keeps its recorded duration", { sessionId, error: errorMessage(cause) })
  }
}

/** Finishes each retained deletion that the pass claims. A deletion that
 *  cannot finish, because its cell does not read or its owner refuses a
 *  target, keeps its cell and is reported once as degraded. It never stops
 *  the project's open or another deletion (ARCH-SUBSTRATE-013). One deletion can finish
 *  only after another: a parent's admitted edge to a child that was unlinked
 *  is complete once the child's own deletion ends. So the pass tries the
 *  refused deletions again while a round still finishes one, and the order of
 *  the cells does not matter. */
async function recoverRetainedDeletions(input: {
  readonly directories: ProjectDirectories
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly manager: SessionManager
  readonly claimed: (sessionIds: readonly string[]) => Promise<string[]>
}): Promise<{ sessionId: string; error: string }[]> {
  const { reader, manager } = input
  let pending = await input.claimed(await reader.sessionsWithInFlight(CHILD_SESSION_DELETION_IN_FLIGHT_KIND))
  const refused = new Map<string, string>()
  while (pending.length > 0) {
    const retry: string[] = []
    for (const rootSessionId of pending) {
      try {
        const rows = await reader.readInFlight(rootSessionId, CHILD_SESSION_DELETION_IN_FLIGHT_KIND)
        if (rows.length > 1) throw new Error(`Session ${rootSessionId} has multiple recursive deletion operations`)
        const row = rows.at(0)
        // Another deletion of this pass already deleted the root with its cell.
        if (row) {
          await executeChildSessionDeletionPlan({
            projectRoot: input.directories.projectRoot,
            reader,
            projectionReader: reader,
            writer: input.writer,
            read: manager.read,
            finalizeDeletionTarget: manager.finalizeDeletionTarget,
          }, childSessionDeletionPlan(decodeRetainedChildSessionDeletion(row.payload, rootSessionId)))
        }
        refused.delete(rootSessionId)
      } catch (cause) {
        refused.set(rootSessionId, errorMessage(cause))
        retry.push(rootSessionId)
      }
    }
    if (retry.length === pending.length) break
    pending = retry
  }
  for (const [sessionId, error] of refused) {
    log.warn("retained session deletion degraded; its operation is kept and the project opens", { sessionId, error })
  }
  return [...refused].map(([sessionId, error]) => ({ sessionId, error }))
}

/** Settles the child runs a process that is gone left open. A child whose
 *  session is inactive, whose owner is proven gone, and whose latest run was created
 *  and never settled or authorized to continue is not running: a run starts
 *  in the same append that activates its session, so an inactive session with
 *  an open run is a record an earlier process never closed. The pass records
 *  it interrupted by the restart, which makes it resumable (ARCH-SESSIONS-018), through
 *  the history recovery a session's own load runs. It runs on the deferred
 *  stale-session pass after readiness, never on the startup path. One targeted
 *  child-history read finds open runs, then one aggregate metadata read confirms
 *  each candidate. Returns how many runs it settled. */
async function recoverOrphanedChildRuns(input: ProjectRecoveryPorts & {
  readonly manager: Pick<SessionManager, "read">
  readonly dbFile: string
}): Promise<number> {
  const { reader: projectionReader, writer, directories } = input
  const history = installedChildSessionHistory()
  const candidates = history.openRunCandidates(input.dbFile)
  const histories = new Map<string, readonly StoredFact[]>()
  // Page the candidate ids as well as their facts to bound SQLite bindings.
  for (let offset = 0; offset < candidates.length; offset += 128) {
    const aggregateIds = candidates.slice(offset, offset + 128).map((sessionId) => `session:${sessionId}`)
    const events = await readCapturedFacts(projectionReader, { aggregateIds, types: history.factTypes })
    for (const [sessionId, facts] of Map.groupBy(events, (fact) => fact.sessionId)) histories.set(sessionId, facts)
  }
  // One session whose run history this build cannot read keeps its run open
  // and does not stop the pass for the others.
  const unreadable: SessionHistoryFailure[] = []
  let settled = 0
  for (const [sessionId, sessionEvents] of histories) {
    try {
      if (history.loadRuns(sessionEvents).at(-1)?.status !== "created") continue
    } catch (error) {
      if (!isSessionHistoryFailure(error)) throw error
      unreadable.push({ sessionId, error, facts: sessionEvents })
      continue
    }
    const session = await input.manager.read(sessionId)
    if (session?.kind !== "subagent" || session.lifecycleState !== "inactive") continue
    if (!isSessionOwnerGone(sessionId, directories.projectRoot) || await readPlannedSessionContinuationAsync(projectionReader, sessionId)) continue
    try {
      await recoverSessionHistory({ sessionId, reader: projectionReader, projectionReader, writer, projectRoot: directories.projectRoot, fallbackConversationId: session.conversationId })
      settled += 1
      log.info("orphaned child run settled as interrupted", { sessionId })
    } catch (cause) {
      log.warn("orphaned child run could not be settled; it stays open and blocks nothing", { sessionId, error: errorMessage(cause) })
    }
  }
  // Every launch's pass meets the same unreadable histories again, so they
  // record as one summary that counts the passes.
  recordRecurringCondition({
    projectRoot: directories.projectRoot,
    condition: "orphaned-child-runs",
    message: "recover orphaned child run failed",
    clearedMessage: "recover orphaned child run failures cleared",
    log,
    report: summarizeSessionHistoryFailures(unreadable),
  })
  return settled
}
