import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { CorruptEventRowError, isSessionHistoryFailure, readCapturedFacts, type AsyncEventStateReadSurface, type AsyncEventWriter, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { authDir, resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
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
import { historyCorrected } from "../../../session/conversation/tree/conversation-history-correction-pass.js"
import { abandonedExchangeResults } from "../../../session/conversation/tree/conversation-history-correction.js"
import { createToolExecutionProjection } from "../../../session/runtime-facts/tool-execution-projection.js"
import { FILE_MUTATION_IN_FLIGHT_KIND } from "../../../session/file-mutations/file-mutation-fact-writers.js"
import { loadSessionPendingFileMutations, reconcilePendingFileMutations } from "../../../session/file-mutations/file-mutation-recovery.js"
import { recoverFinalizedToolResultCheckpoints } from "../../../agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND } from "../../../session/history/finalized-tool-result-checkpoint-schema.js"
import { createSessionManager, type SessionManager } from "../../../session/manager.js"
import { isSessionOwnedBy, isSessionOwnerGone, sessionOwnerAbsence } from "../../../session/pid-lock.js"
import { lostWork } from "../../../session/control/background-work/background-scripts.js"
import { commandCompletionText } from "../../../session/control/background-work/background-work-notifications.js"
import { holdNoticedEnd } from "../../../agent-runtime/background-execution/noticed-end.js"
import type { DurableSessionCatalogRow } from "../../../session/metadata/catalog/session-catalog-types.js"
import { workflowMembershipReader } from "../../../session/metadata/workflow-membership.js"
import { createSessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../session/persistence/tool-execution-store.js"
import { reconcileChildSessionCompletions } from "../../../session/control/children/child-session-reconciliation.js"
import { recordCutEpisode } from "../../../session-store/duration.js"
import { closeOwedWork, interruptOwedWork, awaitsContinuation } from "../../../session/control/owed-work.js"
import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import { readCapacityWait } from "../../../session/control/capacity-wait-cell.js"
import { dropHostedWorkflow, HOSTED_WORKFLOW_IN_FLIGHT_KIND, isHostedWorkflow } from "../../../session/control/hosted-workflow-cell.js"
import { convertContinuationRows } from "../../../session/history/continuation-row-conversion.js"
import { readOwesContinuation } from "../../../session/control/chat-session-run-evidence.js"
import {
  CHILD_SESSION_DELETION_IN_FLIGHT_KIND,
  decodeRetainedChildSessionDeletion,
  executeChildSessionDeletionPlan,
} from "../../../session/control/children/child-session-deletion.js"
import type { WorkflowView } from "../../../../workflows/view/types.js"
import { loadQueueSnapshotFromReader } from "../../../../workflows/vm/recovery/workflow-view.js"
import { liveWorkflowConversations } from "../../../../workflows/view/live-conversations.js"
import { boundedEvidenceReader } from "../../../session/history/bounded-evidence.js"
import { createSessionRecoveryGate, settlingGuardReads, type OwedRecovery, type SessionRecoveryGate } from "./session-recovery-gate.js"
import { createProjectStateSessionsService } from "../project-state-sessions.js"
import { recoverChatTurnStop } from "../../../session/control/chat-turn-stops.js"
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"

const log = Log.create({ service: "project-state-recovery" })

/** A repair that a build before 2026-12-21 claimed and did not finish. Such a
 *  build paused the session as it claimed it, so the cell is what still names
 *  the session. Its repair continues nothing.
 *  Compatibility: last written by v0.1.7. */
const EARLIER_CLAIM_IN_FLIGHT_KIND = "session.recovery_owed"
const EARLIER_CLAIM_KEY = "recovery"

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

/** The project's directories and the store that recovery reads and writes. */
interface ProjectRecoveryPorts {
  readonly directories: ProjectDirectories
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}

/** The state Worker's one projection reader over its store. It bounds
 *  unreadable rows once, and each of its sequence reads settles
 *  the session it names first (see settlingGuardReads). The projection
 *  registry holds folds by reader identity, so every owner in the Worker must
 *  read through this one object: a second wrapper over the same store folds
 *  the same history again from its start, and holds a second copy of it. */
function projectStateReadSurface(gate: Pick<SessionRecoveryGate, "settle">) {
  return (reader: AsyncEventStateReadSurface): AsyncEventStateReadSurface => settlingGuardReads(boundedEvidenceReader(reader), gate)
}

type ProjectStateOwners = ReturnType<typeof createProjectStateOwners>

interface ProjectStateStartup {
  readonly directories: ProjectDirectories
  readonly executionCwd: string
  readonly dbFile?: string
  /** The store is a copy that opens in another folder next. A recovery then
   *  repairs conversations only: file changes and usage that were not settled
   *  stay for that open, which has the files and accounts that they name. */
  readonly keepsOperations?: true
}

/** The state Worker's whole session composition, in the two steps its store
 *  runtime forces. `readSurface` builds the store's one projection reader,
 *  which the runtime constructs; `compose` then builds the owners over the reader
 *  and writer that the runtime hands back, with the recovery gate they share.
 *  The gate's reads settle only sessions that `owe` named, and those come from
 *  a claim, so no recovery runs before `compose`. */
export function projectStateComposition(input: ProjectStateStartup) {
  let owners: ProjectStateOwners | undefined
  const gate = createSessionRecoveryGate(async (owed) => {
    if (!owners) throw new Error(`session ${owed.sessionId} owes recovery before the project state owners exist`)
    await owners.recover(owed)
  })
  return {
    readSurface: projectStateReadSurface(gate),
    compose(projectionReader: AsyncEventStateReadSurface, writer: AsyncEventWriter): ProjectStateOwners & { readonly gate: SessionRecoveryGate } {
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
  const manager = createSessionManager({ projectRoot: directories.projectRoot, stateDir: directories.stateDir, executionCwd: input.executionCwd, projectionReader: reader, writer })
  const owedWork = { reader, writer, manager, settle: input.gate.settle }
  const sessions = createProjectStateSessionsService(manager, {
    deferRecovery: (sessionId, onUse) => input.gate.owe([{ sessionId, onUse }]),
    withoutRepair: input.gate.withoutRepair,
    recoverOrphanedRuns: () => recoverOrphanedChildRuns({ directories, reader, writer, manager, dbFile: input.dbFile ?? resolveEventStoreDbFile(directories.stateDir) }),
    // The account asks these while no executor holds the project, so this
    // Worker's writer is the conversation's one writer, and nothing
    // continues the work meanwhile.
    interruptOwed: (id, attemptIds) => interruptOwedWork({ ...owedWork, id, by: "person", ...(attemptIds === undefined ? {} : { attemptIds }) }),
    closeOwed: (id) => closeOwedWork({ ...owedWork, lanes: createKeyedLanes() }, id),
    content: reader,
  })
  return { manager, sessions, ...createProjectRecovery({ ...input, reader, manager }) }
}

/** Recovery of the work that an exit left, in two halves. `claim` lists it
 *  without reading any history and without a write: every session left active,
 *  and every session or workflow run that holds an in-flight cell another
 *  process must finish. `recover` repairs one of them, and only then lets it
 *  rest: work that the runtime owes its continuation keeps the state that owes
 *  it, a session becomes inactive, and a run loses its hosted cell. So a crash
 *  at any point leaves everything unrepaired listed. The state Worker claims
 *  before it serves and after each executor ends, and `recover` runs for each
 *  owed session before that session's next write and in the background after
 *  clients connect (ARCH-SUBSTRATE-032). Every other session recovers lazily
 *  at its own load, so a project with a long history reopens in the time its
 *  cut sessions take. Domain owners publish recovery evidence without invoking
 *  tools. Indeterminate file mutations settle without attribution and retire
 *  their cells. A session whose history this release cannot read is reported and left
 *  paused; it never holds the project, a sibling session, or a later append
 *  (ARCH-SUBSTRATE-013). */
function createProjectRecovery(input: ProjectRecoveryPorts & ProjectStateStartup & {
  readonly manager: ReturnType<typeof createSessionManager>
  readonly gate: SessionRecoveryGate
}) {
  const { reader: projectionReader, writer, manager, directories } = input
  const runReader = workflowRunReader(projectionReader)
  const sweepChildren = (parentSessionId: string) => reconcileChildSessionCompletions({
    parentSessionId, reader: projectionReader, projectionReader, writer,
  })

  /** Why nothing serves the session any more. The project has one state
   *  Worker, so before a claim is repaired, a record of this process names a
   *  service generation that ended. Another process, such as a one-shot run,
   *  keeps its own sessions. */
  const recoveryProof = (sessionId: string, requireGone: boolean) =>
    sessionOwnerAbsence(sessionId, directories.stateDir)
    ?? (!requireGone && isSessionOwnedBy(sessionId, directories.stateDir, process.pid) ? "previous-generation" : undefined)
  const unserved = (sessionId: string): boolean => recoveryProof(sessionId, false) !== undefined

  /** `continues` says that an account service served the project until the
   *  exit. A one-shot run's exit continues nothing. */
  async function claim(continues: boolean): Promise<{ readonly owed: readonly OwedRecovery[]; readonly degraded: readonly { readonly sessionId: string; readonly error: string }[] }> {
    const degraded = await recoverRetainedDeletions({ ...input, claimed: (sessionIds) => sessionIds.filter(unserved) })
    const [active, earlierClaims, ...inFlight] = await Promise.all([
      manager.listActive(),
      projectionReader.sessionsWithInFlight(EARLIER_CLAIM_IN_FLIGHT_KIND),
      ...[HOSTED_WORKFLOW_IN_FLIGHT_KIND, USAGE_SETTLEMENT_IN_FLIGHT_KIND, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, FILE_MUTATION_IN_FLIGHT_KIND]
        .map((kind) => projectionReader.sessionsWithInFlight(kind)),
    ])
    const earlier = new Set(earlierClaims)
    const owed = [...new Set([...active.sessions.map(({ id }) => id), ...inFlight.flat(), ...earlier])].filter(unserved)
      .map((sessionId): OwedRecovery => ({ sessionId, ...(earlier.has(sessionId) ? { earlierClaim: true } : continues ? { continues } : {}) }))
    log.info("project recovery claimed", { owed: owed.length, continues, degraded: degraded.length })
    return { owed, degraded }
  }

  /** Repairs one owed session and lets it rest unless the runtime continues
   *  it. Returns the error that degraded it, or null. */
  async function recover({ sessionId, continues, earlierClaim, onUse }: OwedRecovery): Promise<string | null> {
    const startedAt = performance.now()
    const workflow = (await runReader.read(sessionId)) ?? undefined
    const owner = workflow ? { kind: "workflow" as const, workflowId: sessionId } : { kind: "session" as const, sessionId }
    const row = workflow ? undefined : (await manager.listForIds([sessionId])).sessions[0]
    // Every write of this service waits for the repair, so only another
    // process can have taken the session since its claim.
    if (!workflow && recoveryProof(sessionId, onUse === "gone") === undefined) {
      log.info("session recovery left to a new owner", { sessionId })
      return null
    }
    const cut = !onUse && row?.lifecycleState === "active"
    const pendingDeletion = cut && await manager.isPendingDeletion(sessionId)
    if (cut) await recordCutEpisodeOf(projectionReader, writer, sessionId)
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
      if (!input.keepsOperations) {
        await recoverSessionUsageSettlements(usage, createSessionUsageSettlement(usage))
        const pendingFiles = await loadSessionPendingFileMutations(projectionReader, sessionId)
        errors.push(...pendingFiles.unreadableCells.map((cell) => new Error(`File mutation ${cell.key}: ${cell.reason}`)))
        const reconcileErrors = await reconcilePendingFileMutations({ sessionId, store: projectionReader, writer, initial: pendingFiles })
        for (const error of reconcileErrors) if (isStorageFailure(error)) throw error
        errors.push(...reconcileErrors)
      }
      if (!workflow) {
        const recovery = continues && !onUse && !pendingDeletion && errors.length === 0 && row ? await continuedWork(row) : undefined
        // A damaged page of a saved fold repeats the conversation repairs
        // over the facts; each repair reads what an earlier one committed.
        await recoverProjectionPages(() => recoverSessionConversations(sessionId, { row, onUse, cut, recovery }))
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
    if (workflow) await restWorkflow(sessionId)
    // Work that the runtime continues stays active, and this service owns it now.
    else if (cut) await manager.updateLifecycleState(sessionId, !pendingDeletion && await awaitsContinuation(projectionReader, sessionId) ? "active" : "inactive")
    if (earlierClaim) await retireEarlierClaim(sessionId)
    log.info("owed session recovered", { sessionId, degraded: errors.length > 0, durationMs: Math.round(performance.now() - startedAt) })
    if (errors.length === 0) return null
    const error = errors.map(errorMessage).join("; ")
    log.warn("session recovery degraded; the session stays paused and its bytes are untouched", { sessionId, error })
    return error
  }

  /** A released claim is retired only after its repair. An unknown cell
   *  stays intact. Compatibility: last written by v0.1.7. */
  async function retireEarlierClaim(sessionId: string): Promise<void> {
    const rows = await projectionReader.readInFlight(sessionId, EARLIER_CLAIM_IN_FLIGHT_KIND)
    for (const { key, payload } of rows) {
      if (key === EARLIER_CLAIM_KEY && (payload.cause === "crash" || payload.cause === "interrupted")) {
        await writer.dropInFlight(sessionId, EARLIER_CLAIM_IN_FLIGHT_KIND, key)
        log.info("an earlier session recovery claim was retired", { sessionId })
      } else {
        log.warn("a session recovery claim has a shape this release cannot retire; it is left in place", { sessionId })
      }
    }
  }

  /** Lets a run rest that no runtime continues. The state of its agents says
   *  whether one does, so their repairs come first. */
  async function restWorkflow(workflowId: string): Promise<void> {
    if (!await isHostedWorkflow(projectionReader, workflowId)) return
    await input.gate.settle((await workflowMembershipReader(projectionReader).list(workflowId)).map(({ sessionId }) => sessionId))
    if (!await awaitsContinuation(projectionReader, workflowId)) await dropHostedWorkflow(writer, workflowId)
  }

  /** Whether the exit cut work of the session that the next start continues.
   *  An active session alone does not say so: a tab may be idle, or its last
   *  turn may have failed. The newest turn start of a chat, the open run of a
   *  child, and the hosted run of a workflow's agent do. A capacity wait
   *  continues at its own time instead. */
  async function continuedWork(row: DurableSessionCatalogRow): Promise<"session" | "workflow-agent" | undefined> {
    const { id: sessionId, conversationId } = row
    if (row.degraded || row.lifecycleState !== "active" || await readCapacityWait(projectionReader, sessionId) !== undefined) return undefined
    if (row.kind === "workflow-agent") return await isHostedWorkflow(projectionReader, row.workflowMembership.workflowId) ? "workflow-agent" : undefined
    if (row.kind === "subagent") {
      const run = (await installedChildSessionHistory().readRuns(projectionReader, sessionId)).at(-1)
      return run?.status === "created" && run.childSessionId === sessionId && run.conversationId === conversationId ? "session" : undefined
    }
    return conversationId !== undefined && await hasOpenChatTurn(projectionReader, sessionId, conversationId) ? "session" : undefined
  }

  async function recoverSessionConversations(sessionId: string, { row, onUse, cut, recovery }: {
    readonly row: DurableSessionCatalogRow | undefined
    readonly onUse: OwedRecovery["onUse"]
    /** The exit found the session active. */
    readonly cut: boolean
    readonly recovery: "session" | "workflow-agent" | undefined
  }): Promise<void> {
    const mayRecover = () => recoveryProof(sessionId, onUse === "gone") !== undefined
    const fallbackConversationId = row?.conversationId
    const owner = { kind: "session" as const, sessionId }
    const facts = createSessionFactWriter({ owner, writer })
    const projection = createToolExecutionProjection(projectionReader, sessionId)
    const tools = createSessionToolExecutionStore({ sessionId, projectionReader, projection })
    try {
      const conversationIds = onUse && fallbackConversationId ? new Set([fallbackConversationId]) : new Set((await readCapturedFacts(projectionReader, { sessionId, types: ["chat.tree.created"] })).map((event) =>
        parseProjectionFact(event, parseConversationTreeFact).payload.conversationId))
      for (const conversationId of conversationIds) await historyCorrected(projectionReader, conversationId, sessionId)
      // A workflow's launching call waits for its child, which can run on
      // after the parent's owner is gone, so its missing result is no crash.
      // Reconciliation names the calls whose child has not ended, as it does
      // when a chat runner starts, and the repair below leaves them waiting.
      // It also records the result of each call whose child has ended and
      // holds that child's notification. So the crash record below never
      // names the call as unfinished, and it restores the held notification
      // after itself, as it restores all queued input of a dead owner.
      const childWorkflows = await sweepChildren(sessionId)
      const settledMember = row?.kind === "workflow-agent" && await isSettledMember(projectionReader, row.workflowMembership.workflowId, sessionId)
      // The next start continues a wait that an earlier exit cut, with its
      // deadline. When none does, this exit held that wait last.
      const capacityWait = await readCapacityWait(projectionReader, sessionId)
      const continued = recovery !== undefined || capacityWait !== undefined
        || (cut && fallbackConversationId !== undefined && await readOwesContinuation(projectionReader, fallbackConversationId))
      const openReplyWaits = new Set((await readReplyWaits(projectionReader, sessionId)).map((wait) => wait.toolUseId))
      const protectedToolUseIds = new Set(childWorkflows.linkedNonterminalWorkflowToolUseIds)
      // A start without a stop tentatively admits continuation, but a saved
      // final answer may already have ended the turn. Inspect the repaired
      // tail unless the chat still owes a result from a wait or child.
      const stopMayBeOwed = row?.kind === "chat" && capacityWait === undefined && openReplyWaits.size === 0
      // Conversations whose unanswered turn recovery recorded; any other is held back.
      const recovered = new Set<string>()
      for (const conversationId of conversationIds) {
        const options = { conversationId, sessionId, store: projectionReader, writer, projectRoot: directories.projectRoot, stateDir: directories.stateDir }
        const tree = await tryOpenConversationTree(options)
        if (!tree) continue
        try {
          const proof = recoveryProof(sessionId, onUse === "gone")
          if (proof === undefined) return
          // Activation replaces the owner record before a host can report
          // lost commands. Hold their notices while the boot proof survives.
          const reboot = cut && proof === "another-boot" && conversationId === fallbackConversationId
          if (reboot) {
            for (const { meta, result, record } of await lostWork(projectionReader, sessionId, () => false, "reboot")) {
              await holdNoticedEnd(writer, options, { key: meta.notificationKey, text: commandCompletionText(meta, result) }, { record })
            }
          }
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
            await tree.recordInterruptedTurn({
              ...(reboot ? { reboot: executions } : {}),
              ownerDead: !onUse || hadExchange, cutsRestoredWait: !continued, holdsWait: (id) => openReplyWaits.has(id), protectedToolUseIds,
              ...(recovery !== undefined && conversationId === fallbackConversationId ? { recovery } : {}),
              waitingOnWork: recovery !== undefined && (openReplyWaits.size > 0 || [...executions.unfinished].some((id) => {
                const tool = executions.tools[id]
                return tool?.executionMode === "background" && tool.input?.watch !== true
              })),
            })
            recovered.add(conversationId)
          }
        } finally { tree.dispose() }
      }
      await recoverSessionHistory({ sessionId, reader: projectionReader, projectionReader, writer, projectRoot: directories.projectRoot, stateDir: directories.stateDir, mayRecover })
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

  /** The conversion of what an earlier build left, and then the claim, as the
   *  state Worker opens the store. */
  async function open(continues: boolean) {
    await convertContinuationRows({ reader: projectionReader, writer, manager, runs: runReader })
    return await claim(continues)
  }

  return { open, claim, recover }
}

function unreadableRecoveryHistory(error: unknown): boolean {
  return (error instanceof CorruptEventRowError || error instanceof InvariantViolation) && !isStorageFailure(error)
}

async function hasOpenChatTurn(reader: AsyncEventStateReadSurface, sessionId: string, conversationId: string): Promise<boolean> {
  const latest = await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, ["chat.turn.started", "chat.turn.stopped"])
  const start = latest.toSorted((a, b) => b.position - a.position)[0]
  return start?.type === "chat.turn.started" && start.payload.conversationId === conversationId
}

/** Whether a workflow agent's attempt settled before its owner died: its
 *  conversation then ends at its handoff, and a sweep would claim a finished
 *  attempt as an unexpected exit. */
async function isSettledMember(reader: AsyncEventStateReadSurface, workflowId: string, sessionId: string): Promise<boolean> {
  const settled = settledAttemptConversations(await loadQueueSnapshotFromReader(reader, workflowId))
  return (await workflowMembershipReader(reader).list(workflowId)).some((member) => member.sessionId === sessionId && settled.has(member.conversationId))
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
  readonly claimed: (sessionIds: readonly string[]) => readonly string[]
}): Promise<{ sessionId: string; error: string }[]> {
  const { reader, manager } = input
  let pending = input.claimed(await reader.sessionsWithInFlight(CHILD_SESSION_DELETION_IN_FLIGHT_KIND))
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
          }, decodeRetainedChildSessionDeletion(row.payload, rootSessionId))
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
 *  the history recovery a session's own load runs. It runs a while after the
 *  executor is ready, never on the startup path. One targeted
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
    if (!isSessionOwnerGone(sessionId, directories.stateDir) || await readCapacityWait(projectionReader, sessionId) !== undefined) continue
    try {
      await recoverSessionHistory({ sessionId, reader: projectionReader, projectionReader, writer, projectRoot: directories.projectRoot, stateDir: directories.stateDir })
      settled += 1
      log.info("orphaned child run settled as interrupted", { sessionId })
    } catch (cause) {
      log.warn("orphaned child run could not be settled; it stays open and blocks nothing", { sessionId, error: errorMessage(cause) })
    }
  }
  // Every launch's pass meets the same unreadable histories again, so they
  // record as one summary that counts the passes.
  recordRecurringCondition({
    stateDir: directories.stateDir,
    condition: "orphaned-child-runs",
    message: "recover orphaned child run failed",
    clearedMessage: "recover orphaned child run failures cleared",
    log,
    report: summarizeSessionHistoryFailures(unreadable),
  })
  return settled
}
