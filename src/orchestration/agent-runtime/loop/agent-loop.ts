// Agent turn state machine: stream collection, compaction, tool execution. Input arrives through `options.inputSource`; observers are notified at lifecycle moments and may enqueue back into the source.
import { liveExecutionCwd } from "../types.js";
import { Effect, Exit, Scope } from "effect";
import { mergeAbortSignals } from "../../../infra/timing/abort.js";
import type { AgentLoopInput } from "../../../infra/substrate/events/agent-loop-events.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { BUDGET_STOP_LIMIT, createLoopTurnBudget, runBudgetExhaustionTurn } from "./budget-exhaust.js";
import { attemptContextOverflowRecovery, type PlannedCompactionOperation } from "../compaction/triggers.js";
import { captureForkMessages, recordInterruptedTurn, seedAgentLoopTurn } from "./turn/agent-loop-history.js";
import { createPendingWorkNudge } from "./nudges/pending-work-nudge.js";
import { agentLoopTransition as loopTransition, createAgentRunTally, initialAgentLoopState as initialLoopState, openWaitFor, OUTPUT_OVERFLOW_CONTINUATION_LIMIT, tallyToolResults } from "./agent-loop-state.js";
import { createHandoffTracker, HANDOFF_OWED_NOTICE } from "./closure/agent-loop-handoff.js";
import { PersistenceWriteRefused } from "../../../infra/substrate/store/event-store-types.js";
import { createContentFilterRecovery } from "./turn/agent-loop-content-filter.js";
import { createAgentLoopToolContext } from "./tool-calls/agent-loop-tool-context.js";
import { hasAssistantOutput } from "./turn/assistant-output.js";
import { createSettledBatchObservation, createWaitToolPolicy, restoreAgentLoopWait } from "./agent-loop-wait.js";
import { endsOpenWait, type OpenWaitInput } from "../../session/conversation/turn-end-record.js";
import { finalReplyText, hasLiveBackgroundWork, inputClosedTerminal, missingHandoffReminder, remindUnfinishedTasks, resolveAgentLoopClosureMode } from "./closure/agent-loop-closure.js";
import { streamAssistantTurn, type AssistantTurnRequest } from "./turn/assistant-turn-stream.js";
import { openRequestPreparation } from "./turn/request-preparation.js";
import { createTurnDispatcher, stampToolRegistration } from "./tool-calls/agent-loop-tools.js";
import { repairToolName } from "../tools/dispatch/tool-dispatch.js";
import { settleTurn, type SettledTurn } from "./tool-calls/agent-turn-settlement.js";
import { openStandaloneTurn, type OwnedTurn } from "./turn/run-lifecycle.js";
import type { AssistantTurnResult } from "./turn/assistant-turn-result.js";
import { createAssistantMessageSettlement } from "./turn/assistant-message-settlement.js";
import { createToolResultCommit } from "./tool-calls/agent-loop-result-commit.js";
import { createAgentLoopCompactionState } from "./agent-loop-compaction-state.js";
import { consumeAgentLoopMessageInput, consumeAgentLoopResumeInput } from "./agent-loop-input.js";
import { consumeAgentLoopInput, createAgentLoopInputWaiter } from "./agent-loop-input-consumer.js";
import type { AgentLoopOptions, AgentLoopTerminal } from "../agent-loop-types.js";
import { createReplyNudge, SILENT_REPLY_NUDGE } from "./reply-nudge.js";
import { createTurnContext } from "../request/prompt/agent-loop-turn-context.js";
import { createRunEndProcessNotice } from "./nudges/run-end-process-notice.js";
import { createCleanupReminders } from "./nudges/cleanup-reminders.js";
import { createContextAdmission } from "../compaction/compaction-policy.js";
import type { ToolCall } from "../llm/types.js";
import { planRefusalSubstitution } from "../llm/history/content-substitution.js";
import { createStreamedEditTurn } from "./tool-calls/streamed-edit-turn.js";
import { prepareLocalTokenizer } from "../../../infra/providers/local-tokenizer.js";
import { trackTurnHop } from "./turn-hop.js";

