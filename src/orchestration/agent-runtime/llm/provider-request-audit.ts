import {
  recordImageRequest as recordImageRequestFact,
  recordProviderRequest,
  recordProviderRequestDispatched,
  recordProviderResponse,
  recordProviderStreamCompleted,
  recordProviderStreamEvent,
  recordProviderStreamStarted,
  recordProviderStreamSummary,
  type ConversationDedup,
  type ProviderRequestAuditContext,
} from "../../session/diagnostics/provider-request-audit-recorder.js";
import { planRequestHistory, requestHistorySource, type RequestHistorySource } from "../../session/diagnostics/request-history.js";
import { stageSessionContentBatches } from "../../../infra/substrate/session-content.js";
import type { ProviderRequestAuditFact } from "../../session/runtime-facts/provider-request-audit-facts.js";
import {
  providerRequestAuditOptions,
  type ImageRequestAuditInput,
  type PromptHistoryLowering,
  type PromptToolHistoryProjection,
  type ProviderRequestIdentity,
  type ProviderRequestAuditOmittedTool,
  type ProviderRequestAuditResponseInput,
  type ProviderRequestAuditTool,
  type ProviderStreamSummary,
  type ProviderStreamTelemetryCompletedInput,
  type ProviderStreamTelemetryEventInput,
  type ModelInteractionProfileId,
} from "../../session/runtime-facts/provider-request-audit-types.js";
import type { ProviderRequestOptions } from "../../../infra/providers/llm/access/provider-options.js";
import type { ModelSpeed } from "../../../infra/providers/llm/models/model-speed.js";
import type { RequestPurpose } from "../../../infra/providers/llm/usage/request-purpose.js";
import type { ReasoningEffort } from "../../../infra/providers/llm/models/models.js";
import type { TokenCountingPolicyIdentity } from "../compaction/token-counter.js";
import type { CacheRetention, ProviderRequestAttribution } from "./types.js";
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js";
import type { PromptKind } from "../request/prompt/system-prompt.js";
import type { SessionFactWriter } from "../../session/persistence/session-fact-writer.js";
import type { DurableOwner } from "../../../infra/substrate/facts/durable-owner.js";

export interface ProviderRequestAuditHandle {
  requestId: string;
  turn: number;
}

// Request, response, usage, context, and aggregate stream-summary records are
// durable session facts. Raw stream observations are retention-bounded debug
// records. Durable writes are acknowledged before their recording call settles.
export interface ProviderRequestAuditWriter {
  /** Opens the audit context for one provider request. The attribution is the
   *  serving client's, captured at the moment the request is sent: an
   *  automatic-chain failover sends a second request under a second
   *  attribution, and each gets its own record. */
  recordRequest(input: {
    requestId: string;
    turn: number;
    interactionProfileId: ModelInteractionProfileId;
    requestPurpose?: RequestPurpose;
    attribution: ProviderRequestAttribution;
    systemPrompt: string;
    messages: ReadonlyArray<ConversationMessage>;
    personMessageNumbering?: "standing" | "ordinary";
    tools: ReadonlyArray<ProviderRequestAuditTool>;
    omittedTools: ReadonlyArray<ProviderRequestAuditOmittedTool>;
    messageCount: number;
    estimatedContextTokens: number;
    attemptStaticTokens: number;
    /** What counted the tokens above (`PreparedRequestAttempt.tokenizer`). */
    tokenizer?: TokenCountingPolicyIdentity;
    reasoningEffort: ReasoningEffort | undefined;
    cacheRetention: CacheRetention | undefined;
    cacheKey: string | undefined;
    providerOptions: ProviderRequestOptions | undefined;
    speed?: ModelSpeed | undefined;
    toolHistoryProjection?: PromptToolHistoryProjection;
    historyLowering?: PromptHistoryLowering;
    /** The durable conversation-tree leaf that `messages` were assembled from (`captureTreeLeaf`). Absent for a
     *  conversation that has no durable tree. */
    treeLeafEntryId?: string | null;
    /** The canonical history of a request without a durable tree, before the projections that `messages` went through. */
    history?: readonly ConversationMessage[];
  }): ProviderRequestAuditHandle | Promise<ProviderRequestAuditHandle>;
  /** Reads the durable conversation-tree leaf that a request's history ends at. A request reads it once when it
   *  assembles its messages and records it for every attempt that sends them, because an attempt's own partial can
   *  move the leaf before the walk resamples the same prepared request. Present only for a conversation that has a
   *  durable tree. */
  captureTreeLeaf?(): Promise<string | null>;
  recordDispatch?(handle: ProviderRequestAuditHandle): void;
  recordResponse(handle: ProviderRequestAuditHandle, input: {
    outcome: ProviderRequestAuditResponseInput["outcome"];
    stopReason?: string;
    responseId?: string;
    error?: ProviderRequestAuditResponseInput["error"];
    transportContext?: ProviderRequestAuditResponseInput["transportContext"];
    servedSpeed?: ProviderRequestAuditResponseInput["servedSpeed"];
  }): void | Promise<void>;
  recordStreamStarted(handle: ProviderRequestAuditHandle): void | Promise<void>;
  recordStreamEvent(
    handle: ProviderRequestAuditHandle,
    input: Omit<ProviderStreamTelemetryEventInput, "requestId" | "identity" | "turn">,
  ): void | Promise<void>;
  recordStreamCompleted(
    handle: ProviderRequestAuditHandle,
    input: Omit<ProviderStreamTelemetryCompletedInput, "requestId" | "turn">,
  ): void | Promise<void>;
  recordStreamSummary?(
    handle: ProviderRequestAuditHandle,
    input: Omit<ProviderStreamSummary, "requestId" | "identity" | "turn">,
  ): void | Promise<void>;
}

