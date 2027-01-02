import { probeLoopUnit, trackLoopSpan } from "../../../../infra/diagnostics/event-loop-lag.js";
import { countRunUsage } from "./result/run-usage.js";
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
import { commitHeldInput, createSubagentRunInputs, restoreAssignment } from "./run-inputs.js";
import { childRunSummary, type BackgroundWorkResult, type EndedWorkResult } from "../../../session/control/background-work/background-work-types.js";
import type { ModuleRuntimes } from "../../../../infra/definitions/modules/module-runtime.js";
import { createChildBackgroundExecution } from "./child-background.js";
import { settlementFailures } from "../../../workflow-host/execution/member-settlement.js";
import { createAgentEnvironment } from "../../../agent-runtime/runner/agent-environment.js";
import { isReadOnlyPersona } from "../../../agent-runtime/request/prompt/persona-tool-rules.js";
import { answerHandoff, continuedTurnBudgetNotice, SUBAGENT_HANDOFF_SCHEMA } from "./prompts.js";
import { publicationHandoff, publicationScope, publishes } from "./publication.js";
import { recordSubagentCompletion } from "./run-recorder.js";
import { buildSubagentPaused } from "../history/subagent-run-fact-writers.js";
import { interruptedTurnEnd, isRuntimeInterruption, CONTINUATION_MESSAGES } from "../../../session/conversation/turn-end-record.js";
import { publishLiveParentResult, reconcileParentCompletion } from "./parent-delivery.js";
import { HandoffCorrectionExhausted } from "../../../agent-runtime/handoff-failures.js";
import { maxLLMCallsOf } from "../../../../infra/definitions/turn-budget.js";
import { createRefusedHandoff } from "../../../agent-runtime/tools/sessions/handoff-tool-schema.js";
import { deliveredHandoffResult, failedRunResult, resolveSubagentResult, unlandedRunResult, usageFromStats, type SubagentResultContext } from "./result/result-resolver.js";
import { createFilteredSubagentStream, createSubagentStats } from "./result/stream-filter.js";
import { createSubagentTurnLog } from "./result/work-log.js";
import { resultCharBudget } from "./result/result-budget.js";
import { createChildActivity } from "./child-activity.js";
import { createChildSlot } from "./child-slot.js";
import { withCapabilityGrant } from "../../../agent-runtime/tools/types.js";
import { readConversationQueuedUserInputs, readUnreadMessages } from "../../../session/conversation/queued-user-inputs.js";
import { readConversationBackgroundNotifications } from "../../../session/conversation/queued-background-notifications.js";
import type { AnswerSchema } from "../../../../infra/definitions/answer-schema.js";
import type { ChildLaunch, ContinuationTarget, SubagentContext } from "./dispatch/control-actions.js";
import type { prepareSubagentDispatch, prepareSubagentTools } from "./dispatch/dispatch-preparation.js";
import type { SubagentDispatchDeps } from "./dispatch/dispatch-deps.js";
import { resolveChildRole } from "./dispatch/dispatch-configuration.js";
import { canonicalModelId } from "../../../../infra/providers/model-id.js";
import { AssistantPrefillSessionContextError } from "../../../session/conversation/tree/conversation-tree-context.js";
import { launchWords } from "../../../session/history/person-words.js";
import { launchAssignmentBrief, reassignmentBrief, recordedEntryBrief } from "../../../session/conversation/tree/brief-entry.js";
import { readRecordedInheritedIntent } from "../../../session/conversation-records/conversation-checkpoint.js";
import { readAuthorizedRestoredWait, readOwesContinuation } from "../../../session/control/chat-session-run-evidence.js";
import { restoreChildWork } from "../../../session/control/children/restored-child-work.js";
import { notifyLiveWorkChanged } from "../../../session/control/live-session-control.js";
import { recallQueuedInput } from "../../../session/control/messaging/queued-input-recall.js";
import { createUnattendedRecovery, endingCapacityWaitOnPersonMessage } from "../../../agent-runtime/runner/unattended-recovery.js";
import { capacityWaitAuthority, settleFailedCapacityContinuation } from "../../../session/control/capacity-wait.js";
import { createRunEnd } from "./result/run-end.js";
import { createRunInterrupts } from "./control/run-interrupts.js";

