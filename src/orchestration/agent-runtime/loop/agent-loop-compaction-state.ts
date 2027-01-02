import { canUseCheckpoint, renderSessionNotesAutoCompactFallback, CHECKPOINT_TOOL_NAMES } from "../../../infra/definitions/agent-assets/session-notes.js";
import type { ExecutionWhitelist } from "../tools/dispatch/tool-policy.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import type { ConversationCheckpoint } from "../../session/persistence/conversation-checkpoint-facts.js";
import type { AgentLoopOptions, CompactionInstallation } from "../agent-loop-types.js";
import { createTokenEstimationCache, estimateConversationTokens } from "../compaction/token-counter.js";
import type { PlannedCompactionOperation } from "../compaction/triggers.js";
import type { CacheRetention, StreamEvent, ServingAttempt } from "../llm/types.js";
import type { ContentBlock, ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { contextKeptRecordId } from "../../session/conversation/turn-end-record.js";
import { redactMessage } from "../../session/conversation/redact-message.js";
import { turnContextEntry } from "../request/prompt/agent-loop-turn-context.js";
import { modelRequestRoute, type createActiveRequestContext } from "../request/active-request-context.js";
import type { RequestToolSurfaceOwner } from "../request/request-tool-surface.js";
import type { ModelInteractionProfile } from "../request/prompt/model-interaction-profile.js";
import { applyCompaction } from "../compaction/apply.js";
import { runManualVisibleCompaction, runProactiveCompaction } from "../compaction/triggers.js";
import type { AssistantTurnResult } from "./turn/assistant-turn-result.js";
import type { OutgoingContextSnapshot } from "../request/context-token-anchor.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { DebugLog } from "../../../infra/diagnostics/debug-log.js";
import { effectiveProactiveTrigger, proactiveCompactionTriggers } from "../compaction/compaction-policy.js";
import { renderConversationCheckpoint } from "../../session/conversation-records/conversation-checkpoint.js";
import { isAgentRuntimeError, isContentBlock } from "../llm/routing/runtime-errors.js";

const log = Log.create({ service: "agent-loop" });

const SAVE_TOOL = "checkpoint_save";
// One successful call saves the whole working state and ends the round. A response without one, such as a refused call or
// an answer in text, is asked again up to this many requests. The turn budget can end the round sooner.
const SAVE_ROUND_REQUESTS = 4;

const SAVE_AGAIN_NOTICE = `<context_window_reminder>\nThe checkpoint is not saved: no \`${SAVE_TOOL}\` call succeeded. If a call was refused, read its error and correct what it names. Call \`${SAVE_TOOL}\` once now, with every field. Do not continue the task or use other tools in this exhausted context.\n</context_window_reminder>`;

// The history keeps the notice that the window is exhausted, so a save round that ends without a reset withdraws it.
const SAVE_WITHDRAWN_NOTICE = "<context_window_reminder>\nThe checkpoint save ended without a reset, so this context window stays open with all its messages. The request to save and the order not to continue no longer apply, and every tool is available again. The runtime asks for a save again when one is due.\n</context_window_reminder>";

const SAVE_ROUND_WHITELIST: ExecutionWhitelist = {
  tools: CHECKPOINT_TOOL_NAMES,
  deniedReason: (toolName) => `Tool '${toolName}' denied: this context window is exhausted and waits for its checkpoint save. Only the checkpoint tools run now. Save with ${SAVE_TOOL}; the task continues in the next context.`,
};

/** When the next automatic reset runs, as the transcript states it with `subject` as its first words. `windowShare` is
 *  the last trigger, the one near the model's window. */
function nextReset(trigger: number, windowShare: number | undefined, subject = "Automatic compaction"): string {
  if (trigger === 0) return "Only context overflow recovery resets this context.";
  const size = `${trigger.toLocaleString("en-US")} tokens`;
  return trigger === windowShare ? `${subject} now runs at ${size}, near the model's context window.` : `${subject} runs at ${size}.`;
}

/** A plan with the outcome of its save round. */
export interface SettledCompaction {
  readonly operation: PlannedCompactionOperation;
  readonly saved: boolean;
}

const RECALL_HINT = "Use the read-only `recall` tool to recover missing details from recorded history; use `expand` for a known durable entry ID.";
const SKILL_RELOAD_HINT = "Reload the listed relevant skills that still apply with the `skill` tool.";

/** The text that opens a fresh context: the checkpoint or its absence, the
 *  standing brief, the modules' contribution, and one recovery instruction
 *  chosen by the save state. It never points to a checkpoint that does not
 *  exist. */
function renderCompactionOpening(input: {
  readonly checkpoint: ConversationCheckpoint | undefined;
  readonly brief: string | undefined;
  readonly contribution: string | undefined;
  readonly saved: boolean;
  readonly recallAvailable: boolean;
  /** The agent check of the request that opens the fresh context. */
  readonly capabilities: CapabilityCheck;
}): string {
  const recall = input.recallAvailable ? [RECALL_HINT] : [];
  const restore = input.checkpoint && input.checkpoint.relevantSkills.length > 0 && input.capabilities("skill")
    ? [...recall, SKILL_RELOAD_HINT] : recall;
  const recoveryLines = (): string[] => {
    if (input.checkpoint && input.saved) return [...restore, "Continue the task from the checkpoint above."];
    if (input.checkpoint) return ["This reset came before a checkpoint save, so the checkpoint above may not include the latest work.", ...restore, "Then continue the task."];
    if (input.brief) return [...recall, "Continue the task from the brief above."];
    if (input.recallAvailable) return ["Use the read-only `recall` tool to recover the latest user request and the work done for it from recorded history, then continue the task."];
    return ["Ask the person what to continue."];
  };
  const recovery = recoveryLines();
  return [
    input.checkpoint ? renderConversationCheckpoint(input.checkpoint, input.capabilities) : "No checkpoint has been saved.",
    ...(input.brief ? [`# Brief\n\n${input.brief}`] : []),
    ...(input.contribution ? [input.contribution] : []),
    ["A fresh context window has started without summarizing the prior conversation.", ...recovery].join(" "),
  ].join("\n\n");
}

interface CompactionStateInput {
  options: AgentLoopOptions;
  messages(): ConversationMessage[];
  surface: RequestToolSurfaceOwner;
  requestContext: ReturnType<typeof createActiveRequestContext>;
  initialInteractionProfile: ModelInteractionProfile;
  prepareCurrentPrompt(profile: ModelInteractionProfile): Promise<void>;
  selectAttempt(attempt: ServingAttempt): void;
  attempt(): ServingAttempt;
  /** The standing context of the logical turn, which the fresh context records after its opening (ARCH-CONTEXT-042). */
  turnContext(): string | undefined;
  admitSurface(surface: Awaited<ReturnType<RequestToolSurfaceOwner["resolve"]>>): void;
  /** Whether the requests up to `requestsAhead` from now all precede the exhaustion turn at the run's turn cap. */
  withinTurnBudget(requestsAhead: number): boolean;
  carryTurnEnd(): boolean;
  setMessages(messages: ConversationMessage[]): void;
  onEvent(event: StreamEvent): void;
  pushUser(content: string): void | Promise<void>;
  pushMessage(message: ConversationMessage, humanTyped?: boolean, entryId?: string): Promise<ConversationMessage>;
  /** Reports the system-origin messages that durable history already
   *  holds, as `pushUser` reports the ones it appends. */
  onUserMessage?: AgentLoopOptions["onUserMessage"];
  checkpoint?: AgentLoopOptions["checkpoint"];
  recallAvailable(): boolean;
}

function openingContent(text: string, images: readonly Extract<ContentBlock, { type: "image" }>[]): string | ContentBlock[] {
  return images.length === 0 ? text : [{ type: "text", text }, ...images];
}

/** Owns the loop's compaction plan and all history replacement side effects. */
export function createAgentLoopCompactionState(input: CompactionStateInput) {
  // `notice` is what the next request boundary writes, and `saved` whether a save of the round succeeded. `contextLimit`
  // is the window of the route that the round was planned on, which a later route of the same request can undercut.
  let planned: { readonly operation: PlannedCompactionOperation; contextLimit: number; requests: number; notice: "save" | "again" | undefined; saved: boolean } | null = null;
  let installed = 0;
  let idleCache: { key: string; observedAt: number; ttlMs: number } | undefined;
  // The context size that the next automatic reset must lie above: the tokens that a reset reopens at (prefix,
  // checkpoint, brief, the modules' contribution, and recovery text), or the size at which the provider blocked a
  // save. Each installed reset records it; a run that opens above the trigger measures it once. It is the same for
  // every request until the next reset or blocked save.
  let floorTokens: number | undefined;
  let deferralReported = false;
  const estimationCache = createTokenEstimationCache();
  /** Whether a reset can run. One that runs no save round needs no request of the turn budget. */
  const checkpointUsable = (): boolean => canUseCheckpoint(input.checkpoint !== undefined, input.surface.current().tools);
  /** A plan is admitted only when every request of its save round precedes
   *  the exhaustion turn, which runs only handoff. */
  const canPlan = (): boolean => checkpointUsable() && input.withinTurnBudget(SAVE_ROUND_REQUESTS);
  const sessionId = (): string | undefined => input.options.sessionId ?? input.options.artifactScopeId;

  /** The one end of a save round without a reset: a failed request, a round
   *  that stayed unsaved, an interrupt, or a reset that was withdrawn. It
   *  withdraws the announced order to save and stop, and every later request
   *  reads that. No request follows a compaction that parks, so its exchange
   *  leaves the last turn's end as it was: the history carries the recorded
   *  end that waits for the person past it, as a reset does. */
  const keepContext = async ({ kind, after }: PlannedCompactionOperation): Promise<void> => {
    if (kind === "idle") idleCache = undefined;
    const turnEnd = after === "park" && input.carryTurnEnd() ? await input.options.persistence.carryTurnEnd?.() : undefined;
    if (turnEnd) input.messages().push(turnEnd);
    const message = await input.pushMessage({ kind: "user", content: SAVE_WITHDRAWN_NOTICE }, false, after === "park" ? contextKeptRecordId() : undefined);
    if (message.kind === "user") input.onUserMessage?.(message.content, "system", message);
  };

  /** Ends the plan without a reset. A plan whose order was never announced leaves no trace. */
  const withdraw = async (): Promise<void> => {
    if (!planned) return;
    const { operation, notice } = planned;
    planned = null;
    if (notice !== "save") await keepContext(operation);
  };

  const installHistory = (messages: ConversationMessage[]): void => {
    installed += 1;
    idleCache = undefined;
    input.setMessages(messages);
    input.requestContext.anchor.reset();
  };

  /** The one recorded message that opens the fresh context (ARCH-CONTEXT-027),
   *  with the images of the brief after its text. `saved` says whether the
   *  agent saved its checkpoint for this reset. */
  const prepareCompactedHistory = async ({ saved }: { saved: boolean }): Promise<CompactionInstallation> => {
    const checkpoint = await input.checkpoint?.read();
    const brief = await input.options.standingBrief?.();
    const contribution = await input.options.resetContribution?.();
    const turnContext = input.turnContext();
    const additions = [
      redactMessage({ kind: "user", content: openingContent(renderCompactionOpening({ checkpoint, brief: brief?.text, contribution, saved, recallAvailable: input.recallAvailable(), capabilities: input.surface.current().capabilities }), brief?.images ?? []) }, false),
      ...turnContext === undefined ? [] : [redactMessage(turnContextEntry(turnContext), false)],
    ];
    const tokenPolicy = input.requestContext.tokenPolicy();
    let measured: number | undefined;
    const measure = (messages: readonly ConversationMessage[]): number => {
      measured = input.requestContext.prefixTokens() + estimateConversationTokens(messages, tokenPolicy, estimationCache);
      return measured;
    };
    return { additions, measure, async install(messages, recorded) {
      installHistory(messages);
      for (const addition of additions) {
        const message = recorded ? addition : await input.pushMessage(addition);
        if (message.kind !== "user") continue;
        input.onUserMessage?.(message.content, "system", message);
      }
      if (!recorded) input.requestContext.anchor.reset();
      floorTokens = measured ?? measure(messages);
      deferralReported = false;
      return floorTokens;
    } };
  };

  const resetInput = ({ operation, saved }: SettledCompaction) => ({
    messages: input.messages(), onEvent: input.onEvent,
    tokensBefore: input.requestContext.anchor.estimate(),
    prepareCompactedHistory: () => prepareCompactedHistory({ saved }), after: operation.after, carryTurnEnd: input.carryTurnEnd(),
    emitContextUpdate: () => input.requestContext.anchor.emit(), options: input.options,
  });

  const runRequested = async (signal: AbortSignal, settled: SettledCompaction & { operation: Exclude<PlannedCompactionOperation, { kind: "automatic" }> }): Promise<void> => {
    const { operation } = settled;
    const surface = await input.surface.resolve();
    if (operation.kind === "idle" && (surface.runtimeConfig.idleCompaction === false || surface.runtimeConfig.proactiveCompactionThreshold <= 0 || signal.aborted)) {
      log.info("idle context reset withdrawn before preparation", { sessionId: sessionId(), reason: signal.aborted ? "interrupted" : "disabled" });
      return;
    }
    // The turn budget was judged when the plan was admitted; the surface resolved again.
    if (!checkpointUsable()) return;
    const runtime = surface.providerRuntime;
    const route = runtime?.mainRoute ?? modelRequestRoute(input.options.client, input.options.providerOptions, input.options.speed);
    const request = runtime?.admittedRequest ?? await surface.admitProviderRequest(route.client, signal, route);
    const attempt = runtime?.plannedAttempt ?? await request.plannedAttempt(route.providerOptions);
    input.selectAttempt(attempt);
    await input.prepareCurrentPrompt(runtime?.interactionProfile ?? input.initialInteractionProfile);
    input.requestContext.select(surface, attempt);
    input.admitSurface(surface);
    if (operation.kind === "idle") {
      if (!signal.aborted) await applyCompaction({ ...resetInput(settled), signal });
    } else await runManualVisibleCompaction(resetInput(settled));
  };

  return {
    prepareCompactedHistory,
    checkpointUsable,
    canPlan,
    /** The trigger of an automatic reset that is due at `contextTokens` (ARCH-CONTEXT-036), or undefined when none is:
     *  the context reached the first trigger above the fresh context and above
     *  the size of a blocked save. A reset that cannot reopen below a trigger
     *  is never due at it. The first deferral after each reset is recorded and shown once. Call it
     *  after the request context is selected, because the fresh context
     *  counts its prefix. */
    async dueTrigger(contextTokens: number, contextLimit: number, configuredTokens: number): Promise<number | undefined> {
      const triggers = proactiveCompactionTriggers(contextLimit, configuredTokens);
      const [first] = triggers;
      if (first === undefined || contextTokens < first) return undefined;
      if (floorTokens === undefined) {
        const installation = await prepareCompactedHistory({ saved: true });
        floorTokens = installation.measure(installation.additions);
      }
      const freshTokens = floorTokens;
      const trigger = effectiveProactiveTrigger(contextLimit, configuredTokens, freshTokens);
      if (trigger !== first && !deferralReported) {
        deferralReported = true;
        DebugLog.record({ type: "agent.compaction.deferred", payload: { sessionId: sessionId(), freshContextTokens: freshTokens, triggerTokens: first, effectiveTriggerTokens: trigger || null, contextLimit } });
        const count = (tokens: number): string => tokens.toLocaleString("en-US");
        input.options.onSystemMessage?.(`Automatic compaction is deferred: a fresh context would start at about ${count(freshTokens)} tokens, which is not below its trigger of ${count(first)} tokens. ${nextReset(trigger, triggers.at(-1), "It")}`);
      }
      return trigger > 0 && contextTokens >= trigger ? trigger : undefined;
    },
    /** The context size at which the next automatic reset runs under the
     *  pinned request's configuration, or 0 when none can run: no trigger
     *  qualifies, or no plan can be admitted before the turn cap. Each
     *  context measurement carries it to clients. */
    effectiveTrigger(): number {
      if (planned === null && !canPlan()) return 0;
      return effectiveProactiveTrigger(input.attempt().contextLimit, input.surface.current().runtimeConfig.proactiveCompactionThreshold, floorTokens);
    },
    /** Runs the reset of a settled round. A round that ends without one keeps its context. */
    async applyCheckpoint(settled: SettledCompaction, turnSignal: AbortSignal, interruptSignal: AbortSignal): Promise<void> {
      const { operation } = settled;
      const before = installed;
      if (operation.kind === "idle" && (!settled.saved || input.options.signal?.aborted || interruptSignal.aborted)) {
        if (!input.options.signal?.aborted && !interruptSignal.aborted) input.options.onSystemMessage?.("Idle checkpoint did not save session notes. Context has been kept.", "error");
      } else if (operation.kind === "automatic") {
        const result = await runProactiveCompaction({ ...resetInput(settled), contextLimit: input.attempt().contextLimit });
        if (result.applied) input.setMessages(result.newMessages);
      } else await runRequested(turnSignal, { ...settled, operation });
      if (installed === before && !input.options.signal?.aborted) await keepContext(operation);
    },
    observeCache(usage: AssistantTurnResult["usageAnchor"], snapshot: OutgoingContextSnapshot, attempt: ServingAttempt, observedAt: number, cacheRetention: CacheRetention | undefined): void {
      const key = JSON.stringify([snapshot.anchorKey, attempt.credentialLineage, attempt.accessProviderCandidate, cacheRetention]);
      if (idleCache?.key !== key || usage?.cacheRetentionMs === null) idleCache = undefined;
      if (usage?.cacheRetentionMs && usage.cacheReadTokens + usage.cacheWriteTokens > 0) idleCache = { key, observedAt, ttlMs: usage.cacheRetentionMs };
      else if (idleCache && (usage?.cacheReadTokens ?? 0) > 0) idleCache.observedAt = observedAt;
      else idleCache = undefined;
    },
    parkedCache() {
      return idleCache ? { observedAt: idleCache.observedAt, ttlMs: idleCache.ttlMs, contextTokens: input.requestContext.anchor.estimate() } : undefined;
    },
    /** Plans a compaction. The checkpoint instruction waits for `announce`. */
    schedule(operation: PlannedCompactionOperation): void {
      if (operation.kind === "idle") {
        idleCache = undefined;
        input.options.onSystemMessage?.("Idle compaction: saving session notes before the observed prompt cache expires.");
      }
      planned = { operation, contextLimit: input.attempt().contextLimit, requests: 0, notice: "save", saved: false };
    },
    /** Writes the planned checkpoint instruction once, and the notice that asks
     *  again before each later request of the round. The loop calls
     *  it at the request boundary after it pins the checkpoint request's surface,
     *  so the `recall` hint names a tool only when that request offers it. A plan
     *  made while parked otherwise reads the surface pinned before the park. */
    async announce(): Promise<void> {
      if (!planned?.notice) return;
      const { notice } = planned;
      planned.notice = undefined;
      planned.contextLimit = input.attempt().contextLimit;
      if (notice === "again") {
        await input.pushUser(SAVE_AGAIN_NOTICE);
        return;
      }
      const intent = (await input.checkpoint?.read())?.designIntent;
      await input.pushUser(renderSessionNotesAutoCompactFallback({
        has: input.surface.current().capabilities,
        // Only a subagent and a workflow agent work from a standing brief, and both inherit their design intent.
        role: input.options.standingBrief ? "child" : "root",
        savedDesignIntent: !intent?.text ? "none" : intent.approved ? "approved" : "draft",
      }));
    },
    hasPlanned(): boolean {
      return planned !== null;
    },
    /** While a plan waits for its save, only the checkpoint tools run. Read it after `announce`. */
    executionWhitelist(): ExecutionWhitelist | undefined {
      return planned ? SAVE_ROUND_WHITELIST : undefined;
    },
    operation: (): PlannedCompactionOperation | undefined => planned?.operation,
    /** Drops the plan for a reset or a handoff that takes its place. */
    discard(): void { planned = null; },
    /** Records whether `calls` saved the checkpoint, and returns whether the
     *  round has its save. The save is durable however the response ends. */
    savedBy(calls: readonly { readonly id: string; readonly name: string }[], results: readonly { readonly toolUseId: string; readonly outcome: string }[]): boolean {
      if (!planned) return false;
      planned.saved ||= calls.some((call) => call.name === SAVE_TOOL && results.some((result) => result.toolUseId === call.id && result.outcome === "ok"));
      return planned.saved;
    },
    /** Settles the plan against the response that answered its instruction.
     *  Without a save it asks again while requests and the turn budget remain. */
    settle(): SettledCompaction | null {
      if (!planned) return null;
      planned.requests += 1;
      const { operation, requests, saved } = planned;
      if (!saved && requests < SAVE_ROUND_REQUESTS && input.withinTurnBudget(1)) {
        planned.notice = "again";
        return null;
      }
      planned = null;
      if (operation.kind !== "idle" && !saved) log.info("context reset without a checkpoint save", { sessionId: sessionId(), kind: operation.kind, requests });
      return { operation, saved };
    },
    withdraw,
    /** Ends the save round whose request failed with `error` after its retries
     *  and routes. Returns the operation when the context is kept and the run
     *  goes on: the provider blocked the save itself, which moves the next
     *  automatic reset to the first trigger above the current context and above
     *  the trigger that the save crossed (ARCH-CONTEXT-036), or the compaction
     *  was idle, whose failure starts no work (PI-AGENT-091). Returns null when
     *  no save was planned, and for an outage, which ends the run as it ends
     *  any other request. */
    async withdrawFailed(error: unknown): Promise<PlannedCompactionOperation | null> {
      if (!planned || !isAgentRuntimeError(error)) return null;
      const { operation, contextLimit } = planned;
      await withdraw();
      const blocked = isContentBlock(error);
      const kept = blocked || operation.kind === "idle";
      log.info("checkpoint save failed", { sessionId: sessionId(), kind: operation.kind, error: error._tag, blocked, kept });
      if (blocked) {
        const configured = input.surface.current().runtimeConfig.proactiveCompactionThreshold;
        floorTokens = Math.max(input.requestContext.anchor.estimate(), operation.kind === "automatic" ? operation.trigger : 0);
        deferralReported = true;
        input.options.onSystemMessage?.(`The provider blocked the checkpoint save, so the context has been kept. ${nextReset(effectiveProactiveTrigger(contextLimit, configured, floorTokens), proactiveCompactionTriggers(contextLimit, configured).at(-1))}`);
      } else if (kept) {
        input.options.onSystemMessage?.(`The checkpoint save failed, so the context has been kept. ${("copy" in error ? error.copy?.message : undefined) ?? error.message}`, "error");
      }
      return kept ? operation : null;
    },
  };
}