/** The audit of the requests that a module sends in a runner's turn. An image request opens with `recordImageRequest`
 *  in place of `recordRequest`, then records its dispatch and its response as every provider request does. */
export interface ModuleRequestAuditWriter extends ProviderRequestAuditWriter {
  /** Opens the audit of one image request. Settles once the record is durable, so the request can then be sent. */
  recordImageRequest(input: Omit<ImageRequestAuditInput, "identity">): Promise<ProviderRequestAuditHandle>;
  recordDispatch(handle: ProviderRequestAuditHandle): Promise<void>;
}

interface ProviderRequestAuditWriterDeps {
  owner?: DurableOwner;
  /** Session tag for raw stream diagnostics. */
  sessionId?: string;
  /** Durable owner for session-backed audit facts. */
  writer?: Pick<SessionFactWriter, "record" | "recordBatch" | "stageSessionContentNodes">;
  identity: ProviderRequestIdentity;
  /** The register that this writer shares with other writers of the same owner. Absent: the writer keeps its own. */
  dedup?: ConversationDedup;
  promptKind: PromptKind;
  parentToolUseId?: string;
  /** In-memory observer of every recorded fact; a run that summarizes its own
   *  requests (headless) accumulates from here instead of re-reading a store. */
  observe?: (fact: ProviderRequestAuditFact) => void;
  /** Resolves the durable conversation-tree leaf (`captureTreeLeaf`), recorded
   *  as the Tier-1 tree pointer so the reconstruction helper can
   *  historical-fold the exact history. Injected by the orchestration layer
   *  that owns the tree (chat, workflow worker, subagent). */
  resolveTreeLeafEntryId?: () => Promise<string | null>;
  /** The conversation that the first request continues from, for requests that no conversation holds. */
  historySource?: RequestHistorySource;
}

