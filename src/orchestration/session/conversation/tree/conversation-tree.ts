import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import { createConversationMessageEntries, createConversationMessageEntry, isChatInputEntry } from "./conversation-message-entry.js";
import { hasInterruptedWork, interruptedTurnEntryId, interruptedWorkMessage } from "./interrupted-turn-summary.js";
import type { ToolExecutionState } from "../../runtime-facts/tool-execution-types.js";
import { acceptedHandoffInBatch, chatTurnEndOf, continuedSinceTurnEnd, crashedBeforeProgress, endsAtTurnEnd, isAutomaticCut, isSkippedByWalk, lastExchangeOf, questionExchangeOf, restoreDecision, tailDecision, type TailDecider } from "../turn-end-record.js";
import { decodeQueuedUserInput, QUEUED_USER_INPUT_IN_FLIGHT_KIND, queuedInputDrops, queuedInputMessage, type QueuedUserInputCell, type QueuedUserInputCommitResult } from "../queued-user-inputs.js";
import { decodeQueuedBackgroundNotification, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, queuedBackgroundNotificationDrops, queuedBackgroundNotificationMessage, type QueuedBackgroundNotification } from "../queued-background-notifications.js";
import { replyWaitRetirements } from "../reply-wait-cells.js";
import type { ConversationInputCapture, ConversationTreeStorage } from "./conversation-tree-storage.js";
import { InFlightSwapConflictError, type EventStoreAppend, type GuardedEventStoreAppend, type InFlightWrite } from "../../../../infra/substrate/store/event-store-types.js";
import { runInTaskSlices, type TaskSliceScheduling } from "../../../../infra/process/task-scheduling.js";
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js";
import { InvariantViolation } from "../../../../infra/guards/invariant.js";
import type { ConversationTreeProjectionState, ConversationTreeTranscriptEntry } from "../conversation-projection.js";
import type { BranchSummaryEntry, CompactionEntry, MessageEntry, ConversationEntry } from "../conversation-entry-types.js";
import type { BranchEvidence } from "../indexes/branch-evidence.js";
import { buildCommittedForkMessagesWork, buildSessionContextWork, countModelMessages, reconstructRawSessionMessages, type BuildSessionContextOptions, type ConversationCapture } from "./conversation-tree-context.js";
import { abandonedExchangeResults } from "./conversation-history-correction.js";


/** In-flight cells retired by the append that makes their messages durable,
 *  with the cells of the reply waits whose end notices those messages are. */
function queuedMessageDrops(messages: readonly ConversationMessage[], workflowId: string | undefined) {
  const userIds = messages.flatMap((message) => (message.kind === "user" ? message.dispatchIds ?? [] : []));
  const notificationIds = messages.flatMap((message) => (message.kind === "user" ? message.backgroundNotificationIds ?? [] : []));
  const drops = [...(queuedInputDrops(userIds, workflowId) ?? []), ...queuedBackgroundNotificationDrops(notificationIds), ...replyWaitRetirements(messages)];
  return drops.length > 0 ? drops : undefined;
}

function consumeQueuedInput(cell: QueuedUserInputCell): InFlightWrite {
  return {
    op: "swap", kind: QUEUED_USER_INPUT_IN_FLIGHT_KIND, key: cell.key, expectedRaw: cell.raw, payload: null,
    ...(cell.target === "workflow" ? { sessionId: cell.workflowId } : {}),
  };
}

interface BranchSummaryInput {
  summary: string;
}

/** `tokensBefore` and `tokensAfter` both estimate the whole next prompt,
 *  system prompt and tool schemas included, so the transcript's compaction
 *  report and the context gauge describe one quantity. */
type CompactionInput = {
  sourceLeafId: string;
  tokensBefore: number;
  tokensAfter: number;
  /** The messages that open the fresh context, chained after the reset in
   *  the same commit, so no reader ever sees the reset without them. A
   *  message with no `id` gets an allocated one. */
  opening: readonly ContextOpening[];
};

/** A message that opens a reset's fresh context: a carried turn-end record
 *  (`carriedTurnEndRecord`), the note listing, or the recovery text. */
