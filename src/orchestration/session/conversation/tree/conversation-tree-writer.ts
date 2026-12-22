import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { PersistenceWriteRefused, type InFlightWrite } from "../../../../infra/substrate/store/event-store-types.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js";
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import type { ConversationTree } from "./conversation-tree.js";
import type { ConversationEntry } from "../conversation-entry-types.js";
import { notRunToolResult } from "./conversation-history-correction.js";
import type { QueuedUserInputCell, QueuedUserInputCommitResult } from "../queued-user-inputs.js";
import { cutDecision, cutRunningToolCall, interruptedTurnEnd, interruptedTurnMessage, questionExchangeOf, turnEndEntryId, type TurnEndEntry, type TurnInterruption } from "../turn-end-record.js";
import type { HeldRetainedOperation } from "../../../module-contract/module-seams.js";

/** A swap of one finalized in-flight checkpoint that a canonical flush retires with its turn. */
export interface FinalizedCheckpointSwap {
  readonly kind: string;
  readonly key: string;
  readonly expectedRaw: string;
}

const log = Log.create({ service: "conversation-tree-writer" });

interface ConversationTreeWriterDeps {
  tree: ConversationTree;
  recoverFinalizedToolResults?: () => Promise<void>;
  /** Hears each save-point batch once its commit is durable. */
  onCommitted?: (messages: readonly ConversationMessage[]) => void;
  /** A live mailbox owns these cells until its copy commits or is discarded. */
  ownsBackgroundNotification?: (key: string) => boolean;
  ownsQueuedUserInput?: (key: string) => boolean;
  releaseBackgroundNotification?: (key: string) => void;
  abandonBackgroundNotification?: (key: string) => void;
  /** Durably holds a commit that meets a waiting question while no turn
   *  takes it, so it outlives this writer and lands after the question's
   *  result in the order it arrived (ARCH-SESSIONS-050). Every writer that
   *  can meet a waiting question has it. */
  holdBehindQuestion?: (message: ConversationMessage, id?: string) => Promise<void>;
}

/** Whether a turn of this process is running. Only the turn owner moves it:
 *  `beginTurn` opens, and `endTurn` or `suspendPending` close. A save point
 *  never changes it, because an empty buffer mid-turn (the assistant barrier committed the tool calls and
 *  the tools are still running) is not the end of the turn. Inferring idle
 *  from the buffer once let a mid-turn notice run crash recovery over a live
 *  turn's finalized-result cells, and the turn's own commit then failed its
 *  exact-raw swap. */
type WriterPhase = "idle" | "in_turn";

/**
 * Buffer in front of `ConversationTree`. While idle, writes flow
 * straight through and become durable immediately; during a turn they queue
 * until the next save point so partial provider output never ends up in the
 * authoritative branch. Single source of truth for buffered pending writes;
 * the chat session never holds its own copy.
 *
 * The buffer is memory. An interrupted turn is reported to the next context
 * from the facts its tool calls and file changes already wrote, so buffering
 * costs no durable write (ARCH-SUBSTRATE-024). The one
 * exception is the user's own queued words, which nothing can re-derive: each
 * queued input is held as an in-flight cell at dispatch, and the save-point
 * flush that commits its message retires the cell in the same commit unit.
 */
