import { probeLoopUnit, trackLoopSpan } from "../../../../infra/diagnostics/event-loop-lag.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { createRuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-factory.js";
import type { RuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-types.js";
import { createHandoffObserver } from "../../../../workflows/shared/handoff-observer.js";
import type { Agent, AgentRunResult, OmitAgentOptions, RunnableAgentOptions } from "../../../agent-runtime/types.js";
import { deriveChildRuntimeSurfaces } from "../../../agent-runtime/tools/dispatch/tool-registry.js";
import { mergeAbortSignals } from "../../../../infra/timing/abort.js";
import type { RetryState } from "../../../agent-runtime/llm/retry-budget.js";
import { createAgentGeneration } from "../../../agent-runtime/runner/turn-host/host.js";
import { AgentTurnAborted } from "../../../agent-runtime/runner/turn-host/agent-turn-types.js";
import { createSubagentRunInputs } from "./run-inputs.js";
import type { BackgroundWorkResult, EndedWorkResult } from "../../../session/control/background-work/background-work-types.js";
import type { ModuleRuntimes } from "../../../../infra/definitions/modules/module-runtime.js";
import { createChildBackgroundExecution } from "./child-background.js";
import { isReadOnlyPersona } from "../../../agent-runtime/request/prompt/persona-tool-rules.js";
import { continuedTurnBudgetNotice, SUBAGENT_HANDOFF_SCHEMA } from "./prompts.js";
import { publicationHandoff, publicationScope } from "./publication.js";
import { recordSubagentCompletion } from "./run-recorder.js";
import { buildSubagentPaused } from "../history/subagent-run-fact-writers.js";
import { interruptedTurnEnd, isRuntimeInterruption, CONTINUATION_MESSAGES } from "../../../session/conversation/turn-end-record.js";
import { publishLiveParentResult, reconcileParentCompletion } from "./parent-delivery.js";
import { HandoffCorrectionExhausted } from "../../../agent-runtime/handoff-correction-exhausted.js";
import { maxLLMCallsOf } from "../../../../infra/definitions/turn-budget.js";
import { createRefusedHandoff } from "../../../agent-runtime/tools/sessions/handoff-tool-schema.js";
import {
  deliveredHandoffResult,
  failedRunResult,
  resolveSubagentResult,
  usageFromStats,
  type SubagentResultContext,
} from "./result/result-resolver.js";
import { createFilteredSubagentStream, createSubagentStats } from "./result/stream-filter.js";
import { createSubagentTurnLog } from "./result/work-log.js";
import { resultCharBudget } from "./result/result-budget.js";
import type { ChildSlotReservation } from "../../../agent-runtime/request/module-services/child-slot-registry.js";
import { withCapabilityGrant } from "../../../agent-runtime/tools/types.js";
import { readConversationQueuedUserInputs, readUnreadMessages, type QueuedUserInputCell } from "../../../session/conversation/queued-user-inputs.js";
import { readConversationBackgroundNotifications, type HeldBackgroundNotification } from "../../../session/conversation/queued-background-notifications.js";
import { observeOpenReplyWaits } from "../../../session/control/messaging/reply-waits.js";
import type { ContinuationTarget, SubagentContext } from "./dispatch/control-actions.js";
import type { prepareSubagentDispatch, prepareSubagentTools } from "./dispatch/dispatch-preparation.js";
import type { SubagentDispatchDeps } from "./dispatch/dispatch-deps.js";
import { resolveChildRole } from "./dispatch/dispatch-configuration.js";
import { canonicalModelId } from "../../../../infra/providers/model-id.js";
import { AssistantPrefillSessionContextError } from "../../../session/conversation/tree/conversation-tree-context.js";
import { launchAssignmentBrief, recordedEntryBrief } from "../../../session/conversation/tree/brief-entry.js";
import { readRecordedInheritedIntent } from "../../../session/conversation-records/conversation-checkpoint.js";
import { readAuthorizedRestoredWait, readOwesContinuation } from "../../../session/control/chat-session-run-evidence.js";
import { restoreChildWork } from "../../../session/control/children/restored-child-work.js";
import { notifyLiveWorkChanged } from "../../../session/control/live-session-control.js";
import { recallQueuedInput } from "../../../session/control/messaging/queued-input-recall.js";
import { createUnattendedRecovery, endingCapacityWaitOnPersonMessage } from "../../../agent-runtime/runner/unattended-recovery.js";
import { capacityWaitAuthority } from "../../../session/control/capacity-wait.js";
import { createRunEnd } from "./result/run-end.js";

const log = Log.create({ service: "subagent-tool" });

/** The entry id of a child's task in its conversation, so a retry or a
 *  continuation commits the task at most once. */
function subagentTaskEntryId(conversationId: string): string {
  return `subagent-task:${conversationId}`;
}

/** How long a child may make no progress before its generation restarts. */
const STALL_TIMEOUT_MS = 600_000;

type PreparedDispatch = Extract<Awaited<ReturnType<typeof prepareSubagentDispatch>>, { ok: true }>;
type PreparedTools = Extract<Awaited<ReturnType<typeof prepareSubagentTools>>, { ok: true }>;

/** Owns a published child's live resources through durable settlement. The launch
 * promise resolves once queued or running, and rejects after cleanup on startup failure. */
// oxlint-disable-next-line complexity -- this owner holds one child's execution, interruption, and terminal cleanup in one lifetime.
export function createChildExecution(options: {
  readonly context: SubagentContext;
  readonly deps: SubagentDispatchDeps;
  readonly continuation?: ContinuationTarget;
  readonly preparation: PreparedDispatch;
  readonly tools: PreparedTools;
  readonly published: Awaited<ReturnType<SubagentDispatchDeps["subagentSessions"]["publish"]>>;
  readonly childRunId: string;
  readonly childSessionId: string;
  readonly childConversationId: string;
  readonly parentConversationId: string;
  readonly toolUseId: string;
  readonly descriptionText: string;
  readonly acquireSlot: SubagentDispatchDeps["childSlots"]["acquire"];
}): Promise<ReturnType<SubagentDispatchDeps["childSlots"]["acquire"]>> {
  const { context, deps, continuation, published, childRunId, childSessionId, childConversationId, parentConversationId, toolUseId, descriptionText, acquireSlot } = options;
  const { executionCwd, agentType, prompt, agent, access, model: modelString, effort: effortForRunner, speed: speedForRunner, providerOptions: providerOptionsForRunner } = options.preparation;
  const { toolNames, withheldTools, promptKind: promptKindForRunner, task: subagentTask, maxTurns, grantedTypes } = options.tools;
  const modelRequestId = context.modelRequestId;
  const capabilityAccess = continuation ? withCapabilityGrant(access, continuation.capabilityGrant) : access;
  const stats = createSubagentStats();
  const runStartedAtMs = Date.now();
  const textState = { finalAssistantText: "" };
  const turnLog = createSubagentTurnLog();
  const filteredOnEvent = createFilteredSubagentStream({
    onRenderEvent: (event) => deps.onChildRenderEvent(childSessionId, event),
    agentType,
    stats,
    textState,
    turnLog,
  });
  const childConversation = published.conversation;
  /** Commits held messages, then held `notices`, into the child
   *  conversation, so a resumed or retried run reads them. A pause commits
   *  every message and leaves the notices to the resumed run; a settle
   *  commits the person's messages and every notice, and returns the
   *  sessions' messages (ARCH-SESSIONS-031). */
  const commitHeldMessages = async (cells: readonly QueuedUserInputCell[], notices: readonly HeldBackgroundNotification[] = []): Promise<void> => {
    for (const queued of cells) {
      if (queued.target === "conversation" && queued.conversationId === childConversationId) await childConversation.commitQueuedUserInput(queued);
    }
    for (const notice of notices) await childConversation.commitBackgroundNotification(notice);
  };

  // Acquire before constructing the runner so concurrent dispatches cannot
  // race past the cap. At capacity the dispatch queues instead of failing:
  // the registry grants reservations in FIFO order as running subagents
  // release their slots, and the runner is only constructed on the grant.
  // One reservation covers every recovery attempt of the dispatch.
  let acquisition: ReturnType<SubagentDispatchDeps["childSlots"]["acquire"]> | undefined;
  let reservation: ChildSlotReservation | undefined;
  const launched = Promise.withResolvers<NonNullable<typeof acquisition>>();
  let startupError: unknown;

  let runner: Agent | undefined;
  // Set when the stall watchdog ends the running generation, so that its
  // aborted run reads as stalled and the recovery policy runs it again.
  let stalledGeneration = false;
  let modules: ModuleRuntimes | undefined;
  const firstAssembly = Promise.withResolvers<ModuleRuntimes | undefined>();
  // A delete that ends the run returns the unread messages of every sender
  // but the parent with its tombstone, so the settle below leaves them. It
  // is a fact of the session, not an end of the run: a run that handed off
  // before its delete still settles for the delete.
  let deleting = false;
  // An abort fans out to every lifecycle phase: a still-queued dispatch is
  // withdrawn from the slot queue, a running attempt aborts its runner, and
  // the abort signal stops the resilience loop from starting another
  // attempt (or cuts its backoff sleep short).
  const dispatchAbort = new AbortController();
  const dispatchSignal = mergeAbortSignals(context.signal, dispatchAbort.signal);
  const abortRun = (): void => {
    if (acquisition?.status === "queued") acquisition.cancel();
    dispatchAbort.abort();
    runner?.abort();
  };
  const runEnd = createRunEnd({
    childSessionId, childRunId, abort: abortRun,
    // The run settles after its pause is saved, or its save fails.
    onInterrupt: () => { published.eventWriter.openInterruptWindow(settled.promise); },
    // The pause shows at the cut, on the parent's card and in the child's own
    // session. Its save can wait behind a busy store.
    onShownPause: (by) => {
      deps.onRenderEvent(createRuntimeEvent("agent.subagent.paused", { tool_use_id: toolUseId, paused_by: by }));
      published.emit("agent.turn.interrupted", { sessionId: childSessionId, data: {} });
      notifyLiveWorkChanged(published.projectionReader, `session:${childSessionId}`);
    },
  });
  // The last handoff that the tool refused (refer to `deliveredHandoffResult`).
  const refusedHandoff = createRefusedHandoff();
  const scope = agentType === "ship" && agent.kind === "persona" && agent.role === "ship" ? publicationScope(prompt) : undefined;

  // The tracked promise adopts the complete execution before its first asynchronous acquisition.
  const settled = Promise.withResolvers<BackgroundWorkResult>();
  let stopLoginWaitKeepAlive: (() => void) | undefined;
  const backgroundMeta = {
    id: childRunId,
    type: "subagent",
    description: descriptionText,
    ...(toolUseId ? { toolUseId } : {}),
    ...(context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : {}),
    ...(modelRequestId ? { modelRequestId } : {}),
  };
  const { bump: bumpStall, rearm: rearmStall } = deps.backgroundTasks.track({
    done: settled.promise,
    meta: modelString === undefined ? backgroundMeta : {
      ...backgroundMeta,
      model: modelString,
      roleSessionId: childSessionId,
      ...(typeof effortForRunner === "string" ? { effort: effortForRunner } : {}),
    },
    kill: { run: runEnd.kill },
    stall: {
      isIdle: () => stopLoginWaitKeepAlive === undefined && inFlightToolIds.size === 0 && childBackground.owner.tasks.awaitedTaskCount() === 0,
      abort: () => { stalledGeneration = true; runner?.abort(); },
      timeoutMs: STALL_TIMEOUT_MS,
    },
  });

  // The stall watchdog measures idleness, not wall clock: every child event
  // bumps it, and a phase that is legitimately idle by design holds a scoped
  // keep-alive that feeds it for exactly the phase's duration.
  const keepAliveIntervalMs = deps.keepAliveIntervalMs ?? 60_000;
  const startStallKeepAlive = (): (() => void) => {
    const timer = setInterval(() => { bumpStall(); }, keepAliveIntervalMs);
    return () => { clearInterval(timer); };
  };
  // Runs a failed run again from its recorded conversation. Its waits hold
  // the stall watchdog open, and its notice shows on the child's session.
  const recovery = createUnattendedRecovery({
    sessionId: childSessionId,
    runId: childRunId,
    caller: "subagent",
    unattendedRun: capabilityAccess.unattended === true,
    agentName: agentType,
    holdAlive: startStallKeepAlive,
    onNotice: (operation) => { published.emit("agent.notice.changed", { sessionId: childSessionId, data: { operation } }); },
    awaitAccessSettled: deps.awaitModelAccessSettled,
    capacity: capacityWaitAuthority(published.eventStore, childSessionId),
  });
  const withStallKeepAlive = async <T>(work: () => Promise<T>): Promise<T> => {
    bumpStall();
    const stop = startStallKeepAlive();
    try {
      return await work();
    } finally {
      stop();
    }
  };
  // An in-flight tool execution is activity, not silence: a foreground tool
  // call is bounded by its own contract (bash enforces its kill timer and a
  // post-exit drain cap; nested subagents carry their own stall watchdog in
  // the child registry), so the stall clock must not preempt a legitimately
  // quiet long-running tool. While any of the child's tool calls is between
  // `tool.input.completed` and its result, or its registry still awaits
  // background work, the keep-alive feeds the watchdog.
  const inFlightToolIds = new Set<string>();
  // A child that waits on a reply is not stalled, so the keep-alive holds
  // while the wait is open. The end rules bound the wait (PI-INTERACTION-136):
  // its addressee replies, yields, or can no longer read, and a park of the
  // addressee on this child's run alone is a yield.
  let stopReplyWaitKeepAlive: (() => void) | undefined;
  const stopObservingReplyWaits = observeOpenReplyWaits(published.projectionReader, childSessionId, (open) => {
    if (open) stopReplyWaitKeepAlive ??= startStallKeepAlive();
    else {
      stopReplyWaitKeepAlive?.();
      stopReplyWaitKeepAlive = undefined;
    }
  });
  const trackToolActivity = (event: RuntimeEvent): void => {
    if (event.type === "tool.input.completed") {
      inFlightToolIds.add(event.data.tool_use.id);
    } else if (event.type === "tool.result.recorded" || event.type === "tool.validation.failed") {
      const id = event.data.tool_use_id;
      if (id) inFlightToolIds.delete(id);
    }
  };
  const onEventWithStallBump = (event: RuntimeEvent): void => {
    bumpStall();
    trackToolActivity(event);
    published.onEvent(event);
    filteredOnEvent(event);
  };

  // Subagent loop drains its own injection queue. The handoff observer
  // nudges on every text-only turn until the handoff lands; once written,
  // the loop exits through its completion path (canComplete).
  const runInputs = createSubagentRunInputs((message) => published.projection?.queueUserMessage(message),
    () => recallQueuedInput({ queue: runInputs.queue, retire: (keys) => published.conversation.dropQueuedUserInputs(keys), projection: published.projection }));
  const injectionQueue = runInputs.queue;
  const { commandHandover } = deps.inheritableRuntimeSurfaces;
  const isPaused = (): boolean => runEnd.current.kind === "paused" && !isRuntimeInterruption(runEnd.current.by);
  const childBackground = createChildBackgroundExecution({
    conversation: childConversation, queue: injectionQueue, abort: () => runner?.abort(), onChildEvent: onEventWithStallBump,
    awaitDurableFacts: () => published.awaitDurableFacts(),
    records: { reader: published.projectionReader, sessionId: childSessionId },
    onCommandsChanged: (commands) => published.projection?.updateBackgroundCommands(commands),
    isPaused,
    ...(commandHandover ? { handover: { authority: commandHandover, sessionId: childSessionId, conversationId: childConversationId } } : {}),
  });
  // An interrupt pauses the child's work in the step that cuts the child, so
  // at every depth it comes before an exit that cuts each run on its own.
  // The registry pauses work that starts later (`isPaused`).
  dispatchAbort.signal.addEventListener("abort", () => { if (isPaused()) childBackground.owner.tasks.pause(); }, { once: true });
  const unregisterLiveControl = deps.subagentSessions.registerLiveControl({
    sessionId: childSessionId,
    child: {
      runId: childRunId,
      parentSessionId: deps.sessionId,
      parentConversationId,
      parentToolCallId: toolUseId,
      modules: async () => modules ?? firstAssembly.promise,
      backgroundTasks: childBackground.owner.tasks,
      stop: (by) => {
        if (by === "deletion") deleting = true;
        runEnd.stop(by === "agent" ? "agent" : "user");
      },
      // The runtime's stop goes on after its answer, so a refusal waits for
      // the settlement too and the stop never outruns the completion.
      async interrupt(by) {
        const interrupted = runEnd.interrupt(by);
        if (interrupted || isRuntimeInterruption(by)) await settled.promise.catch(() => {});
        return interrupted;
      },
      get interruptedBy() { return runEnd.interruptedBy; },
      progress: () => ({ toolUses: stats.toolUseCount, totalTokens: stats.totalInputTokens + stats.totalOutputTokens, startedAtMs: runStartedAtMs }),
    },
    // Settlement, not outcome: a rejected terminal publication is delivered
    // to the parent by the registry, so this observer only waits for it.
    settled: settled.promise.then(() => {}, () => {}),
    // A live child runs until it settles: an interrupt pauses the run and
    // ends this control.
    state: runInputs.state,
    deliver: endingCapacityWaitOnPersonMessage(recovery, runInputs.deliver),
    notify: runInputs.notify,
    recallQueuedMessage: runInputs.recallQueuedMessage,
    withInputAdmission: runInputs.withInputAdmission,
  });
  // A child has message_session exactly when it inherits session messaging.
  const handoffObserver = createHandoffObserver({ injectionQueue, parentChannel: deps.inheritableRuntimeSurfaces.sessions !== undefined });
  // Registry callbacks only report command descriptor changes, not every
  // awaited task transition. Read the authority on each owned keep-alive tick.
  const activityKeepAlive = setInterval(() => {
    if (inFlightToolIds.size > 0 || childBackground.owner.tasks.awaitedTaskCount() > 0) bumpStall();
  }, keepAliveIntervalMs);

  const runnerOptions: OmitAgentOptions<RunnableAgentOptions, "conversation" | "model"> = {
    effort: typeof effortForRunner === "string" ? effortForRunner : undefined,
    requestSelection: (currentRoles) => resolveChildRole(agent, currentRoles, deps.briefScope) ?? { roleId: agent.kind === "persona" ? agent.role : "chat" },
    // One hold for every attempt of the child, so a recovered run keeps the pair that its first run resolved.
    roleHold: {},
    proactiveCompactionThreshold: deps.proactiveCompactionThreshold,
    purpose: { kind: "subagent", renderAs: promptKindForRunner, parentToolUseId: toolUseId },
    executionCwd,
    projectRoot: context.projectRoot,
    userDataRoot: deps.userDataRoot,
    accountHome: deps.accountHome,
    sessionDir: published.sessionDir,
    sessionEventStore: published.eventStore,
    sessionEventReader: published.projectionReader,
    onEvent: onEventWithStallBump,
    waitForEventCapacity: async (signal) => {
      await published.waitForEventCapacity(signal);
      await deps.waitForEventCapacity?.(signal);
    },
    onChildEvent: deps.onChildRenderEvent,
    lifecycle: {
      kind: "parkable",
      ...published.projection?.lifecycle,
      onRuntimeAssembled: async (runtime) => {
        modules = runtime.modules;
        firstAssembly.resolve(modules);
        const children = deps.inheritableRuntimeSurfaces.sessions?.children;
        if (continuation) await restoreChildWork({
          reader: published.eventStore, projectionReader: published.projectionReader,
          parentSessionId: childSessionId, parentConversationId: childConversationId, tasks: childBackground.owner.tasks,
          agent: children && { children, isPaused },
        });
      },
      onTurnParked: async (ctx) => {
        runInputs.parked(ctx.park);
        await published.projection?.lifecycle.onTurnParked?.(ctx);
      },
      onHandoffStarted: () => { if (runInputs.handoffStarted()) log.info("subagent handoff admission closed", { childSessionId, childRunId }); },
      onTurnResumed: () => {
        runInputs.resumed();
        published.projection?.lifecycle.onTurnResumed?.();
      },
      onLoginWait: (waiting) => {
        bumpStall();
        if (waiting) stopLoginWaitKeepAlive ??= startStallKeepAlive();
        else {
          stopLoginWaitKeepAlive?.();
          stopLoginWaitKeepAlive = undefined;
        }
        published.projection?.lifecycle.onLoginWait?.(waiting);
      },
      signal: context.signal,
      inputSource: injectionQueue,
      onTurnEnded: (ctx) => {
        if (childBackground.owner.tasks.assertHandoffReady()) return;
        handoffObserver.onTurnEnded(ctx);
      },
    },
    // The bounded boundary this dispatch was admitted on, forwarded whole: the
    // child advertises and runs optional tools through the same authority its
    // parent holds, never through an absent one.
    capabilityAccess,
    // A child's tools are a grant, not a narrower surface: it sees the tools
    // of every agent of its chat tree and shares their agent host and prompt
    // cache, and a call outside its grant is refused.
    toolGrant: toolNames,
    ...(withheldTools.length > 0 ? { withheldTools } : {}),
    maxLLMCalls: maxLLMCallsOf(maxTurns),
    // The registry is scoped by the grant, so a child without granted roles
    // has the dispatch tool an agent of a workflow has, with an empty
    // catalog. The deepest child keeps the registry too: its grant, not an
    // absent registry, refuses the dispatch.
    agentRegistry: deps.agentRegistry,
    // A grandchild persona composes from the same pinned revision this
    // dispatch used, so nesting cannot re-read the live registry.
    skills: deps.skills,
    moduleSelection: deps.moduleSelection,
    captureRuntimeConfig: deps.captureRuntimeConfig,
    awaitModelAccessSettled: deps.awaitModelAccessSettled,
    ...(deps.resolveEnvSnapshot ? { resolveEnvSnapshot: deps.resolveEnvSnapshot } : {}),
    allowedSubagentTypes: grantedTypes,
    runtimeSurfaces: {
      ...deriveChildRuntimeSurfaces(deps.inheritableRuntimeSurfaces, {
        handoff: { onContent: runEnd.handOff, onRejected: refusedHandoff.record, schema: scope ? publicationHandoff(scope) : SUBAGENT_HANDOFF_SCHEMA },
        background: childBackground.owner,
      }),
    },
    // Shared cap: grandchildren reserve from the same registry as this child.
    childSlots: deps.childSlots,
    subagentSessions: deps.subagentSessions,
    ...(isReadOnlyPersona(agent) ? { readOnly: true } : {}),
    resolveRoles: async (capture) => published.resolveRoles(capture ?? await deps.captureProviderConnection?.()),
    sessionEventWriter: published.eventWriter,
    ...(deps.usageProfile ? { usageProfile: deps.usageProfile } : {}),
    ...(deps.auditObserver ? { auditObserver: deps.auditObserver } : {}),
    ...(deps.usageObserver ? { usageObserver: deps.usageObserver } : {}),
  };

  // Read once per execution: the publication recorded it, and it never changes.
  let inheritedIntent: Promise<string | undefined> | undefined;
  const startRunner = (): Promise<AgentRunResult> => createAgentGeneration<RunnableAgentOptions>({ createRunner: deps.createRunner }).runTurn({
    createContextOptions: async (attempt: RetryState) => {
      if (dispatchAbort.signal.aborted) throw new AgentTurnAborted();
      // The run before a recovery attempt or a continuation has ended, so a
      // call it left without a result, such as one whose result save failed,
      // never gets one from it. Close it before anything lands behind it.
      if (attempt.isRetry || continuation) {
        const closed = await childConversation.closeAbandonedExchange();
        if (closed > 0) log.info("subagent closed calls its ended run left open", { childSessionId, childRunId, calls: closed, retry: attempt.isRetry });
      }
      await childBackground.adoptHandedOver();
      if (continuation) {
        const notices = await readConversationBackgroundNotifications(published.projectionReader, childSessionId, childConversationId);
        // A notice that this run's own background work held is on its way through the child's queue, which commits it.
        await commitHeldMessages([], notices.filter(({ key }) => !childConversation.holdsBackgroundNotification(key)));
      }
      const selectedModel = resolveChildRole(agent, await published.resolveRoles(await deps.captureProviderConnection?.()), deps.briefScope);
      {
        const owed = continuation?.attempt.kind === "same_run" && await readOwesContinuation(published.projectionReader, childConversationId);
        const { restoredWait: parked, continuedWait, cut } = continuation
          ? await readAuthorizedRestoredWait(published.projectionReader, childConversationId, owed ? { chargeCrashRecovery: true } : undefined) : {};
        const restoredWait = parked && !parked.recovery && owed ? { ...parked, planned: true as const } : parked;
        // Unlike chat, a child starts directly from its saved context.
        // Mark the Resume before the first request, not on provider retry.
        if (!attempt.isRetry && continuation?.attempt.kind === "same_run" && (cut?.reason === "crash" || cut?.reason === "paused")) {
          await childConversation.commitSystemTurn(owed && cut.reason === "crash" && cut.recovery
            ? CONTINUATION_MESSAGES.unexpected_exit : CONTINUATION_MESSAGES.subagent_resumed);
        }
        let priorMessages;
        try {
          priorMessages = (await childConversation.buildContext(restoredWait ? { allowAssistantTail: true } : undefined)).messages;
        } catch (error) {
          if (!(error instanceof AssistantPrefillSessionContextError)) throw error;
          // Explicit continuation can follow a normally settled assistant turn.
          await childConversation.recordCanonicalMessage({
            kind: "user", origin: "system",
            content: continuation && continuation.interruptionReason !== "runtime_restarted"
              ? CONTINUATION_MESSAGES.subagent_resumed
              : CONTINUATION_MESSAGES.unexpected_exit,
          });
          await childConversation.flushSavePoint();
          priorMessages = (await childConversation.buildContext()).messages;
        }
        // The child's task follows the parent's assignment as its own turn
        // under one entry id, so a continuation commits nothing again. A
        // retry runs inside the turn that already holds the task, where the
        // entry id is not yet committed, so only the first run commits it.
        if (!attempt.isRetry) await childConversation.commitSystemTurn(subagentTask, subagentTaskEntryId(childConversationId));
        if (!attempt.isRetry && continuation && continuation.statedMaxTurns !== maxTurns) {
          await childConversation.commitSystemTurn(continuedTurnBudgetNotice(maxTurns), `subagent-budget:${childConversationId}:${continuation.attempt.expectedSeq}`);
        }
        priorMessages = (await childConversation.buildContext(restoredWait ? { allowAssistantTail: true } : undefined)).messages;
        childConversation.beginTurn();
        inheritedIntent ??= readRecordedInheritedIntent(published.projectionReader, childSessionId);
        const intent = await inheritedIntent;
        // A cut during the reads above found no runner to abort.
        if (dispatchAbort.signal.aborted) throw new AgentTurnAborted();
        return {
          ...runnerOptions,
          ...(intent === undefined ? {} : { purpose: { ...runnerOptions.purpose, inheritedIntent: intent } }),
          lifecycle: { ...runnerOptions.lifecycle, ...(restoredWait ? { restoredWait } : {}), ...(continuedWait ? { continuedWait } : {}) },
          model: selectedModel?.model ?? (modelString === undefined ? undefined : canonicalModelId(modelString)),
          speed: selectedModel === undefined ? speedForRunner : selectedModel.speed,
          providerOptions: selectedModel?.providerOptions ?? providerOptionsForRunner,
          standingBrief: async () => {
            const tree = await childConversation.getState();
            const brief = [launchAssignmentBrief(tree, deps.sessionId), recordedEntryBrief(tree, subagentTaskEntryId(childConversationId))].filter((part) => part !== undefined);
            return brief.length > 0 ? { text: brief.map((part) => part.text).join("\n\n"), images: brief.flatMap((part) => part.images) } : undefined;
          },
          conversation: {
            kind: "durable-tree",
            sessionId: childSessionId,
            conversationId: childConversationId,
            priorMessages,
            providerSessionKey: childConversationId,
            append: childConversation.recordCanonicalMessage,
            reserveMessageId: childConversation.reserveMessageId,
            releaseMessageId: childConversation.releaseMessageId,
            captureCommittedForkMessages: childConversation.captureCommittedForkMessages,
            flush: childConversation.flushSavePoint,
            resolveLeafId: childConversation.getLeafId,
            committedTree: childConversation.getState,
            recordCompaction: (compactionInput) => childConversation.recordCompaction(compactionInput).then((result) => result?.messages),
          },
        };
      }
    },
    onAttemptFailure: async () => { await childConversation.flushSavePoint(); },
    onContextCreated: (runnerContext) => {
      runner = runnerContext;
      if (acquisition) launched.resolve(acquisition);
    },
    onContextStarted: (_context, attempt) => {
      rearmStall();
      const isRetry = attempt.isRetry;
      // The one record of a dispatch. The model-written description and the
      // tool names live in the durable tool input and the child session.
      log.info(isRetry ? "subagent recovery attempt" : "subagent dispatched", {
        toolUseId,
        childSessionId,
        agentType,
        model: modelString,
        effort: effortForRunner,
        maxTurns,
        toolCount: toolNames.length,
      });
      if (toolUseId && !isRetry) {
        deps.onRenderEvent(createRuntimeEvent("agent.subagent.dispatched", { tool_use_id: toolUseId, link_uri: `flywheel://session/${childSessionId}` }));
      }
    },
    message: prompt,
    // A cancelled dispatch stays aborted, even when the watchdog fired first.
    classifyResult: (result) => {
      const stalled = stalledGeneration && !dispatchSignal.aborted && result.terminal.kind === "aborted";
      stalledGeneration = false;
      return stalled ? { ...result, terminal: { kind: "stream_stalled", message: `The subagent made no progress for ${STALL_TIMEOUT_MS / 60_000} minutes.`, attribution: { kind: "unattributed" } } } : result;
    },
    resilience: {
      signal: dispatchSignal,
      originalProviderSessionKey: childRunId,
      recover: recovery.recover,
      // The loop's final return decides the run's end before the capacity
      // wait settles, which can wait on its row's retirement, so a cut that
      // lands meanwhile cannot replace it.
      settle: async (result) => { runEnd.loopReturned(result.terminal); await recovery.settle(result); },
    },
  });

  // A queued dispatch is idle by design, not stalled: hold the keep-alive
  // until the grant lands; after that the runner's own events bump it.
  const startWhenSlotFrees = async (grant: Promise<ChildSlotReservation>): Promise<AgentRunResult> => {
    try {
      reservation = await withStallKeepAlive(() => grant);
    } catch (err) {
      // A cancelled queued dispatch is an intentional stop, not a failure:
      // settle it as `aborted` so the parent gets an interrupted result.
      if (dispatchAbort.signal.aborted) return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } };
      throw err;
    }
    return startRunner();
  };

  const started = Promise.resolve().then(async (): Promise<AgentRunResult> => {
    try {
      if (continuation) runInputs.adopt(await readConversationQueuedUserInputs(published.projectionReader, childSessionId, childConversationId));
      if (dispatchAbort.signal.aborted) return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } };
      acquisition = acquireSlot();
      if (acquisition.status === "acquired") reservation = acquisition.reservation;
    } catch (error) {
      startupError = error;
      throw error;
    }
    if (acquisition.status === "queued") {
      log.info("subagent queued for a slot", { toolUseId, childSessionId, agentType, position: acquisition.position, limit: acquisition.limit });
      deps.onRenderEvent(createRuntimeEvent("agent.subagent.queued", { tool_use_id: toolUseId, link_uri: `flywheel://session/${childSessionId}` }));
      launched.resolve(acquisition);
    }
    if (modelString !== undefined) {
      const modelLabel = effortForRunner ? `${modelString} ${effortForRunner}` : modelString;
      deps.onRenderEvent(createRuntimeEvent("agent.subagent_model.selected", { tool_use_id: toolUseId, model: modelLabel }));
    }
    return acquisition.status === "acquired"
      ? startRunner()
      : startWhenSlotFrees(acquisition.reservation);
  });
  const runnerDone = started.then((result) => {
    // A dispatch cancelled before its runner started returns here without
    // a settle; for a run that settled, the end is already decided.
    runEnd.loopReturned(result.terminal);
    return result;
  }, (err: unknown) => {
    // A run that handed off at least once finished its work, so its last
    // refused handoff is its result when the correction runs out. The
    // delivery decides the run's end where the loop throws, before the
    // teardown awaits, as a handoff does, so an interrupt while the run
    // settles is refused and the parent still receives the work.
    const delivered = err instanceof HandoffCorrectionExhausted ? refusedHandoff.delivered() : undefined;
    if (delivered !== undefined) runEnd.handOff(delivered.payload);
    throw err;
  }).finally(async () => {
    const end = trackLoopSpan("subagent-teardown", childSessionId);
    try {
      probeLoopUnit("subagent-teardown", "release-run", () => {
        reservation?.release();
        clearInterval(activityKeepAlive);
      });
      await runInputs.close();
      await childBackground.close();
    } finally {
      end();
    }
  });

  const settleParent = async (): Promise<void> => {
    // A child that the runtime's stop cut stays active, which is what owes it
    // its continuation (ARCH-SESSIONS-039).
    if (runEnd.current.kind === "paused") {
      if (runEnd.current.by !== "exit") await deps.subagentSessions.deactivate(childSessionId);
    }
    else reconcileParentCompletion(deps);
  };
  // The result budget is sized when the run settles: what the parent's
  // admission budget has left, divided across the batch of children
  // completing alongside this one. The cap is held in that budget until the
  // parent's history takes the notification that delivers this run.
  const resultCap = (): number => {
    const cap = resultCharBudget(context.contextAdmission?.remainingChars(), deps.backgroundTasks.activeSubagentCount());
    context.contextAdmission?.reserve(childRunId, cap);
    return cap;
  };
  // What the resolver reads when the run settles.
  const resultContext = (): SubagentResultContext => ({
    agentType, childRunId, childSessionId, toolUseId, descriptionText, maxTurns,
    model: modelString,
    end: runEnd.current, textState, modelRequestId, stats, turnLog,
    parentToolUseId: context.parentToolUseId,
    budget: {
      cap: resultCap(),
      executionCwd,
      projectRoot: context.projectRoot,
      artifactScopeId: context.artifactScopeId,
      agentType,
    },
  });
  const resolveSettledRun = async (result: AgentRunResult): Promise<EndedWorkResult> => {
    const end = trackLoopSpan("subagent-completion", childSessionId);
    try {
      if (runEnd.current.kind === "paused") {
        return { status: "stopped", content: "Subagent interrupted.", usage: usageFromStats(stats, result.durationMs) };
      }
      return await probeLoopUnit("subagent-completion", "resolve-result", () => resolveSubagentResult(result, resultContext()));
    } finally {
      end();
    }
  };
  const resolveFailedRun = async (err: unknown, phase: "run" | "settlement"): Promise<EndedWorkResult> => {
    const delivered = phase === "run" && err instanceof HandoffCorrectionExhausted ? refusedHandoff.delivered() : undefined;
    if (delivered !== undefined) return deliveredHandoffResult(delivered, resultContext());
    runEnd.fail();
    return failedRunResult(err, phase, resultContext());
  };
  // Exactly one terminal publication per dispatch, whatever the run did: the
  // durable completion fact, then the live parent row and the terminal drain.
  // A refused completion append rejects `settled`, and the registry then
  // delivers its own failed notification so the parent is never parked on a
  // child it will never hear from again. Once the completion is durable,
  // reconciliation owns delivery, so a later drain failure is reported but
  // does not reject: rejecting would hand the parent a second, contradictory
  // notification for the same child.
  const publishTerminal = async (settledResult: EndedWorkResult): Promise<BackgroundWorkResult> => {
    // The run's own commits retire the cells it read, so every read of the
    // unread cells comes after them. The loop has returned, so its turn is
    // over: the writer commits what the turn held and goes idle, and every
    // commit of the settle lands after the turn.
    if (startupError !== undefined) {
      await published.failBeforeStart(startupError);
      publishLiveParentResult(deps.onRenderEvent, toolUseId, settledResult);
      return settledResult;
    }
    await published.awaitDurableFacts();
    const end = runEnd.current;
    const successfulHandoff = end.kind === "handed_off";
    if (!successfulHandoff) await childConversation.endTurn();
    let backgroundResult: BackgroundWorkResult = settledResult;
    if (end.kind === "paused") {
      // A pause is not a completion: the run keeps its binding for resume,
      // the parent gets no result, and its card named the pause at the cut.
      // The interrupt ends the turn in the child's own conversation, as a
      // chat's does, so the resumed child and a successor's recovery read
      // who interrupted it, not that its process died. The record lands at
      // the cut, before any held message: it states whether a running tool
      // call was cut, which it reads from the tail of the branch. The
      // resumed run then reads every held message after the record.
      await childConversation.commitTurnEnd(end.by);
      await commitHeldMessages(await readUnreadMessages(published.projectionReader, childSessionId));
      const { pausedBy } = interruptedTurnEnd(end.by);
      // `subagent.paused` stays version 1, which an older build reads: the
      // parent agent's interrupt is saved there as a person's, and the turn
      // end above, the one authority for who interrupted the child, names
      // the parent agent.
      await published.eventWriter.record(buildSubagentPaused({ childRunId, pausedBy: pausedBy === "agent" ? "person" : pausedBy }));
      // The parent's process record reads the run as interrupted, the word
      // every surface uses, and never as failed (PI-AGENT-020). An exit's
      // cut names nobody, so the parent gets no notice: the next start
      // continues the child.
      const { interruptedBy } = runEnd;
      backgroundResult = { ...settledResult, status: "interrupted", ...(interruptedBy ? { interruptedBy } : {}) };
    } else {
      // A recorded handoff returns unread human input before idle recovery can adopt it.
      await deps.subagentSessions.settleUnreadMessages({
        recipientSessionId: childSessionId,
        reason: deleting ? "deleting" : "settled",
        ...(!deleting && successfulHandoff ? { humanReturn: { name: descriptionText } } : {}),
        parent: { sessionId: deps.sessionId, conversationId: parentConversationId },
        end: async (parentReturn) => {
          if (successfulHandoff) {
            for (let item = injectionQueue.withdrawHuman(); item; item = injectionQueue.withdrawHuman()) published.projection?.withdrawQueuedMessage?.(item.input.dispatchIds ?? []);
            await childConversation.endTurn();
          }
          const completed = parentReturn ? { ...settledResult, content: parentReturn.completion(settledResult.content) } : settledResult;
          backgroundResult = completed;
          const publications = scope && successfulHandoff ? end.payload.publications : undefined;
          await recordSubagentCompletion(published.eventWriter, { childRunId, result: completed, publications }, parentReturn?.retirements);
          return true;
        },
        commitHeld: async (person) => commitHeldMessages(person, await readConversationBackgroundNotifications(published.projectionReader, childSessionId, childConversationId)),
      });
      publishLiveParentResult(deps.onRenderEvent, toolUseId, backgroundResult);
    }
    const terminalDrain = await published.eventWriter.drain?.();
    if (terminalDrain?.kind === "failed") {
      log.error("child facts failed to drain after a durable settlement", { agentType, toolUseId, childRunId, error: terminalDrain.error.message });
    }
    return backgroundResult;
  };
  const taskDone = runnerDone
    .then(resolveSettledRun, (err) => resolveFailedRun(err, "run"))
    .catch((err) => resolveFailedRun(err, "settlement"))
    .then(publishTerminal)
    .finally(async () => {
      firstAssembly.resolve(undefined);
      unregisterLiveControl();
      inFlightToolIds.clear();
      stopObservingReplyWaits();
      stopReplyWaitKeepAlive?.();
      stopLoginWaitKeepAlive?.();
      stopLoginWaitKeepAlive = undefined;
      await published.settle();
    }).then(
    // Projection disposal persists duration in the child aggregate before
    // lifecycle settlement. Reconciliation runs on the failure path too, so
    // a terminal fact that did land is folded even when the drain failed. A
    // paused child settles its own lifecycle instead: nothing reaches the
    // parent until the run resumes and completes.
    async (result) => { await settleParent(); return result; },
    async (err: unknown) => { await settleParent(); throw err; },
  );

  settled.resolve(taskDone);
  void taskDone.then(
    () => launched.reject(startupError ?? new Error("Subagent ended before its runner started")),
    (error: unknown) => launched.reject(error),
  );
  return launched.promise;
}