export interface ContextOpening {
  readonly message: ConversationMessage;
  readonly id?: string;
}

/** Result of an in-turn message batch append. `committed` is the happy path
 *  and includes the assigned ids in input order. `notCommitted` surfaces a
 *  failed write so the caller (ConversationTreeWriter) can restore pending or
 *  escalate without inspecting error codes. SQLite appends are transactional,
 *  so a failed append leaves no partial bytes behind. */
type AppendMessagesOutcome =
  | { kind: "committed"; ids: string[] }
  | { kind: "notCommitted"; cause: unknown };

/** Walks the immutable parent chain from the leaf over the already-loaded
 *  projection state, returning as soon as it sees a user message, so a deep
 *  branch costs no per-hop SQLite round-trip, and an early hit near the leaf
 *  stops short of the root. */
function branchHasUserMessage(state: Pick<ConversationTreeProjectionState, "leafId" | "entriesById">): boolean {
  let currentId = state.leafId;
  while (currentId !== null) {
    const entry = state.entriesById[currentId];
    if (!entry) {
      throw new InvariantViolation({
        kind: "missing-producer-event",
        eventType: "chat.branch.read",
        eventPosition: -1,
        aggregateId: state.leafId ?? "",
        detail: `active branch references missing entry ${currentId}`,
      });
    }
    if (isChatInputEntry(entry)) return true;
    currentId = entry.parentId;
  }
  return false;
}

export class ConversationTree {
  private cachedContext: ConversationCapture | null = null;
  private cachedBranchLeaf: string | null | undefined = undefined;
  constructor(private readonly storage: ConversationTreeStorage, private readonly scheduling?: TaskSliceScheduling) {}

  /** Ends this handle: every later read or append through it throws, and
   *  releasing a reserved id stays allowed. The borrowed store stays open.
   *  Repeated calls do nothing. */
  dispose(): void {
    this.storage.dispose();
  }

  /** Reserves an entry id that no committed entry and no other reservation
   *  holds, for a caller that names its message before it appends it. */
  allocateId(): Promise<string> {
    return this.storage.allocateId();
  }

  /** Returns a reserved id whose message will never be appended. */
  releaseId(id: string): void {
    this.storage.releaseId(id);
  }

  getLeafId(): Promise<string | null> {
    return this.storage.getLeafId();
  }



  getEntry(id: string): Promise<ConversationEntry | undefined> {
    return this.storage.getEntry(id);
  }

  getState(): Promise<ConversationTreeProjectionState> {
    return this.storage.getState();
  }

  /** Whether the conversation holds a fact this build cannot decode, as of
   *  open or the last read, with no new read. For a handle opened moments ago
   *  this is the durable answer; a long-held handle must read first to see
   *  another process's commits. */
  holdsUnreadableFact(): boolean {
    return this.storage.openedState().degraded.unreadable;
  }

  /** Whether the selected branch holds a user turn, as of open or the last
   *  read, with no new read. This is the durable authority for tombstone
   *  decisions: a committed user turn is visible here even when no in-memory
   *  cache remembers it. */
  branchHasUserMessage(): boolean {
    return branchHasUserMessage(this.storage.openedState());
  }

  /** The entries of the exchange that ends the selected branch, as of open
   *  or the last read, in branch order: the trailing results and skipped
   *  records, and the entry before them. No new read; the walk costs the
   *  exchange's results, never the history. */
  lastExchange(): readonly ConversationEntry[] {
    const state = this.storage.openedState();
    return lastExchangeOf((function* () {
      for (let entry = state.leafId === null ? undefined : state.entriesById[state.leafId]; entry; entry = entry.parentId === null ? undefined : state.entriesById[entry.parentId]) yield entry;
    })());
  }

