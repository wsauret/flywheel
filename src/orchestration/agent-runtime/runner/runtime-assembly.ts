/**
 * Single boundary that turns `AgentOptions` plus a live `ModelClient`
 * into a ready-to-run `AgentLoopOptions`. The runner owns lifecycle only.
 * The inputs of the run's requests (tool exposure, system prompt, history
 * source) come from request-inputs.ts, which a pre-start reads too; this
 * file adds the resources of the run's turns: usage, the provider request
 * audit, event mapping, and lifecycle hooks.
 */

import { repositoryObservers } from "../../module-contract/module-catalog.js";
import { accountAuthDir } from "../../../infra/platform/files/paths.js";
import { canonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js";
import { executionEnvironmentOf } from "../tools/environment/local-environment.js";
import { mergeAbortSignals } from "../../../infra/timing/abort.js";
import type { AgentLoopOptions } from "../agent-loop-types.js";
import type { ContentBlock as LLMContentBlock } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { createExecutionNotesHook } from "../loop/nudges/execution-notes.js";
import type { AgentOptions, RunnableAgentOptions } from "../types.js";
import type { ToolAttributionIdentity } from "../tools/types.js";
import type { ProviderRequestAuditHandle, ProviderRequestAuditWriter } from "../llm/provider-request-audit.js";
import type { RequestToolSurfaceOwner } from "../request/request-tool-surface.js";
import { emitTurnAssistant, emitUser } from "./emit.js";
import { prepareRuntimeUsage } from "../request/usage/runtime-usage.js";
import { createRuntimeRequestAudit } from "../request/runtime-conversation.js";
import { createRuntimeStreamEvents } from "./stream-events/runtime-stream-events.js";
import { workflowPromptPrefixHold } from "../loop/turn/prompt-prefix-hold.js";
import { openRequestInputs, type RequestInputsSource } from "../request/request-inputs.js";
import { isChatFacing } from "../request/prompt/request-system-prompt.js";
import { requestPurposeOf } from "../request/prompt/agent-purpose.js";

interface AssembleInput extends RequestInputsSource {
  signal: AbortSignal;
  /** Durable runner signal, distinct from the merged per-turn interrupt signal. */
  disposalSignal: AbortSignal;
  /** User-typed instruction this send() represents. The loop seeds it as the
   *  trailing user message unless the caller supplied `priorMessages` (chat
   *  path), in which case the seed is skipped. `null` is a respawn wake: the
   *  loop life exists only to drain its mailbox, so there is nothing to seed. */
  instruction: string | null;
  /** Effect-owned current-turn interruption seam for the active runner. */
  currentTurn: AgentLoopOptions["currentTurn"];
}

/** The run's stop signal: the caller-supplied lifecycle signal merged with the
 *  runner bridge's abort, so either side stops the run. */
export function resolveRunnerSignal(options: AgentOptions, abortSignal: AbortSignal): AbortSignal {
  return mergeAbortSignals(options.lifecycle.signal, abortSignal);
}

function resolveParentToolUseId(options: AgentOptions): string | undefined {
  return options.purpose.kind === "subagent" ? options.purpose.parentToolUseId : undefined;
}

interface RequestAttributionRegistry {
  register(input: Parameters<ProviderRequestAuditWriter["recordRequest"]>[0], handle: ProviderRequestAuditHandle): void;
  resolve(requestId: string): ToolAttributionIdentity | undefined;
  retire(requestId: string): void;
}

function createRequestAttribution(options: RunnableAgentOptions, conversationId: string | undefined, surface: RequestToolSurfaceOwner): RequestAttributionRegistry | undefined {
  const service = options.runtimeSurfaces.gitAiAttribution;
  if (!service || !conversationId) return undefined;
  const requests = new Map<string, ToolAttributionIdentity>();
  return {
    register(input, handle): void {
      if (!surface.current().runtimeConfig.gitAiAttribution) return;
      requests.set(handle.requestId, Object.freeze({ service, model: input.attribution.model, conversationId }));
    },
    resolve: (requestId) => requests.get(requestId),
    retire: (requestId) => { requests.delete(requestId); },
  };
}

function composeAttributionAudit(audit: ProviderRequestAuditWriter, registry: RequestAttributionRegistry | undefined): ProviderRequestAuditWriter {
  if (!registry) return audit;
  return {
    ...audit,
    async recordRequest(input) {
      const handle = await audit.recordRequest(input);
      registry.register(input, handle);
      return handle;
    },
    async recordResponse(handle, input) {
      try { await audit.recordResponse(handle, input); }
      finally { registry.retire(handle.requestId); }
    },
  };
}

/** Assembles the loop of one run: its request inputs (`openRequestInputs`) and the resources of its turns, which
 *  are the usage tracker and settlement, the request audit, and the lifecycle hooks. */
export async function assembleRuntimeForTurn(input: AssembleInput): Promise<AgentLoopOptions> {
  const { options, signal, conversation } = input;
  const parentId = resolveParentToolUseId(options);
  const requestPurpose = requestPurposeOf(options.purpose);
  const { runtimeSurfaces } = options;
  const usage = await prepareRuntimeUsage(options, conversation, parentId);
  const { usageTracker, usageSettlement } = usage;
  const inputs = await (await openRequestInputs(input, { kind: "send", turn: {
    usage,
    auxiliaryRequestAudit: createRuntimeRequestAudit(options, conversation),
  } })).build();
  const { request, moduleRuntimes, checkpoint, scratchDir } = inputs;
  const toolSurface = request.tools;
  const sessionId = conversation.sessionId;
  const conversationAggregateId = conversation.aggregateId;
  const requestAttribution = createRequestAttribution(options, conversationAggregateId, toolSurface);
  const requestAudit = composeAttributionAudit(createRuntimeRequestAudit(options, conversation), requestAttribution);
  const background = runtimeSurfaces.background;
  const runtimeEventParentToolUseId = parentId;
  // A child with its own conversation writes durable facts under that
  // conversation's identity. The parent dispatch id remains render routing.
  const durableToolParentUseId = conversationAggregateId ? undefined : parentId;
  const streamEvents = createRuntimeStreamEvents({
    options,
    contextWindow: () => toolSurface.current().providerRuntime?.plannedAttempt.contextLimit ?? inputs.planned.contextLimit,
    costTracker: usageTracker,
    providerSessionKey: conversation.providerSessionKey,
    sessionId,
    parentToolUseId: runtimeEventParentToolUseId,
    surface: toolSurface,
  });

  const onTurnAssistantMessage = (content: LLMContentBlock[], entryId?: string): void => {
    streamEvents.assistantCommitted();
    emitTurnAssistant(options.onEvent, content, usageTracker, runtimeEventParentToolUseId, entryId);
  };

  const protectedTraversalRoots = [
    accountAuthDir(options.userDataRoot),
  ].map(canonicalPathWithMissingTail);
  const onPersonTurn = inputs.onPersonTurn;
  return {
    ...request,
    // Only the agents of a workflow are staggered: a chat or a
    // subagent never shares its session tier with a sibling, so it never waits.
    ...(options.purpose.kind === "workflow-agent" ? { promptPrefixHold: workflowPromptPrefixHold } : {}),
    afterToolCall: createExecutionNotesHook(),
    instruction: input.instruction,
    ...(runtimeSurfaces.streamingEditValidation ? { streamingEditValidation: executionEnvironmentOf(runtimeSurfaces).streamingEditValidation(runtimeSurfaces.streamingEditValidation) } : {}),
    projectRoot: options.projectRoot,
    stateDir: options.stateDir,
    userDataRoot: options.userDataRoot,
    protectedTraversalRoots,
    handoff: runtimeSurfaces.handoff,
    moduleRuntimes,
    repositoryObservers: () => repositoryObservers(options.moduleSelection(), runtimeSurfaces.moduleServices),
    signal,
    disposalSignal: input.disposalSignal,
    background,
    onEvent: streamEvents.onEvent,
    ...(conversation.requestAccounting ? { hidesContextUsage: true } : {}),
    onSystemMessage: options.onSystemMessage,
    onNotice: options.onNotice,
    onNotification: options.onNotification,
    onUserMessage: (content, origin, identity) => { emitUser(options.onEvent, content, origin, runtimeEventParentToolUseId, identity); },
    onTurnAssistantMessage,
    inputSource: options.lifecycle.kind === "one-shot" ? undefined : options.lifecycle.inputSource,
    completeOnIdle: options.lifecycle.kind === "complete-on-idle" ? { seal: options.lifecycle.seal } : undefined,
    ...(isChatFacing(options) ? { humanFacing: true } : {}),
    lifecycle: {
      onHandoffStarted: options.lifecycle.onHandoffStarted,
      onHandoffReopened: options.lifecycle.onHandoffReopened,
      restoredWait: options.lifecycle.restoredWait,
      continuedWait: options.lifecycle.continuedWait,
      maintenance: options.lifecycle.maintenance,
      onTurnEnded: options.lifecycle.onTurnEnded,
      onToolBatchSettled: options.lifecycle.onToolBatchSettled,
      requestGate: options.lifecycle.requestGate,
      onTurnParked: options.lifecycle.onTurnParked,
      onTurnResumed: options.lifecycle.onTurnResumed,
      onLoginWait: options.lifecycle.onLoginWait,
      onLogicalTurnStarted: (ctx) => {
        if (ctx.origin === "user") onPersonTurn?.();
        options.lifecycle.onLogicalTurnStarted?.(ctx);
      },
    },
    artifactScopeId: conversation.artifactScopeId,
    retrievalSessionId: conversation.retrievalSessionId,
    parentToolUseId: durableToolParentUseId,
    flushCanonicalMessages: conversation.flush,
    waitForEventCapacity: options.waitForEventCapacity,
    ...(conversation.awaitDurableFacts ? { awaitDurableFacts: conversation.awaitDurableFacts } : {}),
    scratchDir,
    checkpoint,
    ...(options.standingBrief ? { standingBrief: options.standingBrief } : {}),
    ...(options.resetContribution ? { resetContribution: options.resetContribution } : {}),
    launcher: runtimeSurfaces.launcher,
    persistentProcesses: runtimeSurfaces.persistentProcesses,
    allowPersistentProcesses: runtimeSurfaces.allowPersistentProcesses,
    maxLLMCalls: options.maxLLMCalls,
    ...(options.turnBudgetOverride ? { turnBudgetOverride: options.turnBudgetOverride } : {}),
    ...(options.modelCalls ? { modelCalls: options.modelCalls } : {}),
    ...(options.requestCaller ? { requestCaller: options.requestCaller } : {}),
    requestAudit,
    ...(usageSettlement ? { usageSettlement } : {}),
    ...(requestPurpose ? { requestPurpose } : {}),
    ...(requestAttribution ? { requestAttribution } : {}),
    sessionEventWriter: options.sessionEventWriter,
    ...(options.capabilityAccess ? { capabilityAccess: options.capabilityAccess } : {}),
    currentTurn: input.currentTurn,
    onConnectionState: options.lifecycle.onConnectionState,
  };
}
