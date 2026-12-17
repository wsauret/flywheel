import { readDisplaySeed } from "../../../session/conversation/transcript/branch-history-builder.js"
import { tryOpenConversationTree } from "../../../session/conversation/tree/conversation-tree-handle.js"
import { historyCorrected } from "../../../session/conversation/tree/conversation-history-correction-pass.js"
import { abandonedExchangeResults } from "../../../session/conversation/tree/conversation-history-correction.js"
import { readReplyWaits } from "../../../session/conversation/reply-wait-cells.js"
import { recoverFinalizedToolResultCheckpoints } from "../../../agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { hasUnfinishedExecutions, restoreRecordedReplies, type DeferredRecovery } from "../../../session/history/tool-exchange-recovery.js"
import { recoverSessionHistory } from "../../../module-contract/module-catalog.js"
import { recoverQuestions, type ExchangeOwner } from "../../../session/history/agent-input-reconciliation.js"
import { isSessionOwnedBy, isSessionOwnerGone } from "../../../session/pid-lock.js"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../session/persistence/tool-execution-store.js"
import { createToolExecutionProjection } from "../../../session/runtime-facts/tool-execution-projection.js"
import { createSessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { recordedExecutionCwd } from "../../../session/metadata/session-execution-directory.js"
import type { ChatSessionView } from "../../projections/session-view.js"
import { turnInFlight } from "../../../session-store/activity.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { isInvocationBoundaryId } from "../../../session/conversation/transcript/invocation-boundary.js"
import { reactivationShellOptions } from "./reactivation-shell-options.js"
import type { SessionRuntimeActorContext } from "./session-runtime-actor-types.js"

const log = Log.create({ service: "session-reactivation" })

type ReactivationDeps = Pick<SessionRuntimeActorContext, "sessionStore" | "projectionReader" | "eventWriter" | "sessionViewLoader" | "directories" | "sessionOwnerPid" | "transcriptCache" | "reconcileChildSessionCompletions"> & {
  readonly manager: SessionRuntimeActorContext["manager"] & Partial<DeferredRecovery>
}
type DisplaySeedDeps = Pick<SessionRuntimeActorContext, "projectionReader"> & {
  readonly transcriptCache: Pick<SessionRuntimeActorContext["transcriptCache"], "read">
}
type OpenDisplayDeps = DisplaySeedDeps & Pick<SessionRuntimeActorContext, "sessionStore" | "manager"> & {
  readonly directories: Pick<SessionRuntimeActorContext["directories"], "projectRoot">
}
type DisplaySeed = Awaited<ReturnType<typeof readBoundedChatDisplaySeed>>
type RefreshOptions = { readonly keep: "turnInFlight" | "runningTurn" }

// The last refresh of each open chat, per session store, until it settles.
const refreshChains = new WeakMap<OpenDisplayDeps["sessionStore"], Map<string, Promise<void>>>()

export type DurableChatActivation =
  | { readonly status: "already-active" | "unavailable" }
  | { readonly status: "opened"; readonly completedLeaf: boolean; readonly protectedPending: boolean }

/** Load a durable chat's view and open its shell with a bounded display tail.
 *  Callers serialize this (the actor mailbox), so the has-check is authoritative
 *  against concurrent activations. An activation that meets a damaged page of
 *  a saved fold runs again over the facts, as a reopen would: it opens the
 *  shell only after its last read. */
export function activateDurableChat(deps: ReactivationDeps, sessionId: string): Promise<DurableChatActivation> {
  return recoverProjectionPages(() => activateOnce(deps, sessionId))
}

async function activateOnce(deps: ReactivationDeps, sessionId: string): Promise<DurableChatActivation> {
  // A resident chat is already reconciled: every child-finish path sweeps a
  // resident parent itself, so a reattach or tab switch pays no sweep.
  if (deps.sessionStore.has(sessionId)) return { status: "already-active" }
  const start = performance.now()
  // The Worker settles a claimed cut before this guard. A child sweep or
  // display seeded before that cut would read another version of the turn.
  await deps.projectionReader.aggregateSeq(`session:${sessionId}`)
  const exchangeOwner = chatExchangeOwner(deps, sessionId)
  // The completion sweep and the repair below read the same calls through
  // this one projection, so a reopen folds the chat's tool history once even
  // when other sessions churn the registry's tool-execution family between them.
  const parentTools = createToolExecutionProjection(deps.projectionReader, sessionId)
  const childWorkflows = exchangeOwner === "live" ? undefined : await deps.reconcileChildSessionCompletions(sessionId, { parentTools })
  const reconciliationDurationMs = durationMs(start)
  const view = await deps.sessionViewLoader.load(sessionId)
  if (!view || view.kind !== "chat") return { status: "unavailable" }
  const executionCwd = recordedExecutionCwd(await deps.manager.read(sessionId), deps.directories.projectRoot)
  const treeOptions = {
    conversationId: view.conversationId,
    sessionId: view.id,
    store: deps.projectionReader,
    writer: deps.eventWriter,
    projectRoot: deps.directories.projectRoot,
  }
  const protectedToolUseIds = new Set(childWorkflows?.linkedNonterminalWorkflowToolUseIds)
  const tree = await tryOpenConversationTree(treeOptions)
  let completedLeaf = false
  let protectedPending = false
  try {
    if (tree) {
      if (exchangeOwner !== "live") await recoverFinalizedToolResultCheckpoints({ ...treeOptions, tree })
      const executions = await parentTools.replay()
      await tree.getState()
      const gaps = abandonedExchangeResults(tree.lastExchange())
      const pending = hasUnfinishedExecutions(executions)
      const dirty = gaps.length > 0 || pending
      const defer = deps.manager.deferRecovery
      if (exchangeOwner !== "live" && dirty && !defer) {
        // A local session composition has no state Worker to take a claim.
        await historyCorrected(deps.projectionReader, view.conversationId, sessionId)
        const openReplyWaits = new Set((await readReplyWaits(deps.projectionReader, sessionId)).map((wait) => wait.toolUseId))
        await restoreRecordedReplies({ ...treeOptions, tree, executions, protectedToolUseIds, openReplyWaits })
      }
      const interaction = await recoverQuestions({ ...treeOptions, protectedToolUseIds, exchangeOwner: defer && exchangeOwner === "gone" ? "idle" : exchangeOwner }, tree)
      completedLeaf = interaction.completedLeaf
      protectedPending = interaction.protectedPending
      for (const id of interaction.protectedToolUseIds) protectedToolUseIds.add(id)
      if (exchangeOwner !== "live" && dirty && defer) {
        await defer(sessionId, view.conversationId, exchangeOwner)
      } else if (exchangeOwner === "gone" && chatExchangeOwner(deps, sessionId) === "gone") {
        if (dirty && !protectedPending) await tree.recordInterruptedTurn("crash", { ownerDead: gaps.length > 0, protectedToolUseIds })
        await recoverSessionHistory({
          ...treeOptions, reader: deps.projectionReader, projectionReader: deps.projectionReader,
          fallbackConversationId: view.conversationId, protectedToolUseIds,
        })
        if (pending) {
          const tools = createSessionToolExecutionStore({ sessionId, projectionReader: deps.projectionReader, projection: parentTools })
          const facts = createSessionFactWriter({ sessionId, writer: deps.eventWriter })
          try { await repairInterruptedToolExecutions(tools, facts, protectedToolUseIds) }
          finally { tools.dispose(); facts.dispose() }
        }
      }
    }
  } finally { tree?.dispose() }
  const transcriptStart = performance.now()
  const seed = await readBoundedChatDisplaySeed(deps, view, executionCwd)
  deps.sessionStore.openSessionRuntime(reactivationShellOptions(
    view,
    [],
    seed.blockCount,
    seed.visibleMessageCountPrefix + seed.visibleMessageCountSuffix,
  ))
  replaceDisplaySeed(deps, sessionId, seed)
  log.info("session activated", {
    sessionId,
    conversationId: view.conversationId,
    blocks: seed.tail.length,
    durationMs: durationMs(start),
    reconciliationDurationMs,
    workflowAggregateReads: childWorkflows?.workflowAggregateReads ?? 0,
    transcriptBuildDurationMs: durationMs(transcriptStart),
  })
  return { status: "opened", completedLeaf, protectedPending }
}

/** Who owns the open tool exchange of a chat's conversation, as this
 *  process knows it (ARCH-SESSIONS-054). A resident chat is this process's:
 *  its turn owns the exchange while it runs or waits on a question or on
 *  background work. A chat that is not resident runs no turn here, so the
 *  owner record decides: a record that names the process whose session
 *  manager writes this runtime's records is this runtime's own. */
export function chatExchangeOwner(deps: Pick<SessionRuntimeActorContext, "sessionStore" | "directories" | "sessionOwnerPid">, sessionId: string): ExchangeOwner {
  const entry = deps.sessionStore.get(sessionId)
  if (entry) return entry.runner !== null && turnInFlight(entry) ? "live" : "idle"
  if (isSessionOwnerGone(sessionId, deps.directories.projectRoot)) return "gone"
  return isSessionOwnedBy(sessionId, deps.directories.projectRoot, deps.sessionOwnerPid) ? "idle" : "live"
}

/** Puts `seed` in place of the open chat's display in the store. */
export function replaceDisplaySeed(deps: Pick<SessionRuntimeActorContext, "sessionStore">, sessionId: string, seed: DisplaySeed): void {
  deps.sessionStore.replaceChatDisplaySeed(sessionId, seed.tail, seed.blockCount, seed.visibleMessageCountPrefix, seed.visibleMessageCountSuffix, seed.watchCommands)
}

/** The bounded durable display tail of an open chat, read in its execution directory. */
export function readOpenChatDisplaySeed(deps: OpenDisplayDeps, sessionId: string, conversationId: string): Promise<DisplaySeed> {
  return recoverProjectionPages(async () => {
    const executionCwd = recordedExecutionCwd(await deps.manager.read(sessionId), deps.directories.projectRoot)
    return readBoundedChatDisplaySeed(deps, { id: sessionId, conversationId }, executionCwd)
  })
}

/** Puts the bounded durable display tail in place of the open chat's display,
 *  in the store and in its runner's block list. The display falls behind the
 *  log when work commits without its runner, such as a child completion that
 *  a reconciliation settles. The queued rows of the display stay after the
 *  new tail.
 *
 *  With `keep`, a runner whose turn holds a display ahead of the log keeps
 *  it: text that streamed and tools that run reach the log only at the
 *  turn's own commits, and the replacement would drop them for good.
 *  - `turnInFlight`: the turn runs, or it is parked on a question or on
 *    background work. A caller that can come at any moment uses it, because
 *    a turn reports its park before its last commit lands.
 *  - `runningTurn`: the turn runs, or it waits on a question. A caller that
 *    follows a commit of the runner's own writer uses it: that writer commits
 *    after the turn's output, so a turn parked on background work shows
 *    nothing the log lacks, and its display takes the new record.
 *  The check runs in the synchronous frame that replaces the display, after
 *  the read, so a turn that starts during the read also keeps its display.
 *
 *  Refreshes of one chat run in order: each reads only after the previous
 *  one wrote, so the last write comes from the latest read. The release of
 *  a question refreshes outside the actor mailbox, so it can overlap a
 *  refresh that the mailbox runs. A failed refresh rejects its own call
 *  only. */
export function refreshOpenChatDisplay(deps: OpenDisplayDeps, sessionId: string, options?: RefreshOptions): Promise<void> {
  let chains = refreshChains.get(deps.sessionStore)
  if (!chains) refreshChains.set(deps.sessionStore, chains = new Map())
  const previous = chains.get(sessionId)
  const refresh = previous ? previous.then(() => refreshOnce(deps, sessionId, options)) : refreshOnce(deps, sessionId, options)
  const settled = refresh.then(() => {}, () => {})
  chains.set(sessionId, settled)
  void settled.then(() => { if (chains.get(sessionId) === settled) chains.delete(sessionId) })
  return refresh
}

async function refreshOnce(deps: OpenDisplayDeps, sessionId: string, options: RefreshOptions | undefined): Promise<void> {
  const entry = deps.sessionStore.get(sessionId)
  if (entry?.kind !== "chat") return
  const refreshed = await readOpenChatDisplaySeed(deps, sessionId, entry.conversationId)
  const current = deps.sessionStore.get(sessionId)
  if (current?.kind !== "chat") return
  if (options) {
    const runs = current.runnerState === "streaming" || current.runnerState === "awaiting_user"
    const kept = current.runner !== null && (options.keep === "turnInFlight" ? turnInFlight(current) : runs)
    log.debug("open display refresh", { sessionId, keep: options.keep, runner: current.runner !== null, runnerState: current.runnerState, waitingOnBackgroundWork: current.waitingOnBackgroundWork, refreshed: !kept })
    if (kept) return
  }
  // A queued row shows input that waits in its cell until its commit gives
  // the tail a row under the same id, so the tail does not hold it. It stays
  // after the tail: without it the display loses the message, the commit
  // has no row to mark sent, and a recall has no row to take back. The
  // divider of a queued invocation stays with it: it has the id that its
  // commit gives it, and it follows every block that the tail holds. A
  // stored divider that left the tail comes before such a block.
  const blocks = current.outputBlocks()
  const stored = new Set(refreshed.tail.map(blockIdentity))
  const lastStored = blocks.findLastIndex((block) => stored.has(blockIdentity(block)))
  const queued = blocks.filter((block, index) => !stored.has(blockIdentity(block))
    && ((block.kind === "userMessage" && block.pending) || (block.kind === "divider" && index > lastStored && isInvocationBoundaryId(block.id))))
  const seed = queued.length === 0 ? refreshed : { ...refreshed, tail: [...refreshed.tail, ...queued], blockCount: refreshed.blockCount + queued.length }
  current.runner?.seedDisplayBlocks(seed.tail, seed.blockCount - seed.tail.length, seed.watchCommands)
  replaceDisplaySeed(deps, sessionId, seed)
}

/** Read the bounded display tail from durable projections without repairing or
 * appending any durable state. */
async function readBoundedChatDisplaySeed(
  deps: DisplaySeedDeps,
  view: Pick<ChatSessionView, "id" | "conversationId">,
  executionCwd: string,
) {
  const history = await deps.transcriptCache.read(view.id, view.conversationId, executionCwd)
  return readDisplaySeed(history)
}