  /** The newest value that `select` returns for an entry of the selected
   *  branch since the person's last message, as of open or the last read.
   *  The walk goes from the leaf to that message (a user message of origin
   *  `human`) or the root, skips the records a turn walk skips, and passes
   *  through compactions and every other entry. Undefined when no entry
   *  gives a value. No new read; the walk costs the entries since that
   *  message. */
  newestSincePersonMessage<T>(select: (entry: ConversationEntry) => T | undefined): T | undefined {
    const state = this.storage.openedState();
    for (let entry = state.leafId === null ? undefined : state.entriesById[state.leafId]; entry; entry = entry.parentId === null ? undefined : state.entriesById[entry.parentId]) {
      if (entry.kind === "message" && entry.message.kind === "user" && entry.message.origin === "human") return undefined;
      if (isSkippedByWalk(entry)) continue;
      const selected = select(entry);
      if (selected !== undefined) return selected;
    }
    return undefined;
  }

  /** The tool-result evidence of the selected branch, as of open or the
   *  last read. No new read: the fold keeps it, so a lookup costs no walk. */
  branchEvidence(): BranchEvidence {
    return this.storage.openedState().branchEvidence;
  }

  /** Whether the selected branch, as of open or the last read, ends at an
   *  exchange whose `ask_user` call has no result: a question waits for the
   *  person, and the conversation takes only that exchange's results until
   *  it settles (ARCH-SESSIONS-050). No new read. */
  awaitsAnswer(): boolean {
    return questionExchangeOf(this.lastExchange()) === "waiting";
  }

  /** The selected branch for transcript display, with a notice in place of
   *  each fact this build cannot read. */
  async getTranscript(): Promise<ConversationTreeTranscriptEntry[]> {
    return this.storage.getTranscriptToRoot(await this.storage.getLeafId());
  }

  async getBranch(fromId?: string): Promise<ConversationEntry[]> {
    return fromId === undefined ? this.storage.getActiveBranch() : this.storage.getPathToRoot(fromId);
  }

  /** The newest entries of the selected branch, oldest first, after one
   *  refresh: read from the leaf until `decides` says that no older entry
   *  can change what its reader answers, or to the root. By default that is
   *  the turn-end rule (`tailDecision`), whose tail also holds the last
   *  exchange. The read costs the tail, never the history. */
  getBranchTail(decides: TailDecider<ConversationEntry> = tailDecision()): Promise<ConversationEntry[]> {
    return this.storage.getBranchTail(decides);
  }

  buildContext(options?: { allowAssistantTail?: boolean }): Promise<ConversationCapture> {
    return recoverProjectionPages(async () => {
      const input = await this.storage.captureGuardedInput();
      const { leafId, pending } = input;
      // The pending tip joins the key: a held turn extends the branch without
      // moving the durable leaf, so the leaf alone would serve a stale context.
      const branchKey = pending.length === 0 ? leafId : `${leafId ?? "root"}+${pending.at(-1)?.id ?? ""}`;
      // A correction restates entries without moving the leaf, so it joins the key.
      const cacheKey = `${branchKey ?? "root"}:${input.degradedLength}:${input.corrections}:${options?.allowAssistantTail === true ? "assistant-tail" : "user-tail"}`;
      if (this.cachedContext !== null && this.cachedBranchLeaf === cacheKey) {
        return this.cachedContext;
      }
      const context = await runInTaskSlices("conversation:context", this.contextWork(input, options), this.scheduling);
      this.cachedContext = context;
      this.cachedBranchLeaf = cacheKey;
      return context;
    });
  }

  private *contextWork(input: ConversationInputCapture, options?: BuildSessionContextOptions): Generator<void, ConversationCapture> {
    const branch = yield* this.storage.transcriptWork(input, true);
    const { messages } = yield* buildSessionContextWork([...branch, ...input.pending], options);
    return this.captured(input, messages);
  }

  private captured({ leafId, pending }: ConversationInputCapture, messages: ConversationMessage[]): ConversationCapture {
    return { messages, committed: { conversationId: this.storage.getConversationId(), leafEntryId: leafId, count: messages.length - countModelMessages(pending) } };
  }

