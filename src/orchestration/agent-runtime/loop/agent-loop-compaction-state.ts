import { canUseCheckpoint, renderSessionNotesAutoCompactFallback, CHECKPOINT_TOOL_NAMES } from "../../../infra/definitions/agent-assets/session-notes.js";
import type { ExecutionWhitelist } from "../tools/dispatch/tool-policy.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import type { ConversationCheckpoint } from "../../session/persistence/conversation-checkpoint-facts.js";
import type { AgentLoopOptions, CompactionInstallation } from "../agent-loop-types.js";
import { createTokenEstimationCache, estimateConversationTokens } from "../compaction/token-counter.js";
import type { PlannedCompactionOperation } from "../compaction/triggers.js";
import type { CacheRetention, StreamEvent, ServingAttempt } from "../llm/types.js";
import type { ContentBlock, ConversationMessage, UnknownFields } from "../../../infra/providers/llm/conversation/conversation-message.js";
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
import { CHECKPOINT_PARTS, CHECKPOINT_SECTIONS, type CheckpointSection } from "../../../infra/definitions/checkpoint-sections.js";

const log = Log.create({ service: "agent-loop" });

const CHECKPOINT_WRITE_TOOLS: ReadonlySet<string> = new Set(["checkpoint_replace", "checkpoint_decide"]);
// A save round ends when every working-state section that it owes is written or confirmed, because some models send one
// write in each response. A response that saves a section for the first time in the round is progress, and the sections
// are few, so progress bounds itself. Every other response, such as a read, a refused write, or a failed answer, spends
// one of these attempts. The turn budget and the context limit, through overflow recovery, can end the round sooner.
const SAVE_ROUND_ATTEMPTS = 4;

type WorkingSection = typeof CHECKPOINT_PARTS.working[number];
type CheckpointWrite = Exclude<CheckpointSection, "decisions"> | "decision append" | "decision removal";

/** The working sections that a round must write or confirm: each text section, and each list that holds saved entries.
 *  An empty list is complete as it is. */
function owedSections(checkpoint: ConversationCheckpoint | undefined): readonly WorkingSection[] {
  return CHECKPOINT_PARTS.working.filter((section) => (section !== "relevantSkills" && section !== "references") || (checkpoint?.[section].length ?? 0) > 0);
}

const saveReminder = (text: string): string => `<context_window_reminder>\nThe checkpoint save is not complete${text} Do not continue the task or use other tools in this exhausted context.\n</context_window_reminder>`;

function saveRetryNotice(unsaved: readonly CheckpointWrite[]): string {
  const sections = unsaved.length === 0 ? "" : ` Still not saved: ${unsaved.join(", ")}.`;
  return saveReminder(`: no \`checkpoint_replace\` or \`checkpoint_decide\` call succeeded, or a refused write was not sent again successfully.${sections} For each refused write, read its error, remove obsolete material from the part it names if that part is over its limit, and send that write again. Save the sections that changed now.`);
}

function unwrittenSectionsNotice(unwritten: readonly WorkingSection[]): string {
  return saveReminder(`. Not written in this save: ${unwritten.join(", ")}. Write each of them that is empty or out of date with \`checkpoint_replace\`, one call for each section, all in one response when you can. If the saved text of all of them is still right, answer with one short sentence and no tool call: that confirms them and ends the save.`);
}

/** A decision append cannot repair a refused removal or vice versa. */
function checkpointWrite(call: { readonly name: string; readonly input: UnknownFields }): CheckpointWrite | undefined {
  if (call.name === "checkpoint_decide") return "decision append";
  const section = CHECKPOINT_SECTIONS.find((candidate) => candidate === call.input.section);
  return section === "decisions" ? "decision removal" : section;
}