export interface ConversationTreeWriter {
  /** Append a user-initiated entry. When idle, this writes immediately and
   *  returns the durable entry id so the caller can prove the provider request
   *  starts after the user turn landed. When already in a turn (the user sent
   *  a follow-up before the previous turn settled), it queues like any other
   *  completion-dependent message, lands at the next save point alongside the
   *  assistant response, and returns null because no durable id exists yet.
   *
   *  A display-only system message is the exception: it appends at once, in
   *  or out of a turn and behind a waiting question too, and returns its id.
   *  It stands outside every exchange (the write gate and the turn walks skip
   *  it), so its place is where it was accepted, and it never runs
   *  interruption recovery: a live turn's open calls are not a dead turn's. */
  commitUserTurn(message: ConversationMessage, id?: string): Promise<string | null>;
  /** Append the live owner's record that `by` interrupted its own turn. Like
   *  `commitUserTurn` it queues mid-turn, but at idle it skips the sweep for
   *  a dead process's unfinished turn: the turn it ends is this process's
   *  own, parked, and its work since the last answer is that turn's, which
   *  this record accounts for.
   *
   *  The record's text is decided where it lands, from the turn's results
   *  ahead of it: it says a tool call was cut only when one of them is marked
   *  interrupted. A queued record therefore also reads results the cut turn
   *  enqueues after this call, as a runtime cut's settling tools do. The
   *  returned message is the record as the conversation reads now, which is
   *  what lands unless more of the turn arrives first; a parked loop, which
   *  has already enqueued all of its turn, holds it as its own history.
   *  In-flight changes travel with the record, including when it queues. */
  commitTurnEnd(by: TurnInterruption, inFlight?: readonly InFlightWrite[]): Promise<ConversationMessage>;
  /** Commit held input only while idle, after finalized-result and interruption
   * recovery. Active turns reject rather than buffer. Append failures propagate. */
  commitQueuedUserInput(cell: QueuedUserInputCell): Promise<QueuedUserInputCommitResult>;
  /** Commit, in arrival order, the held input that no live reader owns,
   *  after the same recovery an idle commit runs, then the commits held
   *  behind the question. The release after a question settles: input held
   *  behind it lands after its result. Idle only; a running turn rejects. */
  commitHeldInput(): Promise<void>;
  /** Order module-owned durable work after the turn: it commits when the
   *  turn ends, or at once while the writer is idle, after the same recovery
   *  a person's message gets. It never commits behind a tool call awaiting
   *  results, so a question that waits for the person holds it, past the
   *  turn's end if a stop leaves that question open. A refused operation
   *  lands its notice and retires its cell in one batch; one whose commit
   *  throws is dropped from this writer and recorded, and never fails the
   *  save point. One that a concurrent change retained stays held, and the
   *  next commit point tries it again: the turn's end, or any acceptance
   *  while the writer is idle, a repeat of the same operation (a Resume)
   *  included. */
  acceptRetainedOperation(operation: HeldRetainedOperation): Promise<void>;
  /** Mark the writer as in-turn. Subsequent enqueueMessage calls buffer. */
  beginTurn(): void;
  /** The turn owner's declaration that no more in-turn writes will arrive:
   *  drains the buffer as the turn's last save point, releases every held
   *  notice, and returns the writer to idle once that batch commits. */
  endTurn(): Promise<void>;
  /** Buffer a completion-dependent message (assistant, tool_result, queued
   *  user). Flushes only at the next save point; the caller is responsible
   *  for invoking `flushSavePoint` at the appropriate boundary. The message
   *  also joins the tree's held turn, which is what lets a continuing turn in
   *  this process see its own unflushed output. */
  enqueueMessage(message: ConversationMessage, id?: string): Promise<void>;
  /** Whether a commit this writer holds behind the running turn names entry
   *  `id`: a message `commitUserTurn` took mid-turn, which no store holds
   *  until the turn's next save point. */
  holdsCommit(id: string): boolean;
  /** Drop the in-memory turn. */
  suspendPending(): void;
  /** Settle a turn suspended on a person's question at session end.
   *  The results its other calls finished land after the ask, so the
   *  question stays the open exchange the next activation offers, and
   *  nothing records the turn as ended: it waits for the answer. Call after
   *  suspendPending. */
  settleSuspendedTurn(): Promise<void>;
  /** Drain all pending messages as one SQLite fact. The caller invokes this
   *  at every save point inside a turn; the phase is untouched.
   *
   *  A save point is the moment where pending session writes become durable.
   *  The turn loop reaches it after the assistant message and any tool results have been
   *  observed in full, and before the next provider request is dispatched.
   *  Flushing here is what keeps the authoritative branch coherent: only
   *  completed turn fragments are persisted, never partial provider output.
   *  Notices held mid-turn ride the batch only when it leaves no tool call
   *  awaiting results, so they never split a tool exchange. */
  flushSavePoint(
    protectedToolUseIds?: ReadonlySet<string>,
    finalizedCheckpointSwaps?: readonly FinalizedCheckpointSwap[],
  ): Promise<void>;
  pendingCount(): number;
  /** Detached current context, including held messages and unresolved calls.
   * Does not flush, repair adjacency, or run recovery. */
  captureRawLiveMessages(): Promise<ConversationMessage[]>;
}