  /** Captures current model history, including held turn entries, before
   * adjacency repair. Unresolved tool calls remain unresolved. The detached
   * copy respects compaction and never flushes or changes the source tree. */
  captureLiveContext(): Promise<ConversationCapture> {
    return recoverProjectionPages(async () => {
      const input = await this.storage.captureInput();
      return runInTaskSlices("conversation:live-context", this.liveContextWork(input), this.scheduling);
    });
  }

  private *liveContextWork(input: ConversationInputCapture): Generator<void, ConversationCapture> {
    const branch = yield* this.storage.transcriptWork(input, true);
    const messages = yield* reconstructRawSessionMessages([...branch, ...input.pending]);
    const captured: ConversationMessage[] = [];
    for (const message of messages) {
      yield;
      captured.push(structuredClone(message));
    }
    return this.captured(input, captured);
  }

  captureCommittedForkMessages(): Promise<ConversationMessage[]> {
    return recoverProjectionPages(async () => {
      const input = await this.storage.captureGuardedInput();
      return runInTaskSlices("conversation:fork-messages", this.committedForkMessagesWork(input), this.scheduling);
    });
  }

  private *committedForkMessagesWork(input: ConversationInputCapture): Generator<void, ConversationMessage[]> {
    const branch = yield* this.storage.committedActiveBranchWork(input);
    if (branch.degraded) {
      throw new Error("Cannot fork a degraded conversation branch");
    }
    return yield* buildCommittedForkMessagesWork(branch.entries);
  }

  async appendMessage(message: ConversationMessage, id?: string): Promise<string> {
    if (id && await this.getEntry(id)) return id;
    const result = await this.appendMessages([message], [id]);
    if (result.kind !== "committed") {
      const cause = result.cause instanceof Error ? `: ${result.cause.message}` : "";
      throw new Error(`ConversationTree.appendMessage failed: ${result.kind}${cause}`);
    }
    const [committedId] = result.ids;
    if (committedId === undefined) throw new Error("ConversationTree.appendMessage: committed result missing id for single-message input");
    return committedId;
  }

  /** Prepares messages under the ids their caller chose, chained off the
   *  leaf, without publishing them. The caller commits the append in one
   *  store transaction with facts of other aggregates, such as a recovered
   *  result's evidence or a runtime call's invocation. A message whose id the
   *  tree already holds is skipped, so a retried preparation converges; empty
   *  when the tree holds every one. The append is guarded on the leaf it
   *  extends (`BranchExtension`). */
  async prepareMessagesAppend(
    messages: readonly { readonly id: string; readonly message: ConversationMessage }[],
  ): Promise<readonly EventStoreAppend[]> {
    return this.storage.prepareEntriesAppend(async (state) => {
      const absent = messages.filter(({ id }) => !state.entriesById[id]);
      if (absent.length === 0) return [];
      return await this.createMessageEntries(absent.map(({ message }) => message), state.leafId, absent.map(({ id }) => id));
    });
  }

  /** Prepares a display-only system notice under `id`, chained off the leaf,
   *  without publishing it, for a caller that commits it in one store
   *  transaction with its own in-flight changes. Empty when the tree already
   *  holds `id`. The append is guarded on the leaf it extends. */
  prepareDisplayNoticeAppend(id: string, content: string, timestamp: string): Promise<readonly GuardedEventStoreAppend[]> {
    return this.storage.prepareEntriesAppend(async (state) => state.entriesById[id] ? [] : [
      createConversationMessageEntry({ kind: "system", content, displayOnly: true }, id, state.leafId, timestamp),
    ]);
  }