const SAVE_ROUND_WHITELIST: ExecutionWhitelist = {
  tools: CHECKPOINT_TOOL_NAMES,
  deniedReason: (toolName) => `Tool '${toolName}' denied: this context window is exhausted and waits for its checkpoint save. Only checkpoint_read, checkpoint_replace, and checkpoint_decide run now. Save the checkpoint; the task continues in the next context.`,
};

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
  pushMessage(message: ConversationMessage): Promise<ConversationMessage>;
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
  // `written` holds what the round saved, and `refused` what its latest write of was refused. `owed` is known once the
  // round is announced. `asks` says which notice opens the next request.
  let planned: {
    operation: PlannedCompactionOperation; requests: number; attempts: number; announced: boolean; asks: "retry" | "unwritten" | undefined;
    written: Set<CheckpointWrite>; refused: Set<CheckpointWrite>; owed: readonly WorkingSection[];
  } | null = null;
  let idleCache: { key: string; observedAt: number; ttlMs: number } | undefined;
  // The tokens that a reset reopens at: prefix, checkpoint, brief, the modules'
  // contribution, and recovery text. Each installed reset records it; a run that opens above the trigger
  // measures it once. It is the same for every request until the next reset.
  let freshContextTokens: number | undefined;
  let deferralReported = false;
  const estimationCache = createTokenEstimationCache();
  const checkpointUsable = (): boolean => canUseCheckpoint(input.checkpoint !== undefined, input.surface.current().tools);
  /** A reset at the next request, which runs no save round and so no request of the turn budget. */
  const canCompact = (): boolean => checkpointUsable();
  /** A plan is admitted only when every attempt of its save round precedes
   *  the exhaustion turn, which runs only handoff. A round that needs more
   *  requests, because it saves one section in each, takes them only while
   *  they precede that turn too. */
  const canPlan = (): boolean => checkpointUsable() && input.withinTurnBudget(SAVE_ROUND_ATTEMPTS);

  const unwritten = (round: NonNullable<typeof planned>): readonly WorkingSection[] => round.owed.filter((section) => !round.written.has(section));

  const installHistory = (messages: ConversationMessage[]): void => {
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
      freshContextTokens = measured ?? measure(messages);
      deferralReported = false;
      return freshContextTokens;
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
      log.info("idle context reset withdrawn before preparation", { sessionId: input.options.sessionId ?? input.options.artifactScopeId, reason: signal.aborted ? "interrupted" : "disabled" });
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
    canCompact,
    canPlan,
    /** Whether an automatic reset is due at `contextTokens` (ARCH-CONTEXT-036):
     *  the context reached the first trigger that the fresh context is below.
     *  A reset that cannot reopen below a trigger is never due at it. The
     *  first deferral after each reset is recorded and shown once. Call it
     *  after the request context is selected, because the fresh context
     *  counts its prefix. */
    async automaticResetDue(contextTokens: number, contextLimit: number, configuredTokens: number): Promise<boolean> {
      const [first] = proactiveCompactionTriggers(contextLimit, configuredTokens);
      if (first === undefined || contextTokens < first) return false;
      if (freshContextTokens === undefined) {
        const installation = await prepareCompactedHistory({ saved: true });
        freshContextTokens = installation.measure(installation.additions);
      }
      const freshTokens = freshContextTokens;
      const trigger = effectiveProactiveTrigger(contextLimit, configuredTokens, freshTokens);
      if (trigger !== first && !deferralReported) {
        deferralReported = true;
        const sessionId = input.options.sessionId ?? input.options.artifactScopeId;
        DebugLog.record({ type: "agent.compaction.deferred", payload: { sessionId, freshContextTokens: freshTokens, triggerTokens: first, effectiveTriggerTokens: trigger || null, contextLimit } });
        const count = (tokens: number): string => tokens.toLocaleString("en-US");
        input.options.onSystemMessage?.(`Automatic compaction is deferred: a fresh context would start at about ${count(freshTokens)} tokens, which is not below its trigger of ${count(first)} tokens. ${trigger === 0
          ? "Only context overflow recovery resets this context."
          : `It now runs at ${count(trigger)} tokens, near the model's context window.`}`);
      }
      return trigger > 0 && contextTokens >= trigger;
    },
    /** The context size at which the next automatic reset runs under the
     *  pinned request's configuration, or 0 when none can run: no trigger
     *  qualifies, or no plan can be admitted before the turn cap. Each
     *  context measurement carries it to clients. */
    effectiveTrigger(): number {
      if (planned === null && !canPlan()) return 0;
      return effectiveProactiveTrigger(input.attempt().contextLimit, input.surface.current().runtimeConfig.proactiveCompactionThreshold, freshContextTokens);
    },
    async applyCheckpoint(settled: SettledCompaction, turnSignal: AbortSignal, interruptSignal: AbortSignal): Promise<void> {
      const { operation } = settled;
      if (operation.kind === "idle" && (!settled.saved || input.options.signal?.aborted || interruptSignal.aborted)) {
        if (!input.options.signal?.aborted && !interruptSignal.aborted) input.options.onSystemMessage?.("Idle checkpoint did not save session notes. Context has been kept.", "error");
        return;
      }
      if (operation.kind === "automatic") {
        const result = await runProactiveCompaction({ ...resetInput(settled), contextLimit: input.attempt().contextLimit });
        if (result.applied) input.setMessages(result.newMessages);
      } else await runRequested(turnSignal, { ...settled, operation });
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
      planned = { operation, requests: 0, attempts: 0, announced: false, asks: undefined, written: new Set(), refused: new Set(), owed: [] };
    },
    /** Writes the planned checkpoint instruction once, and before the request
     *  that asks again, the notice that names what is still unsaved. The loop calls
     *  it at the request boundary after it pins the checkpoint request's surface,
     *  so the `recall` hint names a tool only when that request offers it. A plan
     *  made while parked otherwise reads the surface pinned before the park. */
    async announce(): Promise<void> {
      if (!planned) return;
      if (planned.asks === "retry") await input.pushUser(saveRetryNotice([...planned.refused]));
      if (planned.asks === "unwritten") await input.pushUser(unwrittenSectionsNotice(unwritten(planned)));
      if (planned.announced) return;
      planned.announced = true;
      planned.owed = owedSections(await input.checkpoint?.read());
      await input.pushUser(input.checkpoint
        // Only a subagent and a workflow agent work from a standing brief, and both inherit their design intent.
        ? renderSessionNotesAutoCompactFallback({ has: input.surface.current().capabilities, role: input.options.standingBrief ? "child" : "root" })
        : "Save one concise checkpoint of the current task state now. Do not continue the task or give a final answer in this response.");
    },
    hasPlanned(): boolean {
      return planned !== null;
    },
    /** While an announced plan waits for its save, only the checkpoint tools run. */
    executionWhitelist(): ExecutionWhitelist | undefined {
      return planned?.announced ? SAVE_ROUND_WHITELIST : undefined;
    },
    isIdle(): boolean { return planned?.operation.kind === "idle"; },
    /** Drops the plan and returns its operation, or null when none was planned. */
    discard(): PlannedCompactionOperation | null {
      const operation = planned?.operation ?? null;
      planned = null;
      return operation;
    },
    /** Settles the plan against the response that answered its instruction.
     *  The round, not one response, decides the save: the checkpoint is saved
     *  when the response served, a checkpoint write in the round succeeded,
     *  every refused write was retried successfully, and every owed section
     *  was written or confirmed. An answer with no call to the notice that
     *  names unwritten sections confirms their saved text. Until then a plan
     *  that resets is asked again while attempts and the turn budget remain.
     *  An idle plan keeps its context when it does not save, so it is asked
     *  again only after a first read and after a response that saved a section
     *  and had no write refused. */
    settle(responseOk: boolean, calls: readonly { name: string; input: UnknownFields; ok: boolean }[]): SettledCompaction | null {
      if (!planned) return null;
      planned.requests += 1;
      const writtenBefore = planned.written.size;
      for (const call of calls) {
        if (!CHECKPOINT_WRITE_TOOLS.has(call.name)) continue;
        const write = checkpointWrite(call);
        if (!write) continue;
        if (call.ok) planned.written.add(write);
        if (call.ok) planned.refused.delete(write);
        else planned.refused.add(write);
      }
      const progressed = planned.written.size > writtenBefore;
      if (!progressed) planned.attempts += 1;
      if (planned.asks === "unwritten" && responseOk && calls.length === 0) planned.owed = [];
      const writesAccepted = planned.written.size > 0 && planned.refused.size === 0;
      const saved = responseOk && writesAccepted && unwritten(planned).length === 0;
      const firstRead = planned.requests === 1 && responseOk && calls.length > 0 && calls.every((call) => call.name === "checkpoint_read" && call.ok);
      const asksAgain = planned.operation.kind !== "idle" || firstRead || (responseOk && progressed && writesAccepted);
      if (!saved && asksAgain && planned.attempts < SAVE_ROUND_ATTEMPTS && input.withinTurnBudget(1)) {
        planned.asks = firstRead ? undefined : writesAccepted ? "unwritten" : "retry";
        return null;
      }
      const { operation, requests } = planned;
      const missing = unwritten(planned);
      planned = null;
      if (operation.kind === "idle") idleCache = undefined;
      else if (!saved) log.info("context reset without a checkpoint save", { sessionId: input.options.sessionId ?? input.options.artifactScopeId, kind: operation.kind, requests, missing });
      return { operation, saved };
    },
  };
}
