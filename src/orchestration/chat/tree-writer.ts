import { randomUUID } from "node:crypto"
import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import type { ConversationMessage } from "../../infra/providers/llm/conversation/conversation-message.js"
import { historyCorrected } from "../session/conversation/tree/conversation-history-correction-pass.js"
import { carriedTurnEndRecord, contextResetRecordId, isRuntimeInterruption, type TurnInterruption } from "../session/conversation/turn-end-record.js"
import { redactMessage } from "../session/conversation/redact-message.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../infra/substrate/store/event-store-types.js"
import type { ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import { chatInputContent, normalizeChatInput } from "../../infra/substrate/events/chat-input.js"
import type { MutationEvidence } from "../../infra/substrate/file-mutations/mutation-evidence.js"
import type { NoticedEnd } from "../session/control/background-work/background-work-types.js"
import { runInTaskSlices } from "../../infra/process/task-scheduling.js"
import type { RecallPort, RecallInput, RecallResult } from "../../protocol/transcript/conversation-recall.js"
import { buildSessionContextWork, type ConversationCapture } from "../session/conversation/tree/conversation-tree-context.js"
import type { CompactionEntry, ConversationEntry } from "../session/conversation/conversation-entry-types.js"
import { createConversationTree, persistDanglingToolResults, tryOpenConversationTree } from "../session/conversation/tree/conversation-tree-handle.js"
import { decodeQueuedUserInput, dropQueuedUserInput as dropQueuedInput, holdQueuedUserInput as holdQueuedInput, hydrateHeldAttachments, personMessageKey, QUEUED_USER_INPUT_IN_FLIGHT_KIND, type QueuedUserInputCell, type QueuedUserInputCommitResult } from "../session/conversation/queued-user-inputs.js"
import { conversationPersonMessage, type PersonMessageRecord } from "../session/control/messaging/person-message-ledger.js"
import { holdNoticedEnd } from "../agent-runtime/background-execution/noticed-end.js"
import { dropQueuedBackgroundNotification, holdQueuedBackgroundNotification, type HeldBackgroundNotification } from "../session/conversation/queued-background-notifications.js"
import { createConversationTreeWriter, type ConversationTreeWriter, type FinalizedCheckpointSwap } from "../session/conversation/tree/conversation-tree-writer.js"
import { createConversationTreeProjection, type ConversationTreeProjectionState } from "../session/conversation/conversation-projection.js"
import type { ContextOpening, ConversationTree } from "../session/conversation/tree/conversation-tree.js"
import { createConversationMessageEntry } from "../session/conversation/tree/conversation-message-entry.js"
import type { RecordCompaction } from "../agent-runtime/agent-loop-types.js"
import { recoverFinalizedToolResultCheckpoints } from "../agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { noteBackgroundNotificationHeld } from "../session/control/messaging/reply-waits.js"
import { capacityWaitRetirement } from "../session/control/capacity-wait-cell.js"
import { readQuestionMayWait } from "../session/control/chat-session-run-evidence.js"
import type { HeldMessage } from "./turn-mailbox.js"
import type { ChatTurnStartedFact } from "../session/persistence/chat-turn-stop-facts.js"
import { prepareSessionFactAppend } from "../session/persistence/session-fact-writer.js"

interface AssignmentStart {
  readonly start: ChatTurnStartedFact
  stillAdmitted(): boolean
}

interface ConversationTreeWriterDeps {
  conversationId: string
  sessionId: string
  /** The workflow whose agent this conversation is: its commits also retire
   *  the cells in which the workflow held their messages. */
  workflowId?: string
  projectRoot: string
  stateDir: ProjectStateDir
  store: AsyncEventStateReadSurface
  projectionReader: AsyncEventStateReadSurface
  writer: AsyncEventWriter
  /** Only a root chat's conversation recalls its history (PI-AGENT-145). */
  recall?: RecallPort
  /** Called once the commit of a result that moves the chat is durable (`movedExecutionCwd`), with the directory
   *  of the move before it, if any. */
  onExecutionDirectoryMoved?: (directory: string, previous: string | undefined) => void
  /** A member's input owner commits its cells after seeding the canonical task. */
  ownsQueuedUserInput?: (key: string) => boolean
}

/** Caller-supplied metadata for a compaction recording (`RecordCompaction`).
 *  The supplied measurement counts the exact prepared post-compaction
 *  prompt. */
type CompactionRecordInput = Parameters<RecordCompaction>[0]

interface CompactionRecordResult {
  entryId: string
  messages: ReadonlyArray<ConversationMessage>
  /** Token estimate of the whole next prompt after compaction, prefix
   *  included; also persisted on the compaction entry so the historical
   *  transcript renders the same report the context gauge agrees with. */
  tokensAfter: number
}

/** A transcript-only notice with a bounded evidence root. `displayOnly` excludes
 * the message from rebuilt model context, recall, and FTS. `id` is the entry
 * id a producer gives the notice so every client can tell its kind; absent,
 * the conversation allocates one. */
interface SystemMessageInput {
  content: string
  mutationEvidence?: MutationEvidence
  displayOnly?: boolean
  id?: string
}

/**
 * Owns the durable conversation-tree writer for one conversation; a chat
 * session's chat, or the conversation of one agent of a workflow. The
 * `chat.tree.created` header is written when the conversation is created
 * (chat at `manager.create`, agent before its first turn), so the writer
 * opens lazily after that; `commitUserTurn`/`buildContext` are the first
 * call sites that observe the header on disk and trigger the open.
 *
 * Callers drive the save-point discipline at four turn boundaries:
 *   - commitUserTurn(text): durable user entry before the provider request
 *   - beginTurn(): subsequent in-turn enqueues buffer
 *   - flushSavePoint(): drain pending writes as a single batch inside the turn
 *   - endTurn(): the last drain, after which commits append directly again
 *
 * Disposal awaits a final flush so output/budget/transcript close on a
 * coherent tree.
 */
export interface ConversationTreeWriterController {
  /** Commit explicit human delivery. System-produced prompts use commitSystemTurn. */
  commitUserTurn(input: ChatInputLike, entryId?: string): Promise<string | null>
  /** Commit original held input under its cell key at an idle boundary. Rejects
   * active turns and storage failures; reports exact-cell contention without delivery. */
  commitQueuedUserInput(cell: QueuedUserInputCell): Promise<QueuedUserInputCommitResult>
  /** Whether a question waits for the person, as this writer last read the
   *  conversation: its last exchange holds an `ask_user` call with no
   *  result. The conversation then takes only that exchange's results, and
   *  every other input stays in its durable hold and starts no turn
   *  (ARCH-SESSIONS-050). No read, so a gate can decide in its caller's
   *  tick. False before the writer opens the tree: a gate that can meet an
   *  unopened writer awaits `awaitsAnswer` instead. A stale answer can only
   *  hold: a settlement's result is appended by its own continuation. The
   *  history repair of an activation gives an ask call whose question was
   *  never asked an interrupted result, so such a call holds nothing. */
  holdsForQuestion(): boolean
  /** `holdsForQuestion` once the writer has opened the tree. A committed
   *  tail that holds no waiting question answers false and leaves the tree
   *  unopened, so the check settles no deferred repair of the session; the
   *  first use that depends on the history does (ARCH-SUBSTRATE-032). */
  awaitsAnswer(): Promise<boolean>
  /** The newest value that `select` returns for an entry since the person's
   *  last message (`ConversationTree.newestSincePersonMessage`), as this
   *  writer last read the conversation or appended to it. No read, so a
   *  turn's park can decide in its caller's tick. Undefined before the
   *  writer opens the tree. */
  newestSincePersonMessage<T>(select: (entry: ConversationEntry) => T | undefined): T | undefined
  /** The messages that wait in the held cells of this conversation, in the
   *  order they arrived, for a queue that lets the person recall one. */
  readHeldMessages(): Promise<HeldMessage[]>
  /** The release after a question settled and its result landed: commits
   *  every held cell no live reader owns, in the order the cells arrived,
   *  and then what this writer held behind the turn (ARCH-SESSIONS-050).
   *  `notificationKeys` are the held notices the caller's queue gave up for
   *  this release; their commit waiters resolve once they land. */
  releaseHeldInput(notificationKeys?: readonly string[]): Promise<void>
  /** Commit a SYSTEM-PRODUCED user-role turn (background/subagent notification,
   *  continuation nudge, assembled brief) outside a running agent loop.
   *  Routes through redactMessage so masking and the origin="system" provenance
   *  stamp stay one invariant at one boundary, mirroring the in-loop
   *  pushMessage path. Human-typed input uses commitUserTurn. An input with
   *  attachments commits them as the content that `chatInputContent` gives. */
  commitSystemTurn(input: ChatInputLike, idempotencyKey?: string): Promise<string | null>
  /** Commit one held background notification without changing human-turn
   *  semantics. A keyed notification the conversation already committed
   *  commits nothing again: its entry id answers, and a cell a repeat left
   *  under its key is retired. Behind a waiting question it commits nothing
   *  and answers null: the notice stays in its cell. */
  commitBackgroundNotification(notification: HeldBackgroundNotification): Promise<string | null>
  /** Commit a transcript-only system message. It appends immediately while
   *  idle and queues behind the current turn while foreground work is active.
   *  A display-only message appends immediately in every case, as the
   *  writer's `commitUserTurn` states, and answers its entry id.
   *  A structured input additionally persists the review evidence under the
   *  summary; a bare string is the same message with no evidence. */
  commitSystemMessage(message: string | SystemMessageInput): Promise<string | null>
  /** Durably record that the running turn was interrupted by a person or by
   *  the runtime. The record queues behind the turn's last save point, so it
   *  lands after every result the cut turn committed, and it says a tool call
   *  was cut only when one of those results is marked interrupted. It is
   *  model-visible so every later request, live or after a restart, knows
   *  what stopped the turn; the returned message is that record, for a live
   *  loop to hold the same history the tree does. An orderly exit's cut
   *  stays hidden and keeps the capacity wait. A person or parent agent's
   *  cut retires the wait with the record. */
  commitTurnEnd(by: TurnInterruption): Promise<ConversationMessage>
  /** Appends a copy of the newest turn end that waits for the person, behind
   *  the exchange of a compaction that made no reset (`carriedTurnEndRecord`).
   *  Returns the copy, or undefined when none waits. */
  carryTurnEnd(): Promise<ConversationMessage | undefined>
  beginTurn(): void
  /** The turn owner's declaration that the turn is over: the last save-point
   *  drain, releasing every notice held behind the turn, after which idle
   *  commits append directly and may run interruption recovery. */
  endTurn(): Promise<void>
  recordCanonicalMessage(message: ConversationMessage, entryId?: string): Promise<void>
  /** The directory of the newest move that the conversation records (ARCH-DIRECTORIES-027), or undefined before the
   *  tree opens and when the chat never moved. It advances when a moving result is recorded. */
  movedExecutionCwd(): string | undefined
  reserveMessageId(): Promise<string>
  releaseMessageId(id: string): void
  suspendPending(): void
  /** Settle a turn suspended on a person's question at session end.
   *  The results its other calls finished land after the ask, so the
   *  question stays the open exchange the next activation offers, and
   *  nothing records the turn as ended: it waits for the answer. Call after
   *  suspendPending. */
  settleSuspendedTurn(): Promise<void>
  /** Durably hold a mid-turn queued message at dispatch, the person's or
   *  another session's, under the key its entry takes. Returns the dispatch
   *  id the enqueued input must carry so the save-point flush that commits
   *  its message retires the cell. */
  holdQueuedUserInput(input: ChatInputLike): Promise<string>
  /** Where this conversation already holds the person's message keyed
   *  `key` (`personMessageKey`): an entry, a commit this writer holds behind
   *  the running turn, or a held cell. Undefined when it holds none. */
  recordedPersonMessage(key: string): Promise<PersonMessageRecord | undefined>
  /** Commits one held message between turns under its cell key, retiring
   *  the cell: the input carries that key as its one dispatch id. Behind a
   *  waiting question it commits nothing and answers null: the message
   *  stays in its cell. An idle assignment instead carries its start and
   *  commits both or neither. A repeat returns null and starts no turn. */
  commitHeldMessage(input: ChatInputLike, assignment?: AssignmentStart): Promise<string | null>
  /** Durably hold and canonicalize produced background input before mailbox
   *  admission. Nothing for a keyed notification the conversation already
   *  committed, whose repeat then reaches no turn; a cell a repeat left under
   *  its key is retired. `end` is the end of the work that the notice
   *  reports, which the same write records. */
  holdBackgroundNotification(text: string, notificationKey?: string, end?: NoticedEnd): Promise<HeldBackgroundNotification | undefined>
  /** Resolves only after the keyed entry commits. A failed flush or disposal
   * rejects the wait; the durable hold remains the recovery authority. */
  waitForBackgroundNotification(key: string): Promise<void>
  /** Whether this writer held the notification under `key` on its way to
   *  its own live input, which commits it; an adopter of the conversation's
   *  held cells leaves such a cell to that input. */
  holdsBackgroundNotification(key: string): boolean
  /** Retire held queued inputs whose dispatch was taken back (the user
   *  recalled the message into the editor). */
  dropQueuedUserInputs(dispatchIds: readonly string[]): Promise<void>
  /** Names the held queued inputs that a live reader of this conversation
   *  still owns: an input in its queue, or one a recall withdraws. The
   *  recovery that an idle commit runs leaves those cells to that reader,
   *  which commits or retires each one. The reader registers once, before
   *  its first commit. */
  ownQueuedUserInputs(owns: (key: string) => boolean): void
  flushSavePoint(protectedToolUseIds?: ReadonlySet<string>, finalizedCheckpointSwaps?: readonly FinalizedCheckpointSwap[]): Promise<void>
  /** Closes the tool calls that an ended run of this conversation left at
   *  the end of its branch without a result, each with an interrupted
   *  result, and returns how many it closed. A call that ran keeps its
   *  effects and is never run again (ARCH-SUBSTRATE-038). The caller proves
   *  that run ended: a live turn's results must not be raced
   *  (ARCH-SESSIONS-054). */
  closeAbandonedExchange(): Promise<number>
  /** Build the model-visible context from the active branch. Lazily opens
   *  the tree if no turn has run yet so a freshly-resumed chat sees the
   *  prior history before its first provider request. */
  buildContext(options?: { allowAssistantTail?: boolean }): Promise<ConversationCapture>
  /** Capture one validated committed branch for a child fork. Pending turn
   *  output is excluded; external committed appends are included by refresh. */
  captureCommittedForkMessages(): Promise<ConversationMessage[]>
  /** Detached committed and held context before adjacency repair. Does not
   * flush pending messages or recover unfinished work. */
  captureLiveContext(): Promise<ConversationCapture>
  /** Persist a context-reset compaction entry. Flushes pending in-turn writes
   *  FIRST so the source boundary is the post-flush leaf. The caller supplies
   *  `tokensBefore` from its own running token counter. Returns the rebuilt
   *  working history for the loop. */
  recordCompaction(input: CompactionRecordInput): Promise<CompactionRecordResult | null>
  /** Refreshed leaf read for the provider-request audit tree pointer.
   *  Returns null before the tree is opened (no turn has run). */
  getLeafId(): Promise<string | null>
  /** The committed tree as the storage this controller writes holds it,
   *  refreshed once. A reader beside the controller reads it here instead of
   *  folding a second copy of the conversation. */
  getState(): Promise<ConversationTreeProjectionState>

  /** Ranked, scoped retrieval over this conversation's durable history.
   *  Interactive owners inject the executor lane; named offline owners inject
   *  their construction-time local capability. */
  recall(input: RecallInput): Promise<RecallResult>
  dispose(): Promise<void>
}

interface ResolvedWriter {
  writer: ConversationTreeWriter
  tree: ConversationTree
}

export function createConversationTreeWriterController(
  deps: ConversationTreeWriterDeps,
): ConversationTreeWriterController {
  let resolved: ResolvedWriter | null = null
  /** The one open of the tree that every first use waits for, so concurrent
   *  first uses share one tree and dispose releases the only hold on it. */
  let resolving: Promise<ResolvedWriter> | null = null
  let disposed = false
  const liveNotificationKeys = new Set<string>()
  const notificationCommits = new Map<string, PromiseWithResolvers<void>>()
  let liveQueuedInputOwner: ((key: string) => boolean) | undefined
  let movedExecutionCwd: string | undefined

  /** A move takes effect when the result that records it is durable, never at enqueue, so a refused commit leaves
   *  the chat where its history says it is. */
  function noteCommitted(messages: readonly ConversationMessage[]): void {
    for (const message of messages) {
      if (message.kind !== "toolResult" || message.executionDirectory === undefined) continue
      const previous = movedExecutionCwd
      movedExecutionCwd = message.executionDirectory
      deps.onExecutionDirectoryMoved?.(message.executionDirectory, previous)
    }
  }

  function releaseNotification(key: string): void {
    liveNotificationKeys.delete(key)
    notificationCommits.get(key)?.resolve()
    notificationCommits.delete(key)
  }

  function rejectNotificationCommits(cause: unknown): void {
    for (const pending of notificationCommits.values()) pending.reject(cause)
    notificationCommits.clear()
  }

  async function ensureResolved(): Promise<ResolvedWriter> {
    if (resolved) return resolved
    resolving ??= resolveWriter().finally(() => { resolving = null })
    return resolving
  }

  async function resolveWriter(): Promise<ResolvedWriter> {
    const handle = { conversationId: deps.conversationId, sessionId: deps.sessionId, ...(deps.workflowId ? { workflowId: deps.workflowId } : {}), store: deps.projectionReader, writer: deps.writer }
    // The turn context reads the corrected history (ARCH-SUBSTRATE-048).
    await historyCorrected(deps.projectionReader, deps.conversationId, deps.sessionId)
    const tree = await tryOpenConversationTree(handle) ?? await createConversationTree(handle)
    const writer = createConversationTreeWriter({
      tree,
      ownsQueuedUserInput: (key) => deps.ownsQueuedUserInput?.(key) === true || liveQueuedInputOwner?.(key) === true,
      ownsBackgroundNotification: (key) => liveNotificationKeys.has(key),
      releaseBackgroundNotification: releaseNotification,
      holdBehindQuestion: async (message, id) => {
        // A message from a held cell keeps waiting in that cell.
        if (message.kind === "user" && (message.backgroundNotificationIds?.length || message.dispatchIds?.length)) return
        if (id !== undefined && await tree.getEntry(id)) return
        if ((message.kind !== "user" && message.kind !== "system") || typeof message.content !== "string") throw new Error(`A ${message.kind} commit behind a waiting question has no text to hold`)
        await holdQueuedBackgroundNotification(deps.writer, deps.sessionId, deps.conversationId, message.content, id,
          message.kind === "system" ? (message.mutationEvidence ? { mutationEvidence: message.mutationEvidence } : {}) : undefined)
      },
      abandonBackgroundNotification: (key) => {
        liveNotificationKeys.delete(key)
        notificationCommits.get(key)?.reject(new Error("Background notification turn was discarded before commit"))
        notificationCommits.delete(key)
      },
      recoverFinalizedToolResults: async () => noteCommitted(await recoverFinalizedToolResultCheckpoints({
        conversationId: deps.conversationId,
        sessionId: deps.sessionId,
        store: deps.projectionReader,
        writer: deps.writer,
        tree,
        projectRoot: deps.projectRoot,
        stateDir: deps.stateDir,
      })),
      onCommitted: noteCommitted,
    })
    resolved = { writer, tree }
    movedExecutionCwd = tree.branchEvidence().selection.executionDirectory
    return resolved
  }

  /** Durable delivery of an accepted message: model-visible content plus the
   *  invocation or review metadata the transcript projector renders from. A
   *  message from another session keeps its producer and claims no human
   *  origin. The dispatch ids ride along so the committing append retires
   *  their cells. */
  function toUserMessage(input: ChatInputLike): Extract<ConversationMessage, { kind: "user" }> {
    const normalized = normalizeChatInput(input)
    return {
      kind: "user",
      content: chatInputContent(input),
      ...(normalized.producer?.kind === "session" ? { producer: normalized.producer } : { origin: "human" as const }),
      ...(normalized.invocation ? { invocation: normalized.invocation } : {}),
      ...(normalized.review ? { review: normalized.review } : {}),
      ...(normalized.submissionIds?.length ? { submissionIds: normalized.submissionIds } : {}),
      ...(normalized.dispatchIds && normalized.dispatchIds.length > 0 ? { dispatchIds: normalized.dispatchIds } : {}),
    }
  }

  async function commitUserTurn(input: ChatInputLike, entryId?: string): Promise<string | null> {
    const { writer } = await ensureResolved()
    return writer.commitUserTurn(toUserMessage(input), entryId)
  }

  async function commitQueuedUserInput(cell: QueuedUserInputCell): Promise<QueuedUserInputCommitResult> {
    const { writer } = await ensureResolved()
    return writer.commitQueuedUserInput(cell)
  }

  function holdsForQuestion(): boolean {
    return resolved?.tree.awaitsAnswer() === true
  }

  async function awaitsAnswer(): Promise<boolean> {
    if (!resolved && !await readQuestionMayWait(deps.projectionReader, deps.conversationId)) return false
    return (await ensureResolved()).tree.awaitsAnswer()
  }

  function newestSincePersonMessage<T>(select: (entry: ConversationEntry) => T | undefined): T | undefined {
    return resolved?.tree.newestSincePersonMessage(select)
  }

  async function readHeldMessages(): Promise<HeldMessage[]> {
    const held: HeldMessage[] = []
    const rows = await deps.projectionReader.readInFlight(deps.sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)
    for (const row of await hydrateHeldAttachments(deps.projectionReader, deps.sessionId, rows)) {
      const cell = decodeQueuedUserInput(row, deps.sessionId, deps.conversationId)
      if (!cell) continue
      held.push({ key: cell.key, input: {
        text: cell.text,
        ...(cell.attachments?.length ? { attachments: cell.attachments } : {}),
        ...(cell.invocation ? { invocation: cell.invocation } : {}),
        ...(cell.review ? { review: cell.review } : {}),
        ...(cell.submissionIds?.length ? { submissionIds: cell.submissionIds } : {}),
        ...(cell.producer ? { producer: cell.producer } : {}),
        dispatchIds: [cell.key],
      } })
    }
    return held
  }

  async function releaseHeldInput(notificationKeys: readonly string[] = []): Promise<void> {
    for (const key of notificationKeys) liveNotificationKeys.delete(key)
    await (await ensureResolved()).writer.commitHeldInput()
    for (const key of notificationKeys) releaseNotification(key)
  }


  async function commitSystemTurn(input: ChatInputLike, idempotencyKey?: string): Promise<string | null> {
    const { writer } = await ensureResolved()
    return writer.commitUserTurn(redactMessage({ kind: "user", content: chatInputContent(input) }, false), idempotencyKey)
  }

  /** Whether the notification held under `key` is committed already. A cell
   *  a repeat left under that key is retired, so it never reaches a turn. */
  async function retireIfCommitted(key: string): Promise<boolean> {
    const entry = disposed
      ? (await createConversationTreeProjection(deps.projectionReader, deps.conversationId).replay()).entriesById[key]
      : await (await ensureResolved()).tree.getEntry(key)
    if (entry === undefined) return false
    await dropQueuedBackgroundNotification(deps.writer, deps.sessionId, key)
    releaseNotification(key)
    return true
  }

  async function commitBackgroundNotification(notification: HeldBackgroundNotification): Promise<string | null> {
    if (notification.key !== undefined && await retireIfCommitted(notification.key)) return notification.key
    if (await awaitsAnswer()) return null
    const { writer } = await ensureResolved()
    return writer.commitUserTurn({
      kind: "user",
      content: notification.text,
      origin: "system",
      ...(notification.key ? { backgroundNotificationIds: [notification.key] } : {}),
      replyRequired: true,
    }, notification.key)
  }

  async function commitSystemMessage(message: string | SystemMessageInput): Promise<string | null> {
    const { writer } = await ensureResolved()
    const { id, ...input } = typeof message === "string" ? { content: message } : message
    return writer.commitUserTurn({ kind: "system", ...input }, id)
  }

  async function commitTurnEnd(by: TurnInterruption): Promise<ConversationMessage> {
    // An attached writer takes the record in the caller's tick, so a record
    // asked for while the turn runs is queued when this call returns.
    const { writer } = resolved ?? await ensureResolved()
    return writer.commitTurnEnd(by, isRuntimeInterruption(by) ? undefined : [capacityWaitRetirement])
  }

  function beginTurn(): void {
    resolved?.writer.beginTurn()
  }

  async function endTurn(): Promise<void> {
    if (!resolved) return
    try { await resolved.writer.endTurn() }
    catch (error) { rejectNotificationCommits(error); throw error }
  }

  async function reserveMessageId(): Promise<string> {
    return (await ensureResolved()).tree.allocateId()
  }

  function releaseMessageId(id: string): void {
    if (!resolved) throw new Error("Tree writer is not attached before releasing a message identity")
    resolved.tree.releaseId(id)
  }

  async function recordCanonicalMessage(message: ConversationMessage, entryId?: string): Promise<void> {
    if (!resolved) {
      throw new Error("ConversationTreeWriterController.recordCanonicalMessage called before the session tree was opened")
    }
    await resolved.writer.enqueueMessage(message, entryId)
  }

  async function flushSavePoint(protectedToolUseIds?: ReadonlySet<string>, finalizedCheckpointSwaps?: readonly FinalizedCheckpointSwap[]): Promise<void> {
    if (!resolved) return
    try { await resolved.writer.flushSavePoint(protectedToolUseIds, finalizedCheckpointSwaps) }
    catch (error) { rejectNotificationCommits(error); throw error }
  }

  function suspendPending(): void {
    resolved?.writer.suspendPending()
  }

  async function settleSuspendedTurn(): Promise<void> {
    // No turn ever ran through this controller when the writer is unresolved,
    // so there is nothing to record.
    if (!resolved) return
    await resolved.writer.settleSuspendedTurn()
  }

  async function holdQueuedUserInput(input: ChatInputLike): Promise<string> {
    // A message from another session and a person's message with one
    // submission take their own key; only another person's message
    // reserves a fresh one, which it gives back when the hold fails.
    const keyed = normalizeChatInput(input).producer?.kind === "session" || personMessageKey(input) !== undefined
    const reserved = keyed ? undefined : await reserveMessageId()
    try {
      return await holdQueuedInput(deps.writer, deps.sessionId, { target: "conversation", conversationId: deps.conversationId }, input, reserved)
    } catch (error) {
      if (reserved !== undefined) releaseMessageId(reserved)
      throw error
    }
  }

  async function recordedPersonMessage(key: string): Promise<PersonMessageRecord | undefined> {
    if (resolved?.writer.holdsCommit(key)) return "entry"
    return conversationPersonMessage(deps.projectionReader, { sessionId: deps.sessionId, conversationId: deps.conversationId, kind: "chat" }, key)
  }

  async function commitHeldMessage(input: ChatInputLike, assignment?: AssignmentStart): Promise<string | null> {
    if (await awaitsAnswer()) return null
    const { writer, tree } = await ensureResolved()
    const message = toUserMessage(input)
    const id = message.dispatchIds?.length === 1 ? message.dispatchIds[0] : undefined
    if (!assignment) return writer.commitUserTurn(message, id)
    if (!id) throw new Error("An idle assignment needs a dispatch id")
    await writer.commitHeldInput()
    const entries = await tree.prepareMessagesAppend([{ id, message }])
    if (!entries.length || !assignment.stillAdmitted()) return null
    const result = await deps.writer.appendBatchGuarded([...entries, prepareSessionFactAppend(deps.sessionId, assignment.start)])
    if (result.kind !== "stored") throw new Error("The conversation changed during assignment")
    return id
  }

  async function holdBackgroundNotification(text: string, notificationKey?: string, end?: NoticedEnd): Promise<HeldBackgroundNotification | undefined> {
    if (notificationKey !== undefined && await retireIfCommitted(notificationKey)) return undefined
    const held = end === undefined
      ? await holdQueuedBackgroundNotification(deps.writer, deps.sessionId, deps.conversationId, text, notificationKey)
      : await holdNoticedEnd(deps.writer, deps, { key: notificationKey ?? randomUUID(), text }, end)
    if (held.key !== undefined) {
      liveNotificationKeys.add(held.key)
      noteBackgroundNotificationHeld(deps.projectionReader, deps.sessionId, held.key)
    }
    return held
  }

  function waitForBackgroundNotification(key: string): Promise<void> {
    const existing = notificationCommits.get(key)
    if (existing) return existing.promise
    const pending = Promise.withResolvers<void>()
    notificationCommits.set(key, pending)
    // Install before reading: a concurrent save point can commit during the read.
    void retireIfCommitted(key).then((committed) => {
      if (!committed && disposed) throw new Error("Conversation writer disposed before background notification commit")
    }).catch((cause: unknown) => {
      if (notificationCommits.get(key) !== pending) return
      notificationCommits.delete(key)
      pending.reject(cause)
    })
    return pending.promise
  }

  async function dropQueuedUserInputs(dispatchIds: readonly string[]): Promise<void> {
    for (const dispatchId of dispatchIds) {
      await dropQueuedInput(deps.writer, deps.sessionId, dispatchId)
      resolved?.tree.releaseId(dispatchId)
    }
  }

  async function closeAbandonedExchange(): Promise<number> {
    return persistDanglingToolResults((await ensureResolved()).tree)
  }

  async function buildContext(options?: { allowAssistantTail?: boolean }): Promise<ConversationCapture> {
    const { tree } = await ensureResolved()
    return tree.buildContext(options)
  }

  async function captureCommittedForkMessages(): Promise<ConversationMessage[]> {
    const { tree } = await ensureResolved()
    return tree.captureCommittedForkMessages()
  }

  async function captureLiveContext(): Promise<ConversationCapture> {
    const { writer } = await ensureResolved()
    return writer.captureLiveContext()
  }

  async function recordCompaction(input: CompactionRecordInput): Promise<CompactionRecordResult | null> {
    const { writer, tree } = await ensureResolved()
    // Flush pending in-turn writes BEFORE observing the leaf. Without this,
    // the source boundary and compaction parent could be selected from a stale
    // branch, letting in-between writes re-enter context after the reset.
    await writer.flushSavePoint()
    const branch = await tree.getBranch()
    const leaf = branch.at(-1)
    if (!leaf) return null
    const carriedTurnEnd = input.carryTurnEnd === true ? carriedTurnEndRecord(branch) : undefined
    // A reset that no request follows answers its own exchange: its opening
    // messages are settled records, so the chat reads as it did before it.
    const opening: ContextOpening[] = [
      ...(carriedTurnEnd ? [carriedTurnEnd] : []),
      ...input.additions.map((message) => input.after === "park" ? { message, id: contextResetRecordId() } : { message }),
    ]
    const rebuilt = await rebuildCompacted(branch, {
      parentId: leaf.id,
      mode: "reset",
      sourceLeafId: leaf.id,
      tokensBefore: input.tokensBefore,
    }, opening)
    const tokensAfter = input.measureTokensAfter(rebuilt.messages)
    const entryId = await tree.appendCompaction({
      sourceLeafId: leaf.id,
      tokensBefore: input.tokensBefore,
      tokensAfter,
      opening,
    }, input.signal)
    return { entryId, messages: rebuilt.messages, tokensAfter }
  }

  async function carryTurnEnd(): Promise<ConversationMessage | undefined> {
    const { writer, tree } = await ensureResolved()
    await writer.flushSavePoint()
    const carried = carriedTurnEndRecord(await tree.getBranch())
    if (carried) await writer.enqueueMessage(carried.message, carried.id)
    return carried?.message
  }

  async function getLeafId(): Promise<string | null> {
    return resolved?.tree.getLeafId() ?? null
  }

  async function getState(): Promise<ConversationTreeProjectionState> {
    return (await ensureResolved()).tree.getState()
  }



  function recall(input: RecallInput): Promise<RecallResult> {
    if (!deps.recall) throw new Error("Conversation recall is unavailable for this controller")
    return deps.recall(input)
  }

  async function dispose(): Promise<void> {
    disposed = true
    rejectNotificationCommits(new Error("Conversation writer disposed before background notification commit"))
    // An open in flight resolves into `resolved`; a failed open holds nothing.
    await resolving?.catch(() => undefined)
    if (!resolved) {
      liveNotificationKeys.clear()
      return
    }
    const { writer, tree } = resolved
    resolved = null
    try {
      await writer.endTurn()
    } finally {
      liveNotificationKeys.clear()
      tree.dispose()
    }
  }

  return { commitUserTurn, commitQueuedUserInput, holdsForQuestion, awaitsAnswer, newestSincePersonMessage, readHeldMessages, releaseHeldInput, commitSystemTurn, commitBackgroundNotification, commitSystemMessage, commitTurnEnd, carryTurnEnd, beginTurn, endTurn, recordCanonicalMessage, movedExecutionCwd: () => movedExecutionCwd, reserveMessageId, releaseMessageId, suspendPending, settleSuspendedTurn, holdQueuedUserInput, recordedPersonMessage, commitHeldMessage, holdBackgroundNotification, waitForBackgroundNotification, holdsBackgroundNotification: (key) => liveNotificationKeys.has(key), dropQueuedUserInputs, ownQueuedUserInputs: (owns) => { liveQueuedInputOwner = owns }, flushSavePoint, closeAbandonedExchange, buildContext, captureCommittedForkMessages, captureLiveContext, recordCompaction, getLeafId, getState, recall, dispose }
}

/** Post-compaction working history, computed from a hypothetical rebuild BEFORE
 *  the entry and its opening messages are appended. buildSessionContext reads none of
 *  id/timestamp/tokensAfter, so the pre-append rebuild is the post-append
 *  context; `tokensAfter: 0` in the hypothetical exists only to satisfy the
 *  entry type and is replaced by the measured value on append. */
async function rebuildCompacted(
  branch: ReadonlyArray<ConversationEntry>,
  entry: Omit<Extract<CompactionEntry, { mode: "reset" }>, "kind" | "id" | "timestamp" | "tokensAfter">,
  opening: readonly ContextOpening[],
) {
  const hypothetical: CompactionEntry = {
    kind: "compaction",
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry,
    tokensAfter: 0,
  }
  const opened = opening.map(({ message }, index) =>
    createConversationMessageEntry(message, `${hypothetical.id}-opening-${index}`, index === 0 ? hypothetical.id : `${hypothetical.id}-opening-${index - 1}`, hypothetical.timestamp))
  const rebuilt = await runInTaskSlices("conversation:compaction-context", buildSessionContextWork([...branch, hypothetical, ...opened], { allowAssistantTail: true }))
  return { messages: [...rebuilt.messages] }
}