  /** Record what a turn that never reached its save point had already done,
   *  if any turn was, then restore any user messages the dead process had
   *  queued but never made durable.
   *
   *  Called at every idle commit, which is what makes it safe without a lock:
   *  only the process that owns this conversation commits, and an idle owner
   *  runs no turn. Its own last turn committed the results of its calls, as
   *  a turn parked on a wait does with no reply after them, so the actions
   *  above the boundary that this conversation's requests made and its
   *  branch does not answer belong to a turn that never reached its save
   *  point. The record is an ordinary entry, so it renders in the
   *  transcript, replays in its chronological place, and needs no special
   *  case in the context builder.
   *
   *  A turn that ended before the results of its last calls were saved, as
   *  one does when the store refuses their write, leaves its exchange open
   *  with no turn left to close it. The owner of that ended turn commits an
   *  interrupted result for each such call (ARCH-SESSIONS-053), in the batch
   *  of the record, so nothing lands inside the exchange. A question that
   *  waits keeps its exchange: its answer closes it (ARCH-SESSIONS-050), and
   *  so does a call in `protectedToolUseIds`, whose own owner still answers it.
   *
   *  The actions are the whole of it. Tool calls and file changes commit as
   *  they happen, so they survive; the assistant's unfinished reply does not,
   *  and is the one part a resuming turn can write better with the results in
   *  hand (ARCH-SUBSTRATE-037).
   *
   *  `cutsRestoredWait` says that no start continues this conversation, so
   *  the dead owner was the last to hold a wait
   *  that an exit's cut handed it. The exit is then recorded over that cut
   *  too, and the wait that the next attach restores parks only
   *  (`RestoredAgentWait.parkOnly`). `holdsWait` names the reply waits that
   *  are still open, because the tail alone cannot classify a reply wait. */
  async recordInterruptedTurn(options: {
    readonly ownerDead?: boolean;
    readonly cutsRestoredWait?: boolean;
    readonly holdsWait?: (toolUseId: string) => boolean;
    readonly ownsBackgroundNotification?: (key: string) => boolean;
    readonly ownsQueuedUserInput?: (key: string) => boolean;
    readonly protectedToolUseIds?: ReadonlySet<string>;
    /** The exit cut running work that the next start continues, so its
     *  record says so. A chat or a subagent gets one automatic recovery per
     *  model step; a workflow's agent has its run's own restart limits. */
    readonly recovery?: "session" | "workflow-agent";
    readonly waitingOnWork?: boolean;
    /** Execution evidence from a session whose owner names another boot. */
    readonly reboot?: ToolExecutionState;
  } = {}): Promise<void> {
    const boundary = await this.storage.getInterruptionBoundary();
    // Only a dead owner's record reads how the turn ended, which needs every
    // background wait, also through repeated runtime cuts.
    const tail = await this.getBranchTail(options.ownerDead === true ? restoreDecision() : tailDecision());
    // The owning run settles a successful handoff from this batch. A
    // crash record or held input after it would hide that terminal result.
    if (options.ownerDead && acceptedHandoffInBatch(tail)) return;
    const question = questionExchangeOf(tail);
    const closing = question === undefined ? abandonedExchangeResults(tail, options.protectedToolUseIds) : [];
    const recovery = options.recovery && !this.holdsUnreadableFact()
      && (options.recovery === "workflow-agent" || !crashedBeforeProgress(tail)) ? options.recovery : undefined;
    // A settled question whose answer the exit caught before the turn's next
    // request is a turn cut in progress like any other.
    const cutAnswer = recovery !== undefined && question === "settled";
    const id = interruptedTurnEntryId(boundary, recovery !== undefined, recovery === undefined ? undefined : tail.at(-1)?.id);
    let record: ConversationMessage | undefined;
    if (!await this.storage.getEntry(id)) {
      // A result that recovery committed for a dead owner's turn answers its
      // call in the transcript, but that turn still ended in the crash
      // (`BranchEvidence.hasResult`, "own-turn"). The results closed here are read the
      // same way: the work is read before they commit.
      const evidence = this.branchEvidence();
      const closingIds = closing.map(result => result.toolUseId);
      const work = await this.storage.readInterruptedWorkAfter(boundary, (toolUseId) => evidence.hasResult(toolUseId, "own-turn"), closingIds);
      // Only recovery over a dead owner may read an unanswered message as an
      // unfinished turn: a live writer commits a task and its held input at
      // consecutive idle boundaries with no request between them. For the
      // dead owner, a turn that died before its first tool call, or while
      // the calls of its last step ran, left no work facts after the
      // boundary, but its record is what lets Resume find it and the
      // transcript name the exit.
      const turnEnd = options.ownerDead === true ? chatTurnEndOf(tail, options.holdsWait) : undefined;
      // An assistant with no results yet looks like a finished answer to
      // the turn-end reader. Closing its abandoned calls proves the cut.
      const unfinished = (turnEnd?.recorded === false && question === undefined) || (options.ownerDead === true && closing.length > 0);
      // The start after an exit restores a background wait that the exit cut.
      // When no start continues that one, its own exit is what last cut the
      // wait. A newest record of any other cut already
      // makes the wait park only, so it gets no second record.
      const cutWait = options.cutsRestoredWait === true && turnEnd?.backgroundWait === true && isAutomaticCut(turnEnd.end);
      // A Resume commits before the next answer, so the turn end still names
      // the earlier interruption, but this is a new cut.
      const continued = options.ownerDead === true && continuedSinceTurnEnd(tail);
      const parked = recovery && options.waitingOnWork && !turnEnd && question === undefined;
      // Work after a branch that ends at its turn-end record belongs to the
      // turn that record already ended: an earlier recovery pass closed a
      // call it made, and no request has run since. Work after a branch that
      // ends at a person's question, answered or not, is that question's
      // exchange: its turn was not interrupted.
      const unrecorded = hasInterruptedWork(work) && !endsAtTurnEnd(tail) && question === undefined;
      if (unrecorded || unfinished || cutAnswer || cutWait || continued || parked) {
        record = { kind: "user", content: interruptedWorkMessage(work, options.reboot, closingIds), origin: "system" };
      }
    }
    // A person's message after a cut supersedes it. Input accepted before
    // this exit must not look like that newer decision. Keep the original
    // order through the last such message, including intervening notices.
    const held = record && recovery ? await this.heldMessages() : undefined;
    if (closing.length > 0 || record) {
      const writes: InFlightWrite[] = [];
      const messages: ConversationMessage[] = [...closing];
      const ids: (string | undefined)[] = closing.map(() => undefined);
      if (record) {
        const queued = held?.splice(0, held.findLastIndex((cell) => "target" in cell && cell.producer?.kind !== "session") + 1) ?? [];
        for (const cell of queued) {
          ids.push(cell.key);
          if ("target" in cell) {
            messages.push(queuedInputMessage(cell));
            writes.push(consumeQueuedInput(cell));
          } else {
            messages.push(queuedBackgroundNotificationMessage(cell));
            if (cell.systemEntry) writes.push(...queuedBackgroundNotificationDrops([cell.key]));
          }
        }
        ids.push(id);
        messages.push(record);
      }
      const outcome = await this.appendMessages(messages, ids, writes);
      // A concurrent recovery of the same turn may have landed the same batch
      // first; only a branch that still lacks it is a failure.
      if (outcome.kind === "notCommitted" && (abandonedExchangeResults(await this.getBranchTail(), options.protectedToolUseIds).length > 0 || (record && !await this.storage.getEntry(id)))) {
        throw new Error("ConversationTree.recordInterruptedTurn failed", { cause: outcome.cause });
      }
    }
    // A dead owner leaves its queued input for this record to restore,
    // whichever of a crash or a person's interrupt ended the process. Input
    // held behind a waiting question stays in its cell: the question's
    // result lands first, and its turn takes the input (ARCH-SESSIONS-050).
    if (this.awaitsAnswer() || (options.ownerDead && question === "settled" && !cutAnswer)) return;
    for (const cell of held ?? await this.heldMessages()) {
      if ("target" in cell) {
        if (options.ownsQueuedUserInput?.(cell.key)) continue;
        if (await this.commitQueuedUserInput(cell) === "contended") {
          throw new Error(`Queued user input recovery contended (${cell.key}); later input cannot commit`);
        }
      } else if (!options.ownsBackgroundNotification?.(cell.key)) await this.commitQueuedBackgroundNotification(cell);
    }
  }