const log = Log.create({ service: "subagent-tool" });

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
  /** The answer that a script asked for, which the handoff must match. */
  readonly answer?: AnswerSchema;
  readonly acquireSlot: SubagentDispatchDeps["childSlots"]["acquire"];
}): Promise<ChildLaunch> {
  const { context, deps, continuation, published, childRunId, childSessionId, childConversationId, parentConversationId, toolUseId, descriptionText, acquireSlot } = options;
  const { executionCwd, agentType, prompt, agent, access, model: modelString, effort: effortForRunner, speed: speedForRunner, providerOptions: providerOptionsForRunner } = options.preparation;
  const { toolNames, currentToolNames, withheldTools, promptKind: promptKindForRunner, task: subagentTask, maxTurns, grantedTypes } = options.tools;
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
  let assignmentId: string | undefined;
  let taskId = `subagent-task:${childConversationId}`;

  // Acquire before constructing the runner so concurrent dispatches cannot
  // race past the cap. At capacity the dispatch queues instead of failing:
  // the registry grants reservations in FIFO order as running subagents
  // release their slots, and the runner is only constructed on the grant.
  // One reservation covers every recovery attempt of the dispatch.
  let acquisition: ChildLaunch["acquisition"] | undefined;
  const launched = Promise.withResolvers<ChildLaunch["acquisition"]>();
  const acknowledge = (): void => { if (acquisition) launched.resolve(acquisition); };
  /** Links the parent's card to the child, which it then shows as running. */
  const linkCard = (): void => { if (toolUseId) deps.onRenderEvent(createRuntimeEvent("agent.subagent.dispatched", { tool_use_id: toolUseId, link_uri: `flywheel://session/${childSessionId}` })); };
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
  const publication = publishes(agentType, agent);
  const scope = publication ? publicationScope(prompt) : undefined;

  // The tracked promise adopts the complete execution before its first asynchronous acquisition.
  const settled = Promise.withResolvers<BackgroundWorkResult>();
  const backgroundMeta = {
    id: childRunId,
    type: "subagent",
    description: descriptionText,
    ...childRunSummary(agentType, descriptionText),
    ...(continuation?.quietSuccess ? { quietSuccess: true as const } : {}),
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
      isIdle: () => activity.isIdle(),
      abort: () => { stalledGeneration = true; runner?.abort(); },
      timeoutMs: STALL_TIMEOUT_MS,
    },
  });

  const activity = createChildActivity({
    bump: bumpStall, intervalMs: deps.keepAliveIntervalMs ?? 60_000, reader: published.projectionReader, childSessionId,
    awaitsWork: () => childBackground.owner.tasks.awaitedTaskCount() > 0,
  });
  const slot = createChildSlot(deps.childSlots, activity.runsCall);
  const parentEnvironment = deps.inheritableRuntimeSurfaces.executionEnvironment;
  const environment = createAgentEnvironment({
    composition: deps.moduleSelection(), reader: published.projectionReader,
    sessionId: childSessionId, projectRoot: context.projectRoot, executionCwd,
    ...(options.preparation.sharesWorkCopy && parentEnvironment ? { shares: parentEnvironment } : {}),
    needsThisComputer: options.preparation.needsThisComputer, publishes: publication,
    headless: deps.inheritableRuntimeSurfaces.headless === true,
    continued: continuation !== undefined, commands: () => childBackground.owner.tasks, signal: dispatchSignal,
    onNotice: (operation) => {
      // The parent goes on while the environment starts, and its card links the child, whose status holds the wait.
      if (operation.type === "upsert" && operation.notice.presentation === "session.environment_wait") { acknowledge(); linkCard(); }
      published.emit("agent.notice.changed", { sessionId: childSessionId, data: { operation } });
    },
  });
  // Runs a failed run again from its recorded conversation. Its waits hold
  // the stall watchdog open, and its notice shows on the child's session.
  const recovery = createUnattendedRecovery({
    sessionId: childSessionId,
    runId: childRunId,
    caller: "subagent",
    unattendedRun: capabilityAccess.unattended === true,
    agentName: agentType,
    holdAlive: activity.keepAlive,
    onNotice: (operation) => { published.emit("agent.notice.changed", { sessionId: childSessionId, data: { operation } }); },
    awaitAccessSettled: deps.awaitModelAccessSettled,
    capacity: capacityWaitAuthority(published.eventStore, childSessionId),
  });
  const onEventWithStallBump = (event: RuntimeEvent): void => {
    activity.observe(event);
    published.onEvent(event);
    filteredOnEvent(event);
  };

  // Subagent loop drains its own injection queue. The handoff observer
  // nudges on every text-only turn until the handoff lands; once written,
  // the loop exits through its completion path (canComplete).
  const runInputs = createSubagentRunInputs((message, state) => published.projection?.queueUserMessage(message, state),
    () => recallQueuedInput({ queue: runInputs.queue, retire: (keys) => published.conversation.dropQueuedUserInputs(keys), projection: published.projection }), () => isPaused());
  const injectionQueue = runInputs.queue;
  const interrupts = createRunInterrupts({
    session: published, runId: childRunId, queue: injectionQueue, runEnd, conversation: childConversation,
    runner: () => runner, endPause: recovery.endPause, runSettled: settled.promise,
  });
  const { commandHandover } = deps.inheritableRuntimeSurfaces;
  const isPaused = (): boolean => runEnd.current.kind === "paused" && !isRuntimeInterruption(runEnd.current.by);
  const childBackground = createChildBackgroundExecution({
    conversation: childConversation, queue: injectionQueue, abort: () => runner?.abort(), onChildEvent: onEventWithStallBump,
    awaitDurableFacts: () => published.awaitDurableFacts(), records: { reader: published.projectionReader, sessionId: childSessionId },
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
      terminateBackgroundWork: (id) => childBackground.owner.tasks.terminate(id),
      stop: (by) => {
        if (by === "deletion") deleting = true;
        runEnd.stop(by === "agent" ? "agent" : "user");
      },
      interrupt: interrupts.interrupt,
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
  // Read for each run, because the child's environment opens only once the child has its slot.
  const runnerOptions = (briefedPersonWords: string | undefined): OmitAgentOptions<RunnableAgentOptions, "conversation" | "model"> => ({
    effort: typeof effortForRunner === "string" ? effortForRunner : undefined,
    requestSelection: (currentRoles) => resolveChildRole(agent, currentRoles, deps.briefScope) ?? { roleId: agent.kind === "persona" ? agent.role : "chat" },
    // One hold for every attempt of the child, so a recovered run keeps the pair that its first run resolved.
    roleHold: {},
    proactiveCompactionThreshold: deps.proactiveCompactionThreshold,
    purpose: { kind: "subagent", renderAs: promptKindForRunner, parentToolUseId: toolUseId, ...(briefedPersonWords ? { briefedPersonWords } : {}) },
    executionCwd,
    projectRoot: context.projectRoot,
    stateDir: context.stateDir,
    userDataRoot: deps.userDataRoot,
    accountHome: deps.accountHome,
    sessionDir: published.sessionDir,
    sessionEventStore: published.eventStore,
    sessionEventReader: published.projectionReader,
    onEvent: onEventWithStallBump,
    onSystemMessage: (message, level) => { published.emit("agent.system_message.recorded", { sessionId: childSessionId, data: { message, level } }); },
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
      // A wait for a slot is idle by design, as a queued dispatch is.
      requestGate: () => slot.lent ? activity.during(() => slot.reclaim(dispatchSignal)) : undefined,
      onTurnParked: async (ctx) => {
        // Only a cut turn parks as interrupted. Its run goes on or ends now, so it keeps its slot and meets a message as running.
        const cut = ctx.park === "interrupted";
        if (!cut) { runInputs.parked(ctx.park); slot.park(true); }
        await published.projection?.lifecycle.onTurnParked?.(ctx);
        if (cut) await interrupts.parked();
      },
      onHandoffStarted: () => { if (runInputs.handoffStarted()) log.info("subagent handoff admission closed", { childSessionId, childRunId }); },
      onHandoffReopened: runInputs.handoffReopened,
      onTurnResumed: () => {
        interrupts.continued();
        runInputs.resumed();
        slot.park(false);
        published.projection?.lifecycle.onTurnResumed?.();
      },
      onLoginWait: (waiting) => {
        activity.loginWait(waiting);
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
    ...(currentToolNames ? { savedWorkToolGrant: currentToolNames } : {}),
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
        handoff: { onContent: (payload) => { environment.handedOff(); runEnd.handOff(payload); }, ...(environment.own ? { workCopy: environment.own } : {}), onRejected: refusedHandoff.record, schema: scope ? publicationHandoff(scope) : options.answer ? answerHandoff(options.answer) : SUBAGENT_HANDOFF_SCHEMA },
        background: childBackground.owner,
      }),
      executionEnvironment: environment.current,
    },
    // Shared cap: grandchildren reserve from the same registry as this child.
    childSlots: slot.nested,
    subagentSessions: deps.subagentSessions,
    ...(isReadOnlyPersona(agent) ? { readOnly: true } : {}),
    resolveRoles: async (capture) => published.resolveRoles(capture ?? await deps.captureProviderConnection?.()),
    sessionEventWriter: published.eventWriter,
    ...(deps.usageProfile ? { usageProfile: deps.usageProfile } : {}),
    ...(deps.auditObserver ? { auditObserver: deps.auditObserver } : {}),
    ...(deps.usageObserver ? { usageObserver: deps.usageObserver } : {}),
  });

  // Read once per execution: the publication recorded it, and it never changes.
  let inheritedIntent: Promise<string | undefined> | undefined;
  const runTurn = (): Promise<AgentRunResult> => createAgentGeneration<RunnableAgentOptions>({ createRunner: deps.createRunner }).runTurn({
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
        // A notice that this run's own background work held is on its way through the child's queue, which commits it.
        const notices = await readConversationBackgroundNotifications(published.projectionReader, childSessionId, childConversationId);
        await commitHeldInput(childConversation, childConversationId, [], notices.filter(({ key }) => !childConversation.holdsBackgroundNotification(key)));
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
        if (!attempt.isRetry) await childConversation.commitSystemTurn(subagentTask, taskId);
        if (!attempt.isRetry && continuation && continuation.statedMaxTurns !== maxTurns) {
          await childConversation.commitSystemTurn(continuedTurnBudgetNotice(maxTurns), `subagent-budget:${childConversationId}:${continuation.attempt.expectedSeq}`);
        }
        priorMessages = (await childConversation.buildContext(restoredWait ? { allowAssistantTail: true } : undefined)).messages;
        childConversation.beginTurn();
        inheritedIntent ??= readRecordedInheritedIntent(published.projectionReader, childSessionId);
        const intent = await inheritedIntent;
        // A cut during the reads above found no runner to abort.
        if (dispatchAbort.signal.aborted) throw new AgentTurnAborted();
        const assignment = assignmentId === undefined ? undefined : reassignmentBrief(await childConversation.getState(), assignmentId);
        const run = runnerOptions(assignment ? assignment.words : await launchWords(priorMessages, () => childConversation.getState()));
        return {
          ...run,
          ...(intent === undefined ? {} : { purpose: { ...run.purpose, inheritedIntent: intent } }),
          lifecycle: { ...run.lifecycle, ...(restoredWait ? { restoredWait } : {}), ...(continuedWait ? { continuedWait } : {}) },
          model: selectedModel?.model ?? (modelString === undefined ? undefined : canonicalModelId(modelString)),
          speed: selectedModel === undefined ? speedForRunner : selectedModel.speed,
          providerOptions: selectedModel?.providerOptions ?? providerOptionsForRunner,
          standingBrief: async () => {
            const tree = await childConversation.getState();
            const launch = !assignment || publication ? launchAssignmentBrief(tree, deps.sessionId) : undefined;
            const brief = [launch, assignment?.brief, recordedEntryBrief(tree, taskId)].filter((part) => part !== undefined);
            return brief.length > 0 ? { text: brief.map((part) => part.text).join("\n\n"), images: brief.flatMap((part) => part.images) } : undefined;
          },
          conversation: {
            kind: "durable-tree",
            sessionId: childSessionId,
            conversationId: childConversationId,
            priorMessages,
            providerSessionKey: childConversationId,
            append: childConversation.recordCanonicalMessage,
            recordInterruption: interrupts.recordTurnEnd,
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
      acknowledge();
    },
    onContextStarted: (_context, attempt) => {
      interrupts.continued();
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
      if (!isRetry) linkCard();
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

  // A child that waits for its slot or its environment is idle by design, not
  // stalled: hold the keep-alive until the wait ends; after that the runner's
  // own events bump it.
  const runAfter = async (wait: () => Promise<void>, run: () => Promise<AgentRunResult>): Promise<AgentRunResult> => {
    try {
      await activity.during(wait);
    } catch (err) {
      // A dispatch cancelled in the wait is an intentional stop, not a failure:
      // settle it as `aborted` so the parent gets an interrupted result.
      if (dispatchAbort.signal.aborted) return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } };
      throw err;
    }
    return run();
  };
  const startRunner = (): Promise<AgentRunResult> => {
    const { open } = environment;
    // The parent hears of an environment that did not open as of any failed run.
    return open ? runAfter(() => open().catch((error: unknown) => { acknowledge(); throw error; }), runTurn) : runTurn();
  };

  const started = Promise.resolve().then(async (): Promise<AgentRunResult> => {
    try {
      if (continuation) {
        const cells = await readConversationQueuedUserInputs(published.projectionReader, childSessionId, childConversationId);
        ({ assignmentId, taskId } = await restoreAssignment(childConversation, continuation, cells, subagentTask, taskId));
        runInputs.adopt(cells, assignmentId);
      }
      if (dispatchAbort.signal.aborted) return { durationMs: 0, servedRequests: 0, terminal: { kind: "aborted" } };
      acquisition = acquireSlot();
      if (acquisition.status === "acquired") slot.hold(acquisition.reservation);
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
    if (acquisition.status === "acquired") return startRunner();
    const grant = acquisition.reservation;
    return runAfter(async () => { slot.hold(await grant); }, startRunner);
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
    if (environment.failedToLand(err)) runEnd.fail();
    throw err;
  }).finally(async () => {
    const end = trackLoopSpan("subagent-teardown", childSessionId);
    try {
      probeLoopUnit("subagent-teardown", "release-run", () => { slot.release(); activity.loopEnded(); });
      const failures = await settlementFailures([
        () => runInputs.close(),
        () => childBackground.close(),
        () => environment.end(runEnd.current.kind !== "paused" ? "ended" : runEnd.current.by === "exit" ? "handed_over" : "paused"),
        () => countRunUsage(stats, published, childRunId, continuation?.attempt.expectedSeq ?? 0),
      ]);
      if (failures.length > 0) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Subagent teardown failed");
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
  const resultContext = (): SubagentResultContext => {
    const cap = resultCharBudget(context.contextAdmission?.remainingChars(), deps.backgroundTasks.activeSubagentCount());
    context.contextAdmission?.reserve(childRunId, cap);
    return {
      agentType, childRunId, childSessionId, toolUseId, descriptionText, maxTurns,
      model: modelString,
      end: runEnd.current, textState, modelRequestId, stats, turnLog,
      parentToolUseId: context.parentToolUseId,
      budget: { cap, executionCwd, stateDir: context.stateDir, artifactScopeId: context.artifactScopeId, agentType },
    };
  };
  /** `result`, or the failure of a run whose changes did not land. */
  const landedResult = async (result: EndedWorkResult): Promise<EndedWorkResult> => {
    if (!environment.unlanded) return result;
    if (runEnd.current.kind !== "stopped") runEnd.fail();
    return unlandedRunResult(result, environment.unlanded, resultContext());
  };
  const resolveSettledRun = async (result: AgentRunResult): Promise<EndedWorkResult> => {
    const end = trackLoopSpan("subagent-completion", childSessionId);
    try {
      if (runEnd.current.kind === "paused") {
        return { status: "stopped", content: "Subagent interrupted.", usage: usageFromStats(stats, result.durationMs) };
      }
      return await landedResult(await probeLoopUnit("subagent-completion", "resolve-result", () => resolveSubagentResult(result, resultContext())));
    } finally {
      end();
    }
  };
  const resolveFailedRun = async (err: unknown, phase: "run" | "settlement"): Promise<EndedWorkResult> => {
    const delivered = phase === "run" && err instanceof HandoffCorrectionExhausted ? refusedHandoff.delivered() : undefined;
    if (delivered !== undefined) return landedResult(await deliveredHandoffResult(delivered, resultContext()));
    runEnd.fail();
    const failed = await failedRunResult(err, phase, resultContext());
    return environment.failedToLand(err) ? { ...failed, unlanded: err.work } : landedResult(failed);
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
      await interrupts.commitRunEnd(end.by);
      await commitHeldInput(childConversation, childConversationId, await readUnreadMessages(published.projectionReader, childSessionId));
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
        commitHeld: async (person) => commitHeldInput(childConversation, childConversationId, person, await readConversationBackgroundNotifications(published.projectionReader, childSessionId, childConversationId)),
      });
      // An environment failure publishes a terminal result without a generation to settle its wait.
      if (!runner && end.kind === "failed") await settleFailedCapacityContinuation(published.eventStore, childSessionId);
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
      activity.close();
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
  const settlement: ChildLaunch["settlement"] = async () => {
    const result = await settled.promise;
    return { result, ...(runEnd.current.kind === "handed_off" ? { handoff: runEnd.current.payload } : {}) };
  };
  return launched.promise.then((granted) => ({ acquisition: granted, settlement }));
}