const log = Log.create({ service: "agent-loop" });
// oxlint-disable-next-line eslint/complexity -- boundary: one loop owns ordered provider-request, compaction, tool, and lifecycle state.
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopTerminal> {
  await prepareLocalTokenizer();
  const { instruction, handoff, signal, lifecycle, persistence } = options;
  // The run's one publisher, which every event of the run passes, a streamed
  // chunk included, and which alone decides a context measurement: it
  // states the trigger of the next automatic reset, so a client shows the
  // distance that the plan owner decides, never its own reading of the
  // configured count, and a run that hides its context usage drops it.
  const onEvent: AgentLoopOptions["onEvent"] = (event) => {
    if (event.kind !== "context_update") return options.onEvent(event);
    if (options.hidesContextUsage) return;
    options.onEvent({ ...event, compactionTriggerTokens: compactionState.effectiveTrigger() });
  };

  // Human-facing loops only: a subagent's text is delivered to its dispatcher.
  const replyNudge = createReplyNudge(options.humanFacing === true);
  // Every request of the loop is built through the run's one request preparation, as a pre-start's is.
  const preparation = await openRequestPreparation(options, {
    history: persistence.history, onUserMessage: options.onUserMessage, onSystemMessage: options.onSystemMessage, onEvent,
    flush: options.flushCanonicalMessages,
    assistantContentCommitted: (visible) => replyNudge.assistantContentCommitted(visible),
    admitsProviderMessages: () => !handoffTracker.isHandingOff,
  });
  const { pushMessage, pushAssistant, pushUser, pushToolResults, requestContext, appendRequestEntries, initialInteractionProfile } = preparation;
  const snapshotConversation = () => captureForkMessages(preparation.messages, persistence.captureCommittedForkMessages);
  const turnHop = trackTurnHop(() => preparation.messages);
  // Tool batches open it per request, dispatch tools hold the results that they size, and delivered input is charged to it.
  const contextAdmission = createContextAdmission(() => ({ promptTokens: contextAnchor.estimate(), contextLimit: preparation.planned.contextLimit }));
  const { surface, toolContext, prepareCurrentPrompt } = createAgentLoopToolContext({
    options,
    signal,
    attempt: () => preparation.planned,
    handoff: handoff ? { onContent: handoff.onContent, ...(handoff.onRejected ? { onRejected: handoff.onRejected } : {}), readCommandEvidence: handoff.readCommandEvidence, readToolResults: handoff.readToolResults } : undefined,
    snapshotConversation,
    contextAdmission,
    turnHasVisibleText: replyNudge.turnHasVisibleText,
    turnHop: turnHop.current, conversationHistory: () => preparation.messages,
  });

  const tally = options.tally ?? createAgentRunTally();
  const priorLLMCalls = options.priorLLMCalls ?? 0;
  // A maintenance start whose last turn waits for the person starts in that wait.
  const seededPersonWait = lifecycle?.maintenance?.personWait;
  let state: typeof initialLoopState = { ...initialLoopState, llmCalls: priorLLMCalls, ...(seededPersonWait ? { personWait: seededPersonWait } : {}) };
  let budgetStops = 0;
  const turnContext = createTurnContext(options.initialRequestContext, preparation.messages);
  // The surface a manual compaction admitted. The request that follows at
  // once reuses it. A park or a person turn discards it, so the request after
  // either admits again and reads what changed before the person's turn.
  let admittedRequest: Awaited<ReturnType<typeof surface.resolve>> | undefined;
  // An agent of a workflow is held once, when it starts: only the first
  // request of this life can share a cold prefix with a sibling. Every later
  // request carries the agent's own messages and already finds its tools and
  // system prompt in the cache.
  let startPrefixHold = options.promptPrefixHold;
  const handoffRequired = handoff !== undefined;
  const turnBudget = createLoopTurnBudget(options.maxLLMCalls, handoffRequired, options.turnBudgetOverride);
  const cleanupReminders = createCleanupReminders(options, handoffRequired);
  const handoffTracker = createHandoffTracker({ background: options.background?.tasks, reminder: cleanupReminders.atHandoff, onStarted: lifecycle?.onHandoffStarted });
  const contentFilter = createContentFilterRecovery({ providerSessionKey: options.providerSessionKey, pushUser, onSystemMessage: options.onSystemMessage });
  const pendingWorkNudge = createPendingWorkNudge({ providerSessionKey: options.providerSessionKey, pushUser });
  const runEndProcessNotice = createRunEndProcessNotice();

  const contextAnchor = requestContext.anchor;
  const compactionState = createAgentLoopCompactionState({
    options, messages: () => preparation.messages, surface, requestContext, initialInteractionProfile, prepareCurrentPrompt,
    selectAttempt: (attempt) => { preparation.planned = attempt; }, attempt: () => preparation.planned,
    admitSurface: (next) => { admittedRequest = next; },
    withinTurnBudget: (requestsAhead) => turnBudget.max === undefined || state.llmCalls + requestsAhead <= turnBudget.max,
    carryTurnEnd: () => state.personWait?.turnEnd === "recorded",
    setMessages: (next) => { preparation.messages = next; turnContext.reset(); options.onContextReset?.(); },
    turnContext: turnContext.standing,
    onEvent,
    pushUser, pushMessage, onUserMessage: options.onUserMessage,
    checkpoint: options.checkpoint,
    recallAvailable: () => surface.current().usableToolNames.has("recall"),
  });
  const { prepareCompactedHistory, canCompact, canPlan } = compactionState;

  const messageInputEffects: Parameters<typeof consumeAgentLoopMessageInput>[3] = {
    clearRequestContext: turnContext.end,
    logicalTurnStarted: (origin) => {
      lifecycle?.onLogicalTurnStarted?.({ origin, reason: "queued_input" });
      if (origin === "user") { admittedRequest = undefined; pendingWorkNudge.reset(); batchObservation.reset(); }
      state = loopTransition.logicalTurnStarted(state, origin);
    },
    pushUser, admit: contextAdmission.admit,
    visibleReplyRequired: () => replyNudge.visibleReplyRequired(),
  };

  const consumeLoopInput = (input: AgentLoopInput | null | undefined, inputOptions?: Parameters<typeof consumeAgentLoopInput>[2]): Promise<"empty" | "continue"> =>
    consumeAgentLoopInput(input, {
    turnHop,
    canCompact: canPlan,
    refuseCompaction: () => options.onSystemMessage?.("Compaction is unavailable: this execution requires scoped checkpoint_read, checkpoint_replace, and checkpoint_decide tools and enough of its turn budget to save. Context has been kept.", "error"),
    consumeMessage: async (message, start, preserve) => {
      if (turnContext.hasStallNotices) await appendRequestEntries(turnContext.takeStallNotices());
      if (input?.kind === "request-context") turnContext.start(input.text);
      const consumed = await consumeAgentLoopMessageInput(message, start, preserve, messageInputEffects);
      // Input that starts the turn before the Resume does supersedes the cut.
      if (start) continuedWait = undefined;
      meetOpenWait({ ...message, content: message.text });
      return consumed;
    },
    consumeResume: async (start) => {
      const consumed = await consumeAgentLoopResumeInput(start, messageInputEffects);
      // The successor's Resume of a planned cut continues the turn with its
      // wait; a person's Resume ends the open wait.
      const continued = continuedWait;
      continuedWait = undefined;
      meetOpenWait({ kind: "resume", continuesWait: continued !== undefined });
      if (continued) state = restoreAgentLoopWait(state, continued, options.background?.tasks, undefined);
      return consumed;
    },
    scheduleCompaction: compactionState.schedule,
    onCompactionContinuation: lifecycle?.onCompactionContinuation,
    }, inputOptions);

  let continuedWait = lifecycle?.continuedWait;
  const awaitNextLoopInput = createAgentLoopInputWaiter({
    runSignal: signal,
    providerSessionKey: options.providerSessionKey,
    prepareWaitForInput: options.inputSource?.prepareWaitForInput?.bind(options.inputSource),
    consume: consumeLoopInput,
    state: () => ({ turnCount: state.turn, handoffWritten: false, ...(state.wait ? { wait: state.wait } : {}), ...(state.personWait ? { personWait: state.personWait } : {}) }),
    closeWait: () => { state = loopTransition.waitClosed(state); },
    handBack: async (recordTurnEnd) => {
      state = loopTransition.turnHandedBack(state);
      if (recordTurnEnd && await recordInterruptedTurn(persistence, (record) => { preparation.messages.push(record); }, options.flushCanonicalMessages)) state = loopTransition.turnEndRecorded(state);
    },
    backgroundTasks: options.background?.tasks,
    scheduleWaitExpiry: options.scheduleWaitExpiry,
    onTurnParked: (context) => {
      admittedRequest = undefined;
      tally.parks += 1;
      return lifecycle?.onTurnParked?.({ ...context, idleCache: compactionState.parkedCache() });
    },
    onTurnResumed: () => { lifecycle?.onTurnResumed?.(); },
    currentTurn: options.currentTurn,
  });

  const replyOwed = await seedAgentLoopTurn({
    seed: options.seed, messages: preparation.messages, instruction, onUserMessage: options.onUserMessage, pushUser,
  });
  if (replyOwed) replyNudge.visibleReplyRequired();
  const closureMode = resolveAgentLoopClosureMode(handoffRequired, options.completeOnIdle !== undefined, options.inputSource?.prepareWaitForInput !== undefined);

  const park = async (work: boolean, waitSignal: AbortSignal | undefined, recordInterrupt = false): Promise<"continue" | AgentLoopTerminal> =>
    (await awaitNextLoopInput(work, waitSignal, recordInterrupt)) === "continue" ? "continue" : inputClosedTerminal(signal?.aborted);
  // A turn ended with nothing left to run: queued input wins, then the loop
  // completes, parks, or nudges per the closure mode. While the turn is the
  // person's, it parks for them first: the drains below start a turn for any
  // input, and only the waiter's rule tells which input the person gave.
  const resolveTurnEnd = async (waitSignal: AbortSignal | undefined, decision?: string): Promise<"continue" | AgentLoopTerminal> => {
    const interruption = () => signal?.aborted ? { kind: "aborted" } as const : waitSignal?.aborted ? parkForPerson("record") : null;
    let interrupted = interruption(); if (interrupted) return await interrupted;
    if (state.personWait) return parkForPerson();
    const pending = await consumeLoopInput(options.inputSource?.drainPending()); interrupted = interruption();
    if (interrupted) return await interrupted;
    if (pending === "continue") return "continue";
    closeSpentWait();
    if (!state.wait && hasLiveBackgroundWork(options.background?.tasks) && options.inputSource?.prepareWaitForInput) {
      const runtimeWaitSeconds = await pendingWorkNudge.turnEndedWithoutWait(state.turn);
      if (runtimeWaitSeconds === undefined) return "continue";
      state = loopTransition.waitOpened(state, openWaitFor(runtimeWaitSeconds));
    }
    // Completion incorporates every settled result.
    if (closureMode === "oneshot") {
      if (hasLiveBackgroundWork(options.background?.tasks) && options.inputSource?.prepareWaitForInput) return park(true, waitSignal);
      // A task may have settled between the drain above and the count read;
      // its notification is already enqueued, so re-drain before completing.
      const finalPending = await consumeLoopInput(options.inputSource?.drainPending()); interrupted = interruption();
      if (interrupted) return await interrupted;
      if (finalPending === "continue") return "continue";
      // A rejected admission reads as a refusal, as the shell reads it.
      const persistable = await Promise.resolve(toolContext.admitPersistentProcess?.()).catch(() => false) === true;
      const notice = persistable ? runEndProcessNotice(options.background?.tasks.processRecords() ?? [], options.providerSessionKey) : undefined;
      if (notice) { await pushUser(notice); return "continue"; }
      if (options.completeOnIdle?.seal?.(decision ?? finalReplyText(preparation.messages)) === false) return park(false, waitSignal);
      return { kind: "completed" };
    }
    const reminder = missingHandoffReminder(closureMode, options.inputSource?.prepareWaitForInput !== undefined, hasLiveBackgroundWork(options.background?.tasks), surface.current().tools);
    if (reminder) {
      log.warn("turn ended without a handoff; injecting a reminder instead of parking", { turnCount: state.turn, providerSessionKey: options.providerSessionKey });
      await pushUser(reminder);
      return "continue";
    }
    return park(state.wait !== undefined, waitSignal);
  };
  // An open wait with no awaited work left has nothing to wake it: an
  // interrupt of the agent's own child, for one, ends that work without a
  // notification (`awaitedTaskCount`). It ends here instead of parking.
  const closeSpentWait = (): void => {
    if (state.wait && !hasLiveBackgroundWork(options.background?.tasks)) state = loopTransition.waitClosed(state);
  };
  const meetOpenWait = (input: OpenWaitInput): void => {
    if (state.wait && endsOpenWait(input, state.wait.replyWaitIds, (id) => options.background?.tasks.holdsWait(id) === true)) state = loopTransition.waitClosed(state);
  };
  // An interrupt gives the person the turn. The waiter records the turn end
  // first, in the tree and in this loop's history alike, so a live resume and
  // one after a restart read the same past; an interrupt that cuts a park on
  // background work takes the same record inside the waiter. Background
  // notifications still enter canonical history, but only a person's message
  // or Resume authorizes another model request.
  const parkForPerson = async (afterInterrupt?: "record"): Promise<"continue" | AgentLoopTerminal> => {
    if (!options.inputSource?.prepareWaitForInput) return { kind: "interrupted" };
    return park(false, signal, afterInterrupt === "record");
  };
  // One-shot reactive-overflow guard viewed over LoopState: acquiring it is
  // the overflowRecoveryStarted transition; logicalTurnStarted and a served
  // response reset it.
  const overflowGuard = {
    tryAcquire: (): boolean => {
      if (state.overflowRecoveryAttempted) return false;
      state = loopTransition.overflowRecoveryStarted(state);
      return true;
    },
  };
  // Wait-shaped calls (the `process` wait action or a no-op bash placeholder)
  // execute as ordinary tool calls, so every provider transcript carries a
  // result for every call: a transport with server-side response state (the
  // ChatGPT backend) permanently rejects a conversation whose recorded
  // function_call lacks an output, so no call may be erased after the fact.
  // What a wait means is settled only after the turn's tool batch, when
  // same-turn dispatches are guaranteed registered. Work still in flight:
  // mark the turn as a deliberate wait so the park that follows waits on
  // background work. Nothing in flight: nothing would ever wake a park, so
  // answer with a silent wait_notification that re-drives the loop instead.
  // Wrapped, never passed as a method reference: the InputSource
  // implementations are classes whose enqueue methods read `this`.
  const enqueueRuntimeNotice = (text: string) => options.inputSource?.enqueueRuntimeNotice?.(text);
  const batchObservation = createSettledBatchObservation(createWaitToolPolicy(
    () => hasLiveBackgroundWork(options.background?.tasks),
    (seconds, replyWaitIds) => { pendingWorkNudge.reset(); state = loopTransition.waitOpened(state, openWaitFor(seconds, replyWaitIds)); },
    enqueueRuntimeNotice,
    (toolUseId) => options.background?.tasks.holdsWait(toolUseId) === true,
  ), enqueueRuntimeNotice, () => lifecycle?.onToolBatchSettled?.());
  // Every turn is owned: the run's lifecycle opens it as a scoped child of the
  // run fiber, so ESC interrupts that child and a run abort closes it from
  // above. A loop driven without a lifecycle gets a standalone turn of the same
  // shape, so there is no second, unowned settlement path.
  const openTurn = (): OwnedTurn => options.currentTurn?.beginTurn() ?? openStandaloneTurn();
  // Logical-turn end only: a tool batch that continues the loop is not a turn
  // end. The chat closes its conversation writer's turn and its transcript
  // turn here, and workflow observers nudge here, so firing it mid-loop splits
  // one turn in two. Per-request durability rides flushCanonicalMessages instead.
  const endCompletedTurn = (contentRefused = false): Promise<void> =>
    Promise.resolve(lifecycle?.onTurnEnded?.({ handoffWritten: false, turnCount: state.turn, ...(contentRefused ? { contentRefused: true } : {}), runtimeConfig: surface.current().runtimeConfig }));
  // A model turn finished with nothing left to run. Every human message gets
  // visible reply text before the loop goes quiet: a silent park would leave
  // the user staring at nothing while the model's answer sits in a thinking
  // block. The nudged request settles the same user input, so it runs inside
  // the logical turn, before its end, and its writes stay in that turn. Any
  // other finish ends the turn, and resolveTurnEnd drains what the end's
  // observers enqueued.
  const finishTurn = async (turnSignal: AbortSignal, contentRefused = false): Promise<"continue" | AgentLoopTerminal> => {
    if (closureMode === "park" && !turnSignal.aborted && replyNudge.consumeNudge()) {
      log.info("silent reply while user awaits; injecting reply nudge instead of ending the turn", { turnCount: state.turn, providerSessionKey: options.providerSessionKey });
      await pushUser(SILENT_REPLY_NUDGE);
      return "continue";
    }
    closeSpentWait();
    // Like the reply nudge, the reminded request settles the same input, so it runs inside the logical turn.
    // A turn that waits on its own work has not ended.
    const cleanup = turnSignal.aborted || state.wait ? undefined : await cleanupReminders.atTurnEnd();
    if (cleanup) { await pushUser(cleanup); return "continue"; }
    const reminder = turnSignal.aborted || state.wait || state.personWait ? undefined : await remindUnfinishedTasks(options, preparation);
    if (reminder?.kind === "retry") return "continue";
    if (!state.wait || closureMode !== "handoff") await endCompletedTurn(contentRefused);
    return resolveTurnEnd(turnSignal, reminder?.text);
  };
  // What follows the compaction a plan asked for, whether its checkpoint
  // request saved the notes or overflowed the context, which resets it all
  // the same: a cut of the run or of the turn, the next request, or the end
  // of a maintenance start's work, which parks where the last turn ended.
  const afterPlannedCompaction = async (operation: PlannedCompactionOperation, interruptSignal: AbortSignal, turnSignal: AbortSignal): Promise<"continue" | AgentLoopTerminal> => {
    if (signal?.aborted) return { kind: "aborted" };
    if (interruptSignal.aborted) return parkForPerson("record");
    if (operation.after === "continue") return "continue";
    // A compaction runs no turn of the person's: while the turn is theirs it
    // records no turn end, and the turn end parks for them again.
    if (state.personWait) return resolveTurnEnd(turnSignal);
    if (operation.kind === "idle") {
      await endCompletedTurn();
      return resolveTurnEnd(turnSignal);
    }
    return finishTurn(turnSignal);
  };

  let terminal: AgentLoopTerminal;
  execution: try {
  const initialInput = options.inputSource?.drainPending();
  const restoredWait = lifecycle?.restoredWait;
  // The restored wait opens before the input queued at the start, so that
  // input meets it as it would meet the live wait: only a wake, a person's
  // message, or their Resume ends it. Input that starts a request owes no
  // nothing-pending notice.
  const restoreNotices: string[] = [];
  if (restoredWait && !restoredWait.woken && !state.personWait) state = restoreAgentLoopWait(state, restoredWait, options.background?.tasks, (text) => { restoreNotices.push(text); });
  const initialConsumed = await consumeLoopInput(initialInput, lifecycle?.maintenance ? { compactAfter: "park" } : {});
  if (initialConsumed === "empty" && !restoredWait?.requestOwed) for (const notice of restoreNotices) enqueueRuntimeNotice(notice);
  // A maintenance start parks or completes after its input without a request.
  if (!restoredWait?.requestOwed && initialConsumed === "empty" && (restoredWait || ((initialInput?.kind === "compact" || initialInput?.kind === "hold") && lifecycle?.maintenance))) {
    // A restored wait has no preceding request to own its interrupt signal.
    const waitingTurn = state.wait ? openTurn() : undefined;
    const end = await resolveTurnEnd(mergeAbortSignals(signal, waitingTurn?.signal)).finally(() => waitingTurn?.end());
    if (end !== "continue") return end;
  }
  // A run that continues the cut turn with no Resume input, as a child's
  // continuation does, takes the continued wait before its first request.
  if (continuedWait && !state.personWait) {
    state = restoreAgentLoopWait(state, continuedWait, options.background?.tasks, undefined);
    continuedWait = undefined;
  }

  while (true) {
    state = loopTransition.turnStarted(state);
    turnBudget.adopt(state.llmCalls);

    if (!handoffTracker.isHandingOff && !compactionState.hasPlanned() && (await consumeLoopInput(options.inputSource?.drainPending())) === "continue") continue;

    if (signal?.aborted) {
      compactionState.discard();
      log.info("agent loop aborted by signal");
      return { kind: "aborted" };
    }

    // Every request advertises the surface planned for it, and everything that
    // request settles against reads this one pinned surface: the provider
    // schemas below, the dispatcher that runs what the model calls back, and
    // the audit's omission evidence. A capability the user changed while this
    // loop was parked lands here, on the next request.
    const requestSurface = admittedRequest ?? await surface.resolve();
    admittedRequest = undefined;
    if (compactionState.isIdle() && (requestSurface.runtimeConfig.idleCompaction === false || requestSurface.runtimeConfig.proactiveCompactionThreshold === 0)) {
      compactionState.discard();
      const end = await resolveTurnEnd(signal);
      if (end === "continue") continue;
      return end;
    }
    const {
      requestRoute, requestClient, interactionProfile, providerRequest,
      toolExecutionGate, turnEffort, contextTokens,
    } = await preparation.openCycle({
      surface: requestSurface, signal, context: () => replyNudge.consumeRequestContext(turnContext.take()),
    });
    if (!handoffTracker.isHandingOff && canPlan() && !compactionState.hasPlanned() && !state.overflowRecoveryAttempted && preparation.messages.length > 0
      && await compactionState.automaticResetDue(contextTokens, preparation.planned.contextLimit, requestSurface.runtimeConfig.proactiveCompactionThreshold)) {
      compactionState.schedule({ kind: "automatic", after: "continue" });
    }
    await compactionState.announce();
    // Every provider request is authorized by one host-owned save point after
    // all queued and synthetic input for that request has entered the tree.
    await options.flushCanonicalMessages?.();

    if (!handoffTracker.isHandingOff && turnBudget.max !== undefined && state.llmCalls >= turnBudget.max) {
      log.info("hard cap reached; forcing a final summary turn", { llmCallCount: state.llmCalls, maxLLMCalls: turnBudget.max });
      // The forced handoff is a turn, so it settles inside an owned turn child
      // exactly like every other turn: one execution vehicle, not two.
      const ownedTurn = openTurn();
      const budgetSignal = mergeAbortSignals(signal, ownedTurn.signal);
      let budgetInterrupted = false;
      try {
        // Handoff admits no owned work that still runs or whose result is undelivered, so the turn waits for it first.
        if (hasLiveBackgroundWork(options.background?.tasks) && options.inputSource?.prepareWaitForInput) {
          if ((await awaitNextLoopInput(true, budgetSignal)) === "continue") continue;
          return inputClosedTerminal(signal?.aborted);
        }
        const exhausted = await runBudgetExhaustionTurn({
          signal: budgetSignal, onEvent, handoffTracker, toolOutputs: preparation.toolOutputs,
          onLoginWait: lifecycle?.onLoginWait,
          // oxlint-disable-next-line eslint/no-loop-func -- the budget turn awaits every capture before this loop can advance
          captureRequest: async (summaryAttempt) => {
            // Each exhaustion step is a model request of the run, so the run's count includes it.
            state = loopTransition.llmCallStarted(state);
            const capturedSurface = summaryAttempt === 1 ? requestSurface : await surface.resolve();
            const captured = summaryAttempt === 1
              ? { requestClient, providerRequest, interactionProfile, requestRoute, toolExecutionGate }
              : await preparation.prepareVariant(capturedSurface, signal);
            if (summaryAttempt > 1) requestContext.prepareCycle(capturedSurface, preparation.planned);
            return {
              client: captured.requestClient, request: captured.providerRequest, interactionProfile: captured.interactionProfile,
              providerOptions: captured.requestRoute.providerOptions,
              cacheRetentionPolicies: capturedSurface.runtimeConfig.cacheRetentionPolicies,
              tools: capturedSurface.tools, executionAdmission: capturedSurface.executionAdmission,
              ...(captured.toolExecutionGate ? { toolExecutionGate: captured.toolExecutionGate } : {}),
              materializeCandidatePolicy: requestContext.prepare, appendEntries: appendRequestEntries,
              prepareOutgoing: async (attempt) => {
                preparation.planned = attempt;
                await preparation.appendProviderMessages(attempt);
                const prepared = capturedSurface.prepareAttempt(attempt);
                const outgoing = requestContext.variant(prepared);
                return {
                  messages: outgoing.messages, prepared,
                  staleMasking: outgoing.mask.staleMasking, toolHistoryProjection: outgoing.toolHistoryProjection,
                  messageCount: outgoing.messages.length, estimatedContextTokens: outgoing.snapshot.messageTokens + prepared.attemptStaticTokens,
                  imageLimitCut: preparation.imageLimitCut,
                };
              },
            };
          },
          requestAudit: options.requestAudit, turnOrdinal: state.turn + 1,
          usageSettlement: options.usageSettlement,
          waitForEventCapacity: options.waitForEventCapacity,
          cacheRetention: options.cacheRetention,
          providerSessionKey: options.providerSessionKey, promptCacheKey: options.promptCacheKey, artifactScopeId: options.artifactScopeId,
          maxLLMCalls: turnBudget.max, handoffConfigured: handoffRequired, toolContext,
          background: options.background, afterToolCall: options.afterToolCall, turn: ownedTurn,
          onTurnAssistantMessage: options.onTurnAssistantMessage,
          reserveMessageId: persistence.history.reserveId, releaseMessageId: persistence.history.releaseId,
          pushAssistant, pushUser, pushToolResults,
          flushCanonicalMessages: options.flushCanonicalMessages, awaitDurableFacts: options.awaitDurableFacts,
        });
        if (exhausted.handoffWritten) return { kind: "budget_exhausted" };
      } catch (error) {
        if (error instanceof PersistenceWriteRefused) throw error;
        if (signal?.aborted) return { kind: "aborted" };
        if (!ownedTurn.signal.aborted) throw error;
        budgetInterrupted = true;
      } finally {
        await ownedTurn.end();
      }
      if (budgetInterrupted) {
        compactionState.discard();
        const parked = await parkForPerson("record");
        if (parked === "continue") continue;
        return parked;
      }
      // The turn end gives a stop without a handoff its handoff reminders, and the next exhaustion turn runs only
      // handoff again, up to BUDGET_STOP_LIMIT stops (PI-AGENT-115, PI-AGENT-138). A started handoff ends with its refusals.
      await endCompletedTurn();
      budgetStops += 1;
      if (closureMode === "handoff" && !handoffTracker.isHandingOff && budgetStops < BUDGET_STOP_LIMIT
        && (await consumeLoopInput(options.inputSource?.drainPending())) === "continue") continue;
      return { kind: "budget_exhausted" };
    }

    const turnOrdinal = state.turn;
    const executionWhitelist = compactionState.executionWhitelist();
    replyNudge.assistantTurnStarted();
    state = loopTransition.llmCallStarted(state);
    // This turn's ordinal and call count, captured before the settlement
    // closures read them: the loop record is replaced wholesale at every
    // transition.
    const llmCallsUsed = state.llmCalls;
    const ownedTurn = openTurn();
    const interruptSignal = ownedTurn.signal;
    const requestSignal = mergeAbortSignals(signal, interruptSignal);
    try {
    const prefixHold = startPrefixHold;
    startPrefixHold = undefined;
    const prepareTurnInput = preparation.attemptInput({
        interactionProfile, reasoningEffort: turnEffort, signal: requestSignal,
        cacheRetention: options.cacheRetention, providerSessionKey: options.providerSessionKey, promptCacheKey: options.promptCacheKey,
        cacheRetentionPolicies: requestSurface.runtimeConfig.cacheRetentionPolicies,
        providerOptions: requestRoute.providerOptions,
        requestAudit: options.requestAudit, usageSettlement: options.usageSettlement,
        onEvent, waitForEventCapacity: options.waitForEventCapacity,
        reserveMessageId: persistence.history.reserveId, releaseMessageId: persistence.history.releaseId,
        turn: turnOrdinal,
    });
    const turnRequest: AssistantTurnRequest<{
      settled: SettledTurn<AssistantTurnResult>;
      policy: "continue" | AgentLoopTerminal | typeof finishTurn | undefined;
    }> = {
      client: requestClient, request: providerRequest, executionCwd: liveExecutionCwd(options), signal: requestSignal,
      onLoginWait: lifecycle?.onLoginWait,
      providerOptions: requestRoute.providerOptions,
      estimatedInputTokenClasses: () => contextAnchor.estimateInputTokenClasses(),
      onEvent,
      ...(prefixHold ? { prefixHold } : {}),
      appendEntries: appendRequestEntries,
      // oxlint-disable-next-line no-loop-func -- boundary: admitted.run serializes preparation and execution before advancing the loop.
      prepare: async (candidateAttempt) => {
      cleanupReminders.beforeRequest(); await appendRequestEntries(turnContext.takeStallNotices());
      const { input: attemptInput, snapshot: sentRequestSnapshot } = await prepareTurnInput(candidateAttempt);
      return {
        input: attemptInput,
        execute: async (candidate, fold) => {
      const servingStartedAt = Date.now();
      const turnSignal = requestSignal;
      const executionScope = Scope.forkUnsafe(ownedTurn.scope, "sequential");
      const streamedEditTurn = createStreamedEditTurn({
        service: options.streamingEditValidation, executionCwd: liveExecutionCwd(options), turnOrdinal, onEvent,
      });
      let observedCalls: readonly ToolCall[] = [];
      const handoffAdmission = handoffTracker.request();
      toolContext.refuseAfterHandoff = handoffAdmission.refuse;
      const dispatcher = createTurnDispatcher({
        tools: requestSurface.tools, executionAdmission: requestSurface.executionAdmission, toolContext, signal: turnSignal, background: options.background,
        turnScope: executionScope, committedTree: persistence.committedTree, afterToolCall: options.afterToolCall, onEvent,
        // The request is prepared, so the estimate measures its input.
        artifactScopeId: options.artifactScopeId, outputBound: contextAdmission.openRequest(),
        ...(executionWhitelist ? { executionWhitelist } : {}),
        ...(toolExecutionGate ? { toolExecutionGate } : {}),
        ...(options.requestAttribution ? { requestAttribution: options.requestAttribution } : {}),
        // The route bounds each delivered result, and the budget trailer of this turn joins one of them.
        ...(candidate.attempt.toolResultWireBytes === undefined ? {} : { toolResultWireBytes: candidate.attempt.toolResultWireBytes - turnBudget.nudge.trailerBytes(llmCallsUsed) }),
      });
      const commitAssistant = createAssistantMessageSettlement({
        interruptSignal, runSignal: signal, observedCalls: () => observedCalls,
        onTurnAssistantMessage: options.onTurnAssistantMessage, pushAssistant,
      });
      contextAnchor.emit();
      try {
      const execution = await fold({
          onHandoffStarted: handoffAdmission.start, signal: turnSignal, servedImages: dispatcher.servedImages,
          canonicalizeToolName: (name) => repairToolName(name, requestSurface.tools) ?? name,
          canonicalizeToolCall: (toolCall) => {
            streamedEditTurn.retire(toolCall.id);
            const registeredCall = stampToolRegistration(dispatcher.onToolUse(toolCall), requestSurface.registrationIds);
            observedCalls = [...observedCalls, registeredCall];
            return registeredCall;
          },
          observeToolInput: streamedEditTurn.observe,
          onStreamAbandoned: (reason) => onEvent({ kind: "stream_abandoned", reason }),
        }, async (attempt) => {
      const attemptSettled = await ownedTurn.settle<SettledTurn<AssistantTurnResult>, PersistenceWriteRefused>((publishSettlement) => settleTurn({
      dispatcher,
      turnSignal,
      stream: attempt.stream,
      commitAssistant,
      commitAssistantBarrier: (calls) => options.flushCanonicalMessages?.(new Set(calls.map((call) => call.id))) ?? Promise.resolve(),
      commitResults: createToolResultCommit((results) => pushToolResults(turnBudget.nudge.applyTrailer(results, llmCallsUsed)), options.flushCanonicalMessages),
      commitDisplayBarrier: () => options.awaitDurableFacts?.() ?? Promise.resolve(),
      closeAttempt: attempt.close,
      onEvent,
      // The provider's own terminal event, held back by the stream boundary
      // until this turn's assistant, results, and projections are durable.
      publishTerminal: (exit) => { if (!attempt.failure() && Exit.isSuccess(exit) && exit.value.terminalEvent) onEvent(exit.value.terminalEvent); },
      publishSettlement,
    }));
      const { toolCalls, usageAnchor } = attemptSettled.turn;
      state = loopTransition.responseSettled(state, attemptSettled.turn.outcome);
      if (attemptSettled.turn.outcome.kind === "ok") tally.served += 1;
      if (attemptSettled.turn.outcome.kind === "stream_error" && attemptSettled.turn.outcome.error._tag === "StreamStalled") turnContext.stalled();
      if (usageAnchor) contextAnchor.observeApiUsage(usageAnchor, sentRequestSnapshot);
      if (attemptSettled.turn.outcome.kind === "ok" && !turnSignal.aborted) compactionState.observeCache(usageAnchor, sentRequestSnapshot, candidate.attempt, servingStartedAt, candidate.prepared.cacheRetention);
      const batch = attemptSettled.batch;
      let policy: "continue" | AgentLoopTerminal | typeof finishTurn | undefined;
      if (batch.suspended || signal?.aborted) policy = { kind: "aborted" };
      else if (!interruptSignal.aborted) {
        const stagedUserContent = batch.published.flatMap((call) => call.nextUserContent ?? []);
        if (stagedUserContent.length > 0) await pushUser(stagedUserContent);
        // Its notices reach the next request with this batch's results, through the drain below.
        const batchWaits = await batchObservation.observe(toolCalls, batch.toolResults, attemptSettled.turn.outcome.kind);
        tallyToolResults(tally, batch.toolResults);
        const handoffWritten = handoffTracker.recordBatch(toolCalls, batch.toolResults, attemptSettled.turn.outcome.kind);
        const askUserIds = new Set(toolCalls.filter((call) => call.name === "ask_user").map((call) => call.id));
        if (batch.toolResults.some((result) => askUserIds.has(result.toolUseId) && result.outcome === "ok")) replyNudge.visibleTextDelivered();
        if (handoffTracker.isHandingOff) compactionState.discard();
        if (handoffWritten) policy = { kind: "completed" };
        else if (!handoffTracker.isHandingOff) {
          if (!compactionState.hasPlanned() && await consumeLoopInput(options.inputSource?.drainPending()) === "continue") policy = "continue";
          else if (!compactionState.hasPlanned() && batch.terminate) policy = (waitSignal) => resolveTurnEnd(waitSignal);
          // A wait parks after its whole batch, whatever else the batch held:
          // the other calls have run, and their results reach the model with
          // the notification that wakes the park. Another request here would
          // follow an acknowledgement that promised a park, and a model left
          // waiting on a promised notification writes one itself.
          else if (!compactionState.hasPlanned() && batchWaits) policy = finishTurn;
        }
      }
      // After handoff admission no input enters, so only a served response
      // earns another request. A text-only one first gets the owed-handoff
      // notice, so that the request ends with a user message, which every
      // provider requires. A failed request takes the outcome switch below,
      // whose errors have their own bounds.
      if (handoffTracker.isHandingOff && policy === undefined && attemptSettled.turn.outcome.kind === "ok") { if (toolCalls.length === 0) await pushUser(HANDOFF_OWED_NOTICE); policy = "continue"; }
      return {
        value: { settled: attemptSettled, policy },
        stop: policy !== undefined || compactionState.hasPlanned(),
      };
      });
      return execution;
      } finally {
        streamedEditTurn.dispose();
        await Effect.runPromise(Scope.close(executionScope, Exit.void));
      }
      },
      };
      },
    };
    const completed = await streamAssistantTurn(turnRequest);
    const { settled } = completed;
    // A turn end can park for the person, and the park can take an interrupt
    // and resume with their next message. It runs only after the provider
    // attempt settles: an attempt that outlived its answer would still carry
    // this turn's interrupted signal into the turn the message resumes.
    const policy = typeof completed.policy === "function" ? await completed.policy(requestSignal) : completed.policy;
    if (policy && policy !== "continue") {
      terminal = policy;
      break execution;
    }
    // The one park for an interruption that lands after the request answered, such as during its tools. A turn
    // that already parked settled its policy, and an interruption that ends the request parks in the catch below.
    if (policy === undefined && interruptSignal.aborted && !signal?.aborted) {
      if (settled.turn.outcome.kind === "aborted") compactionState.discard();
      const parked = await parkForPerson("record");
      if (parked === "continue") continue;
      return parked;
    }
    // A save round bounds its own truncated responses, so the overflow limit does not end it early.
    if (settled.turn.outcome.kind === "output_overflow" && state.consecutiveOutputOverflows > OUTPUT_OVERFLOW_CONTINUATION_LIMIT && !compactionState.hasPlanned()) throw settled.turn.outcome.error;
    if (policy === "continue") continue;

    const { assistantContent, toolCalls, outcome } = settled.turn;

    const stopReason = outcome.kind === "ok" ? outcome.stopReason : "unknown";
    tally.stopReason = stopReason;

    switch (outcome.kind) {
      case "aborted": {
        compactionState.discard();
        options.onConnectionState?.("connected");
        return { kind: "aborted" };
      }
      case "context_overflow": {
        if (!canCompact()) return { kind: "context_overflow" };
        const plannedOperation = compactionState.discard();
        if (plannedOperation?.kind === "idle") {
          const end = await afterPlannedCompaction(plannedOperation, interruptSignal, requestSignal);
          if (end === "continue") continue;
          return end;
        }
        const attempt = await attemptContextOverflowRecovery({
          guard: overflowGuard, turnCount: state.turn,
          messages: preparation.messages, onEvent,
          tokensBefore: requestContext.beforeCompaction(),
          contextLimit: preparation.planned.contextLimit,
          prepareCompactedHistory: () => prepareCompactedHistory({ saved: false }), after: plannedOperation?.after ?? "continue", carryTurnEnd: state.personWait?.turnEnd === "recorded",
          emitContextUpdate: () => contextAnchor.emit(), options,
        });
        if (attempt.kind === "exhausted") return { kind: "context_overflow" };
        const end = plannedOperation ? await afterPlannedCompaction(plannedOperation, interruptSignal, requestSignal) : "continue";
        if (end === "continue") continue;
        return end;
      }
      case "output_overflow": {
        if (compactionState.isIdle()) {
          // SAFETY: the one plan owner is read and cleared synchronously, without an intervening transition.
          const operation = compactionState.discard()!;
          const end = await afterPlannedCompaction(operation, interruptSignal, requestSignal);
          if (end === "continue") continue;
          return end;
        }
        if (compactionState.hasPlanned()) break;
        log.warn("output length exceeded, auto-resuming", { contentBlocks: assistantContent.length, continuation: state.consecutiveOutputOverflows });
        await pushUser("Your previous response was cut off at the output-length limit. Resume directly: no apology, no recap of what you were doing.");
        continue;
      }
      case "stream_error": {
        if (compactionState.hasPlanned()) break;
        if (outcome.error._tag === "ContentRefused") {
          const decision = planRefusalSubstitution(preparation.messages, outcome.error, preparation.planned.accessProvider);
          if (decision) {
            await pushMessage(decision);
            continue;
          }
        }
        throw outcome.error;
      }
      case "incomplete": break;
    }

    const okResults = new Set(settled.batch.toolResults.flatMap((result) => result.outcome === "ok" ? [result.toolUseId] : []));
    const checkpoint = compactionState.settle(outcome.kind === "ok", toolCalls.map((call) => ({ name: call.name, input: call.input, ok: okResults.has(call.id) })));
    if (checkpoint) {
      await compactionState.applyCheckpoint(checkpoint, requestSignal, interruptSignal);
      const end = await afterPlannedCompaction(checkpoint.operation, interruptSignal, requestSignal);
      if (end === "continue") continue;
      return end;
    }
    // A save round that has not saved yet asks again, also after a text-only or failed response.
    if (compactionState.hasPlanned()) continue;

    const filtered = await contentFilter.observe({ stopReason, hadToolCalls: toolCalls.length > 0, turnCount: state.turn });
    if (filtered === "retry") continue;

    // A one-shot single request that may call no tool, such as a side call,
    // ends on its answer: its refused calls cannot earn it another request.
    if (toolCalls.length === 0 || (closureMode === "oneshot" && options.maxLLMCalls === 1 && requestSurface.usableToolNames.size === 0)) {
      log.debug("response completed", { stopReason, turnCount: state.turn, hadOutput: hasAssistantOutput(assistantContent), toolCalls: toolCalls.length, executableTools: requestSurface.tools.size, providerSessionKey: options.providerSessionKey });
      const end = await finishTurn(requestSignal, filtered === "refused");
      if (end === "continue") continue;
      return end;
    }
    } catch (error) {
      if (error instanceof PersistenceWriteRefused) throw error;
      if (signal?.aborted) return { kind: "aborted" };
      if (!interruptSignal.aborted) throw error;
      compactionState.discard();
      const parked = await parkForPerson("record");
      if (parked === "continue") continue;
      return parked;
    } finally {
      await ownedTurn.end();
    }
  }
  } finally {
    Object.assign(tally, { turns: state.turn, requests: state.llmCalls - priorLLMCalls }); await cleanupReminders.close();
  }
  return terminal;
}