  /** Both checkpoint families share one acceptance order. */
  private async heldMessages(): Promise<(QueuedUserInputCell | QueuedBackgroundNotification)[]> {
    const sessionId = this.storage.getSessionId();
    const conversationId = (await this.storage.getState()).conversationId ?? "";
    const rows = await this.storage.readSessionInFlight([
      QUEUED_USER_INPUT_IN_FLIGHT_KIND,
      QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND,
    ]);
    return rows.map((row) => decodeQueuedUserInput(row, sessionId, conversationId)
      ?? decodeQueuedBackgroundNotification(row, conversationId)).filter((cell) => cell !== null);
  }

  /** Commit the original held input under its canonical key, retiring only the
   * exact cell read. Existing entries converge; only a raw-swap conflict is
   * contention. Other append and storage failures propagate unchanged. */
  async commitQueuedUserInput(cell: QueuedUserInputCell): Promise<QueuedUserInputCommitResult> {
    if (await this.getEntry(cell.key)) return "committed";
    const outcome = await this.storage.appendEntryIfAbsent(cell.key, (state) => this.createMessageEntries([queuedInputMessage(cell)], state.leafId, cell.key), [consumeQueuedInput(cell)]);
    if (outcome.kind === "notCommitted") {
      if (outcome.cause instanceof InFlightSwapConflictError) return "contended";
      throw outcome.cause;
    }
    this.invalidateCache();
    return "committed";
  }