export function createConversationTreeWriter(deps: ConversationTreeWriterDeps): ConversationTreeWriter {
  const { tree } = deps;
  // Ordered FIFO buffer of conversation-tree writes that arrived during an active
  // turn and must wait for a save point. Scoped to the single write kind
  // Flywheel currently emits.
  const pending: { readonly message: ConversationMessage; readonly id: Promise<string> }[] = [];
  // Transcript commits that arrived while a turn was running (a review
  // notice, the interrupt marker). They are not the turn's output, so they
  // never split a tool exchange: a save point, idle or not, releases them
  // only once its batch leaves no tool call awaiting results, and the turn's
  // end releases whatever is still held. Suspending the turn drops pending,
  // never these: they record what happened.
  // A turn-end record is held by who interrupted, not by text, because its
  // text depends on the results that land ahead of it.
  const held: HeldCommit[] = [];
  const heldOperations: HeldRetainedOperation[] = [];
  let phase: WriterPhase = "idle";
  // Set when work is accepted while a releasing drain runs, so the drain
  // that ends the turn commits it once the writer is idle.
  let acceptedDuringRelease = false;
  // Serializes drains: appendMessages is async, so two concurrent flushes would
  // each snapshot the same pending prefix and append it twice. The lane keeps a
  // single drain in flight; the next runs only after the prior splices. A
  // failed drain rejects to its caller and never stops the drains after it.
  const drains = createOrderedLane();

  async function prepareIdleCommit(): Promise<void> {
    await deps.recoverFinalizedToolResults?.();
    await tree.recordInterruptedTurn({ ownsBackgroundNotification: deps.ownsBackgroundNotification, ownsQueuedUserInput: deps.ownsQueuedUserInput });
  }

  async function commitUserTurn(message: ConversationMessage, id?: string): Promise<string | null> {
    // In the drain lane, so it lands after a save point already committing
    // and before the next one, which then chains off it.
    if (message.kind === "system" && message.displayOnly === true) return drains.run(() => tree.appendMessage(message, id));
    if (phase === "idle") {
      // Ahead of the turn, so a turn a dead process left unfinished is recorded
      // where it happened rather than after the message that resumes it. Idle
      // is the only branch that needs it: a mid-turn arrival means this process
      // is already running the turn.
      await prepareIdleCommit();
      // Behind a waiting question the entry waits in its durable hold
      // (ARCH-SESSIONS-050).
      if (tree.awaitsAnswer()) {
        await holdBehindQuestion({ message, ...(id === undefined ? {} : { id }) });
        return null;
      }
      const committedId = await tree.appendMessage(message, id);
      releaseNotifications([message]);
      return committedId;
    }
    held.push(id === undefined ? { message } : { message, id });
    return null;
  }

  async function holdBehindQuestion(commit: Extract<HeldCommit, { message: ConversationMessage }>): Promise<void> {
    if (!deps.holdBehindQuestion) throw new Error("This conversation writer cannot hold a commit behind a waiting question");
    await deps.holdBehindQuestion(commit.message, commit.id);
  }

  async function commitTurnEnd(by: TurnInterruption, inFlight: readonly InFlightWrite[] = []): Promise<ConversationMessage> {
    const id = turnEndEntryId(interruptedTurnEnd(by), crypto.randomUUID());
    // Held before the branch read, so held records keep the order they were
    // asked for: a person's interrupt of a turn the runtime cut is the last
    // turn end even when the cut's read of the branch is slower.
    const holding = phase !== "idle";
    if (holding) held.push({ turnEnd: by, id, inFlight });
    const uncommitted = pending.map(({ message }) => tailEntry(message));
    const record = turnEndRecord(by, [...await tree.getBranchTail(cutDecision(uncommitted)), ...uncommitted]);
    if (!holding) {
      if (inFlight.length === 0) await tree.appendMessage(record, id);
      else {
        const outcome = await tree.appendMessages([record], [id], inFlight);
        if (outcome.kind === "notCommitted") throw outcome.cause;
      }
    }
    return record;
  }

  async function commitQueuedUserInput(cell: QueuedUserInputCell): Promise<QueuedUserInputCommitResult> {
    if (phase !== "idle") throw new Error("Queued user input cannot commit during an active turn");
    await prepareIdleCommit();
    return tree.commitQueuedUserInput(cell);
  }

  async function commitHeldInput(): Promise<void> {
    if (phase !== "idle") throw new Error("Held input cannot commit during an active turn");
    await prepareIdleCommit();
    await chainDrain((drained) => drainSavePoint(drained, {}));
  }

  async function acceptRetainedOperation(operation: HeldRetainedOperation): Promise<void> {
    // A repeat of held work, such as a Resume that read the same cell, adds
    // no second copy. On an idle writer it is still a commit point: work that
    // a concurrent change retained has no other trigger until a turn ends.
    if (!heldOperations.some((heldOperation) =>
      heldOperation.kind === operation.kind && heldOperation.key === operation.key)) heldOperations.push(operation);
    acceptedDuringRelease = true;
    if (phase === "idle") {
      // The settled record the operation commits moves the interruption
      // boundary, so a turn a dead process left unfinished is recorded first.
      await prepareIdleCommit();
      await chainDrain((drained) => drainSavePoint(drained, {}));
    }
  }

  function beginTurn(): void {
    phase = "in_turn";
  }

  function endTurn(): Promise<void> {
    return chainDrain((drained) => releaseTurn(drained, { release: true }));
  }

  /** Ends a turn and makes the writer idle inside the same drain. Work
   *  accepted while that drain ran found the writer busy and did not drain,
   *  so it commits here, as it would have on an idle writer. */
  async function releaseTurn(drained: number, options: DrainOptions): Promise<void> {
    acceptedDuringRelease = false;
    await drainSavePoint(drained, options);
    phase = "idle";
    if (!acceptedDuringRelease || heldOperations.length === 0) return;
    acceptedDuringRelease = false;
    await prepareIdleCommit();
    await drainSavePoint(pending.length, {});
  }

  async function enqueueMessage(message: ConversationMessage, id?: string): Promise<void> {
    const reservedId = id === undefined ? (async () => {
      const key = message.kind === "user" ? heldEntryKey(message) : undefined;
      if (key !== undefined) {
        const existing = pending.map((record) => record.id);
        if (!(await Promise.all(existing)).includes(key) && await tree.getEntry(key) === undefined) return key;
      }
      return tree.allocateId();
    })() : Promise.resolve(id);
    pending.push({ message, id: reservedId });
    await tree.holdPendingMessage(message, await reservedId);
  }

  function suspendPending(): void {
    const abandoned = pending.splice(0);
    for (const { message } of abandoned) {
      if (message.kind !== "user") continue;
      for (const key of message.backgroundNotificationIds ?? []) deps.abandonBackgroundNotification?.(key);
    }
    // enqueueMessage owns any allocation failure; this follower only retires
    // allocations that succeeded after the turn was dropped.
    for (const record of abandoned) void record.id.then((id) => tree.releaseId(id), () => {});
    tree.releasePendingMessages();
    phase = "idle";
  }

  async function settleSuspendedTurn(): Promise<void> {
    if (phase !== "idle") throw new Error("settleSuspendedTurn requires the pending turn to be suspended first");
    await deps.recoverFinalizedToolResults?.();
  }

  function flushSavePoint(
    protectedToolUseIds?: ReadonlySet<string>,
    finalizedCheckpointSwaps: readonly FinalizedCheckpointSwap[] = [],
  ): Promise<void> {
    const protectedIds = new Set(protectedToolUseIds);
    return chainDrain((drained) => drainSavePoint(drained, { protectedToolUseIds: protectedIds, finalizedCheckpointSwaps }));
  }

  /** Serializes one drain behind every earlier one. The owned prefix is
   *  measured now, so a message enqueued while an earlier drain is still
   *  committing waits for the next save point instead of riding this one. */
  function chainDrain(drain: (drained: number) => Promise<void>): Promise<void> {
    const drained = pending.length;
    return drains.run(() => drain(drained));
  }

  interface DrainOptions {
    readonly protectedToolUseIds?: ReadonlySet<string>;
    readonly finalizedCheckpointSwaps?: readonly FinalizedCheckpointSwap[];
    /** The turn is over: release held notices even behind a tool call
     *  awaiting results, because nothing will close that exchange, and
     *  commit held operations once that exchange is closed. */
    readonly release?: boolean;
  }

  async function drainSavePoint(drained: number, options: DrainOptions): Promise<void> {
    const owned = Math.min(drained, pending.length);
    const records = pending.slice(0, owned);
    // The batch lands as the turn wrote it, or the tree's write gate refuses
    // it whole (ARCH-SESSIONS-053): nothing lowers it into a gap.
    const turnBatch = records.map(({ message }) => message);
    // Idle is no exception: a question a stop left open is a tool call that
    // still awaits its result, and its answer must land right after it.
    const tail = turnBatch.at(-1) ?? await committedTail(tree);
    // A question that waits holds the conversation (ARCH-SESSIONS-050):
    // nothing held lands behind it, not even at a turn's end, because the
    // person's answer must follow the call.
    const exchange = tree.lastExchange();
    const questionWaits = questionExchangeOf([...exchange, ...turnBatch.map((message) => tailEntry(message))]) === "waiting";
    // A turn that ends while its question waits, as a person's interrupt of
    // the parked ask or a stop ends it, moves the notices it held into their
    // durable holds, where they wait for the answer as idle input does.
    if (questionWaits && (options.release === true || phase === "idle")) {
      for (const notice of held.filter((commit): commit is Extract<HeldCommit, { message: ConversationMessage }> => "message" in commit)) {
        await holdBehindQuestion(notice);
        held.splice(held.indexOf(notice), 1);
      }
    }
    // A save point can commit the first of several results. A held notice
    // must follow all of them.
    const partial = held.length > 0 && tail?.kind === "toolResult" &&
      unansweredCalls([...exchange.flatMap((entry) => entry.kind === "message" ? [entry.message] : []), ...turnBatch]).size > 0;
    const releasing = !questionWaits && (options.release === true || (!partial && !awaitsToolResults(tail)));
    const released = releasing ? held.length : 0;
    const releasedHeld = held.slice(0, released);
    const batch = [...turnBatch];
    const ids: (string | undefined)[] = await Promise.all(records.map(({ id }) => id));
    // The first record's read decides every later record of the batch: the
    // walk of each later one stops at the record before it.
    let committed: readonly TurnEndEntry[] | undefined;
    const inFlight: InFlightWrite[] = (options.finalizedCheckpointSwaps ?? []).map((swap) => ({
      op: "swap",
      kind: swap.kind,
      key: swap.key,
      expectedRaw: swap.expectedRaw,
      payload: null,
    }));
    for (const notice of releasedHeld) {
      if ("turnEnd" in notice) {
        const uncommitted = batch.map((message, index) => tailEntry(message, ids[index]));
        committed ??= await tree.getBranchTail(cutDecision(uncommitted));
        batch.push(turnEndRecord(notice.turnEnd, [...committed, ...uncommitted]));
        inFlight.push(...notice.inFlight);
      } else {
        batch.push(notice.message);
      }
      ids.push(notice.id);
    }
    closeAbandonedCalls(exchange, batch, ids, options.protectedToolUseIds ?? new Set());
    if (batch.length > 0) {
      const keyedIds = await notificationEntryIds(batch, ids);
      const outcome = await tree.appendMessages(batch, keyedIds, inFlight);
      switch (outcome.kind) {
        case "committed":
          releaseNotifications(batch);
          deps.onCommitted?.(batch);
          pending.splice(0, owned);
          held.splice(0, released);
          break;
        case "notCommitted": {
          if (outcome.cause instanceof PersistenceWriteRefused) throw outcome.cause;
          const reason = errorMessage(outcome.cause);
          throw new Error(`Session tree batch was not committed: ${reason}`);
        }
      }
    }
    // Held work commits only once the turn releases: at its end, or while
    // the writer is idle. Its record settles the exchange it answers, so in
    // the middle of a turn it would sit between a tool result and the
    // model's answer, which the model would read as the person's words; its
    // cell is durable, so it can wait. Nor does it land behind a tool call
    // that awaits its result, not even at a turn's end, as a held notice
    // can: a stop that suspends a turn on a question ends the turn while the
    // question stays open, and the person's answer must follow the call.
    if (options.release !== true && phase !== "idle") return;
    if (questionWaits || awaitsToolResults(batch.at(-1) ?? tail)) return;
    while (heldOperations.length > 0) {
      const operation = heldOperations[0];
      if (!operation) return;
      // What follows once the operation's record is durable.
      let landed: (() => void | Promise<void>) | undefined;
      try {
        const result = await operation.commit();
        if (result.kind === "retained") return;
        if (result.kind === "refused") {
          const outcome = await tree.appendMessages([result.notice], [result.noticeId], [result.retire]);
          if (outcome.kind === "notCommitted") throw outcome.cause;
          landed = () => { operation.landed?.(); };
        } else {
          landed = async () => { await result.dispatch(); operation.landed?.(); };
        }
      } catch (error) {
        // A failure the module did not state as a refusal never fails the
        // save point: the turn still ends at idle, and no later drain retries
        // the operation forever. Its cell stays, so a later Resume can try
        // it again.
        log.error("held operation commit failed", { kind: operation.kind, key: operation.key, errorName: error instanceof Error ? error.name : typeof error });
      }
      heldOperations.shift();
      await landed?.();
    }
  }

  function releaseNotifications(messages: readonly ConversationMessage[]): void {
    for (const message of messages) {
      if (message.kind !== "user") continue;
      for (const key of message.backgroundNotificationIds ?? []) deps.releaseBackgroundNotification?.(key);
    }
  }

  /** Names the entry of each background notification and of each message
   *  from another session by its cell key, so a later delivery of the same
   *  input finds it committed and adds nothing.
   *  A key the tree or an earlier message of the batch already names keeps a
   *  fresh id: a notification the loop already read commits as it was read,
   *  and never fails the save point on a duplicate entry id. */
  async function notificationEntryIds(batch: readonly ConversationMessage[], ids: readonly (string | undefined)[]): Promise<(string | undefined)[]> {
    const named: (string | undefined)[] = [];
    for (const [index, message] of batch.entries()) {
      const key = message.kind === "user" ? heldEntryKey(message) : undefined;
      const fresh = key !== undefined && ids[index] === undefined && !named.includes(key) && await tree.getEntry(key) === undefined;
      named.push(fresh ? key : ids[index]);
    }
    return named;
  }

/** The cell key that names the entry of one held user message: the hold of
 *  its one background notification, or the hold of its one message from
 *  another session, so a replay of either delivery converges on one entry. */
function heldEntryKey(message: Extract<ConversationMessage, { kind: "user" }>): string | undefined {
  if (message.backgroundNotificationIds?.length === 1) return message.backgroundNotificationIds[0];
  if (message.dispatchIds?.length === 1) return message.dispatchIds[0];
  return undefined;
}

/** A commit held behind the running turn: a notice with its text, or a
 *  turn-end record whose text waits for the results that land ahead of it. */
type HeldCommit =
  | { readonly message: ConversationMessage; readonly id?: string }
  | { readonly turnEnd: TurnInterruption; readonly id: string; readonly inFlight: readonly InFlightWrite[] };

function turnEndRecord(by: TurnInterruption, tail: readonly TurnEndEntry[]): ConversationMessage {
  return { kind: "user", content: interruptedTurnMessage(by, cutRunningToolCall(tail)), origin: "system" };
}

/** The turn owner closes its own exchange (ARCH-SESSIONS-053): when the
 *  batch places another entry after tool calls that still have no result,
 *  the turn moved on and will never run them, so each gets an explicit
 *  not-run result right before that entry. A protected call (a question, a
 *  linked workflow) is left to its own owner, and the write gate then holds
 *  the entry behind it. Display-only records stand outside the exchange.
 *  `batch` and `ids` are parallel and change together. */
function closeAbandonedCalls(
  lastExchange: readonly ConversationEntry[],
  batch: ConversationMessage[],
  ids: (string | undefined)[],
  protectedToolUseIds: ReadonlySet<string>,
): void {
  let open = unansweredCalls(lastExchange.flatMap((entry) => entry.kind === "message" ? [entry.message] : []));
  for (let index = 0; index < batch.length; index += 1) {
    const message = batch[index];
    if (!message || (message.kind === "system" && message.displayOnly === true)) continue;
    if (message.kind === "toolResult") {
      open.delete(message.toolUseId);
      continue;
    }
    const notRun = [...open.values()].filter((use) => !protectedToolUseIds.has(use.id)).map((use) => notRunToolResult(use, "stopped"));
    if (notRun.length > 0) {
      log.info("turn closed calls it will never run", { calls: notRun.length });
      batch.splice(index, 0, ...notRun);
      ids.splice(index, 0, ...notRun.map(() => undefined));
      index += notRun.length;
    }
    open = unansweredCalls([message]);
  }
}

/** The calls of the last assistant message in `messages` that no later result answers. */
function unansweredCalls(messages: readonly (ConversationMessage | Extract<ConversationEntry, { kind: "message" }>["message"])[]): Map<string, { readonly id: string; readonly name: string }> {
  const open = new Map<string, { readonly id: string; readonly name: string }>();
  for (const message of messages) {
    if (message.kind === "assistant" && Array.isArray(message.content)) {
      open.clear();
      for (const block of message.content) if (block.type === "tool_use") open.set(block.id, block);
    } else if (message.kind === "toolResult") {
      open.delete(message.toolUseId);
    }
  }
  return open;
}

/** An uncommitted message as the turn-end readers see an entry. */
function tailEntry(message: ConversationMessage, id = ""): TurnEndEntry {
  return { kind: "message", id, message };
}

/** The shape both a pending message and a committed entry's message share,
 *  which is all the exchange-boundary test reads. */
interface MessageTail {
  readonly kind: string;
  readonly content: string | ReadonlyArray<{ readonly type: string }>;
}

/** A tool call whose results have not been committed yet: the one message a
 *  held notice must not follow, because the results must. */
function awaitsToolResults(message: MessageTail | undefined): boolean {
  return message?.kind === "assistant"
    && typeof message.content !== "string"
    && message.content.some((block) => block.type === "tool_use");
}

/** The newest committed entry that takes part in an exchange: a display-only
 *  record can follow a call that still awaits its results. */
async function committedTail(conversationTree: ConversationTree): Promise<MessageTail | undefined> {
  const tail = (await conversationTree.getBranchTail((chunk) => chunk.some((entry) => !isDisplayOnly(entry)))).findLast((entry) => !isDisplayOnly(entry));
  return tail?.kind === "message" ? tail.message : undefined;
}

function isDisplayOnly(entry: ConversationEntry): boolean {
  return entry.kind === "message" && entry.displayOnly === true;
}

  return {
    commitUserTurn,
    commitTurnEnd,
    commitQueuedUserInput,
    commitHeldInput,
    acceptRetainedOperation,
    beginTurn,
    endTurn,
    enqueueMessage,
    holdsCommit: (id) => held.some((commit) => commit.id === id),
    suspendPending,
    settleSuspendedTurn,
    flushSavePoint,
    pendingCount: () => pending.length,
    captureRawLiveMessages: () => tree.captureRawLiveMessages(),
  };
}