export function createProviderRequestAuditWriter(
  deps: ProviderRequestAuditWriterDeps,
): ModuleRequestAuditWriter {
  const audit: ProviderRequestAuditContext = {
    ...(deps.owner ? { owner: deps.owner } : {}),
    ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
    ...(deps.writer ? { writer: deps.writer } : {}),
    ...(deps.observe ? { observe: deps.observe } : {}),
  };
  const starts = new Map<string, number>();
  const dedup: ConversationDedup = deps.dedup ?? {};
  let historySource = deps.historySource;

  /** Keeps the messages of `history` that nothing keeps yet, and returns where each of its messages is kept. The
   *  content is durable before the request's facts name it. */
  async function keepHistory(history: readonly ConversationMessage[] | undefined) {
    const { writer } = deps;
    if (!writer || !history) return undefined;
    const { parts, nodes } = planRequestHistory(history, historySource);
    await stageSessionContentBatches(nodes, (batch) => writer.stageSessionContentNodes(batch));
    return parts;
  }

  async function recordRequest(input: Parameters<ProviderRequestAuditWriter["recordRequest"]>[0]): Promise<ProviderRequestAuditHandle> {
    const auditOptions = providerRequestAuditOptions(input.providerOptions);
    const messageParts = await keepHistory(input.history);
    const requestId = await recordProviderRequest(audit, {
      requestId: input.requestId,
      identity: deps.identity,
      turn: input.turn,
      interactionProfileId: input.interactionProfileId,
      promptKind: deps.promptKind,
      ...(input.requestPurpose ? { requestPurpose: input.requestPurpose } : {}),
      systemPrompt: input.systemPrompt,
      messages: input.messages,
      ...(input.personMessageNumbering ? { personMessageNumbering: input.personMessageNumbering } : {}),
      messageCount: input.messageCount,
      estimatedContextTokens: input.estimatedContextTokens,
      attemptStaticTokens: input.attemptStaticTokens,
      ...(input.tokenizer === undefined ? {} : { tokenizer: input.tokenizer }),
      contextWindow: input.attribution.contextLimit,
      tools: input.tools,
      omittedTools: input.omittedTools,
      model: input.attribution.model,
      ...(input.attribution.candidateAttribution === undefined ? {} : { wireModelId: input.attribution.candidateAttribution.wireModelId }),
      accessProvider: input.attribution.accessProvider,
      accessProviderCandidate: input.attribution.accessProviderCandidate,
      ...(input.attribution.catalogProvenance === undefined ? {} : { catalogProvenance: input.attribution.catalogProvenance }),
      modelFamily: input.attribution.modelFamily,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.cacheRetention ? { cacheRetention: input.cacheRetention } : {}),
      ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}),
      ...(auditOptions !== undefined ? { providerOptions: auditOptions } : {}),
      ...(input.speed === undefined ? {} : { speed: input.speed }),
      ...(input.toolHistoryProjection ? { toolHistoryProjection: input.toolHistoryProjection } : {}),
      ...(input.historyLowering ? { historyLowering: input.historyLowering } : {}),
      ...(input.treeLeafEntryId === undefined ? {} : { treeLeafEntryId: input.treeLeafEntryId }),
      ...(messageParts ? { messageParts } : {}),
      ...(deps.parentToolUseId ? { parentToolUseId: deps.parentToolUseId } : {}),
    }, dedup);
    if (messageParts && input.history) historySource = requestHistorySource(requestId, input.history);
    starts.set(requestId, performance.now());
    return { requestId, turn: input.turn };
  }

  async function recordImageRequest(input: Parameters<ModuleRequestAuditWriter["recordImageRequest"]>[0]): Promise<ProviderRequestAuditHandle> {
    await recordImageRequestFact(audit, { ...input, identity: deps.identity });
    starts.set(input.requestId, performance.now());
    return { requestId: input.requestId, turn: input.turn };
  }

  async function recordDispatch(handle: ProviderRequestAuditHandle): Promise<void> {
    await recordProviderRequestDispatched(audit, {
      requestId: handle.requestId,
      identity: deps.identity,
      turn: handle.turn,
    });
  }

  async function recordResponse(
    handle: ProviderRequestAuditHandle,
    input: Parameters<ProviderRequestAuditWriter["recordResponse"]>[1],
  ): Promise<void> {
    const start = starts.get(handle.requestId);
    starts.delete(handle.requestId);
    // durationMs is monotonic awake time. Across a system sleep it is smaller
    // than the fact's wall-clock span (recorded timestamps keep running while
    // the monotonic clock freezes), and that divergence is the evidence a
    // request straddled a suspend - keep both clocks as they are.
    await recordProviderResponse(audit, {
      requestId: handle.requestId, identity: deps.identity, turn: handle.turn,
      outcome: input.outcome, durationMs: start === undefined ? 0 : Math.round(performance.now() - start),
      ...(input.stopReason ? { stopReason: input.stopReason } : {}),
      ...(input.responseId ? { responseId: input.responseId } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.transportContext ? { transportContext: input.transportContext } : {}),
      ...(input.servedSpeed ? { servedSpeed: input.servedSpeed } : {}),
    });
  }

  function recordStreamStarted(handle: ProviderRequestAuditHandle): void {
    recordProviderStreamStarted(audit, { requestId: handle.requestId, identity: deps.identity, turn: handle.turn });
  }

  function recordStreamEvent(handle: ProviderRequestAuditHandle, input: Parameters<ProviderRequestAuditWriter["recordStreamEvent"]>[1]): void {
    recordProviderStreamEvent(audit, { requestId: handle.requestId, identity: deps.identity, turn: handle.turn, ...input });
  }

  function recordStreamCompleted(handle: ProviderRequestAuditHandle, input: Parameters<ProviderRequestAuditWriter["recordStreamCompleted"]>[1]): void {
    recordProviderStreamCompleted(audit, { requestId: handle.requestId, turn: handle.turn, ...input });
  }

  async function recordStreamSummary(handle: ProviderRequestAuditHandle, input: Omit<ProviderStreamSummary, "requestId" | "identity" | "turn">): Promise<void> {
    await recordProviderStreamSummary(audit, { requestId: handle.requestId, identity: deps.identity, turn: handle.turn, ...input });
  }

  return {
    ...(deps.resolveTreeLeafEntryId ? { captureTreeLeaf: deps.resolveTreeLeafEntryId } : {}),
    recordRequest, recordImageRequest, recordDispatch, recordResponse, recordStreamStarted, recordStreamEvent, recordStreamCompleted, recordStreamSummary };
}