  /** Commits one notice that this conversation holds under its key, in the
   *  same append that retires its cell. A notice already committed changes
   *  nothing. */
  async commitQueuedBackgroundNotification(notification: QueuedBackgroundNotification): Promise<void> {
    const { key } = notification;
    if (await this.getEntry(key)) return;
    const message = queuedBackgroundNotificationMessage(notification);
    const outcome = await this.storage.appendEntryIfAbsent(key, (state) => this.createMessageEntries([message], state.leafId, key), queuedMessageDrops([message], this.storage.getWorkflowId()) ?? queuedBackgroundNotificationDrops([key]));
    if (outcome.kind === "notCommitted") throw new Error("ConversationTree.recoverQueuedMessages failed", { cause: outcome.cause });
    this.invalidateCache();
  }

  /** Batched message append as one SQLite fact. Used by the save-point flush
   *  so a whole assistant/tool_result group becomes durable atomically. Returns
   *  the storage outcome so the writer can drain pending only on `committed`.
   *  Queued-input cells whose messages this batch carries retire in the same
   *  commit unit, so a message and its dispatch checkpoint never coexist. */
  async appendMessages(
    messages: readonly ConversationMessage[],
    /** Ids for the messages that name their own entry (a queued cell's key,
     *  a turn-end record); an absent id allocates one. */
    ids: ReadonlyArray<string | undefined> = [],
    guardedSwaps: readonly InFlightWrite[] = [],
    /** The batch records an interrupt (`EventStoreAppend`). */
    urgent = false,
  ): Promise<AppendMessagesOutcome> {
    if (messages.length === 0) return { kind: "committed", ids: [] };
    let entries: readonly MessageEntry[] = [];
    const outcome = await this.storage.extendBranch(async (state) => {
      entries = await this.createMessageEntries(messages, state.leafId, ids);
      return entries;
    }, [
      ...(queuedMessageDrops(messages, this.storage.getWorkflowId()) ?? []),
      ...guardedSwaps,
    ], undefined, this.scheduling, urgent);
    if (outcome.kind === "committed") {
      this.invalidateCache();
      return { kind: "committed", ids: entries.map((entry) => entry.id) };
    }
    return outcome;
  }

  /** Hold one message of the turn in progress, chained off the held tip (else
   *  the durable leaf).
   *
   *  Memory only. The held turn is what lets a continuing turn in this process
   *  see its own output before the save point commits it; a turn this process
   *  did not write is reported from its actions' own facts instead. */
  async holdPendingMessage(message: ConversationMessage, id?: string): Promise<void> {
    const reservedId = id ?? await this.storage.allocateId();
    const leafId = await this.storage.getLeafId();
    const pending = this.storage.getPendingEntries();
    const entry = createConversationMessageEntry(message, reservedId, pending.at(-1)?.id ?? leafId, new Date().toISOString());
    this.storage.appendPending(entry);
    this.invalidateCache();
  }

  /** Drop the held turn without committing it. */
  releasePendingMessages(): void {
    this.storage.clearPending();
    this.invalidateCache();
  }

  private async createMessageEntries(messages: readonly ConversationMessage[], leafId: string | null, ids: string | ReadonlyArray<string | undefined> = []): Promise<MessageEntry[]> {
    const named = typeof ids === "string" ? [ids] : ids;
    let index = 0;
    return createConversationMessageEntries(
      messages,
      leafId,
      () => named[index++] ?? this.storage.allocateId(),
      () => new Date().toISOString(),
    );
  }

  /** Append a context-reset entry with its source boundary. The source leaf must exist
   *  and be on the current parent branch; without that ancestry guard,
   *  reconstruction would splice an unrelated branch and durably corrupt the
   *  model-visible context. */
  async appendCompaction(input: CompactionInput, signal?: AbortSignal): Promise<string> {
    const source = await this.storage.getEntry(input.sourceLeafId);
    if (!source) {
      throw new Error(`ConversationTree.appendCompaction: sourceLeafId ${input.sourceLeafId} is not in storage`);
    }
    return this.appendTyped(async (state) => {
      const parentBranch = await this.storage.getPathToRoot(state.leafId);
      if (!parentBranch.some((entry) => entry.id === input.sourceLeafId)) {
        throw new Error(`ConversationTree.appendCompaction: sourceLeafId ${input.sourceLeafId} is not an ancestor of parent leaf ${state.leafId ?? "root"}`);
      }
      const compaction = {
        kind: "compaction",
        id: await this.storage.allocateId(),
        parentId: state.leafId,
        timestamp: new Date().toISOString(),
        mode: "reset",
        sourceLeafId: input.sourceLeafId,
        tokensBefore: input.tokensBefore,
        tokensAfter: input.tokensAfter,
      } satisfies CompactionEntry;
      const opening: MessageEntry[] = [];
      for (const { message, id } of input.opening) {
        opening.push(createConversationMessageEntry(message, id ?? await this.storage.allocateId(), opening.at(-1)?.id ?? compaction.id, compaction.timestamp));
      }
      return [compaction, ...opening];
    }, signal);
  }

  async moveTo(targetId: string | null, summary?: BranchSummaryInput): Promise<string | undefined> {
    const moved = await this.storage.setLeafId(targetId);
    if (moved.kind !== "committed") {
      throw new Error(`ConversationTree.moveTo failed: ${moved.kind}`);
    }
    this.invalidateCache();
    if (!summary) return undefined;
    return this.appendTyped(async () => [{
      kind: "branch_summary",
      id: await this.storage.allocateId(),
      parentId: targetId,
      timestamp: new Date().toISOString(),
      fromId: targetId ?? "root",
      summary: summary.summary,
    } satisfies BranchSummaryEntry]);
  }

  /** Appends a typed entry (compaction, branch_summary) and the entries that
   *  `build` chains after it in the same commit; returns the typed entry's id. */
  private async appendTyped(build: (state: ConversationTreeProjectionState) => Promise<readonly [ConversationEntry, ...ConversationEntry[]]>, signal?: AbortSignal): Promise<string> {
    let entry: ConversationEntry | undefined;
    const outcome = await this.storage.extendBranch(async (state) => {
      const built = await build(state);
      entry = built[0];
      return built;
    }, undefined, signal, this.scheduling);
    if (outcome.kind !== "committed" || !entry) {
      // Typed entries pass the write gate in `extendBranch` as message
      // batches do (ARCH-SESSIONS-053).
      const cause = outcome.kind === "notCommitted" && outcome.cause instanceof Error ? `: ${outcome.cause.message}` : "";
      throw new Error(`ConversationTree.appendTyped failed: ${outcome.kind}${cause}`, outcome.kind === "notCommitted" ? { cause: outcome.cause } : undefined);
    }
    this.invalidateCache();
    return entry.id;
  }

  private invalidateCache(): void {
    this.cachedContext = null;
    this.cachedBranchLeaf = undefined;
  }
}
