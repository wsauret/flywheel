import { createContextTokenAnchor, type OutgoingContextSnapshot } from "./context-token-anchor.js";
import type { ProviderRequestOptions } from "../../../infra/providers/llm/access/provider-options.js";
import { prepareLocalTokenizer } from "../../../infra/providers/local-tokenizer.js";
import {
  createTokenEstimationCache,
  estimateConversationTokens,
  tokenCountingPolicy,
  type TokenCountingPolicy,
} from "../compaction/token-counter.js";
import type { AdmittedModelRequest, ModelClient, ModelRequestRoute, ServingAttempt, StreamEvent, ToolPresentation } from "../llm/types.js";
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { presentToolHistory } from "../llm/types.js";
import type { PreparedRequestAttempt, RequestToolSurfaceOwner } from "./request-tool-surface.js";
import type { ModelInteractionProfile } from "./prompt/model-interaction-profile.js";
import type { FirstPartyModuleComposition } from "../../module-contract/module-catalog.js";
import type { ToolExecutionGate } from "../tools/dispatch/tool-dispatch.js";
import { projectToolHistory, type ToolHistoryProjection } from "../llm/history/tool-history-projection.js";
import type { ModelSpeed } from "../../../infra/providers/llm/models/model-speed.js";
import { applyContentSubstitutions } from "../../../infra/providers/llm/content-substitution.js";
import { createPersonMessageLabeler, type PersonMessageLabeler } from "../../session/history/person-words.js";

type Surface = ReturnType<RequestToolSurfaceOwner["current"]>;

export async function prepareActiveRequestVariant(input: {
  readonly surface: Surface;
  readonly client: ModelClient;
  readonly providerOptions: ProviderRequestOptions | undefined;
  readonly speed: ModelSpeed | undefined;
  readonly signal: AbortSignal | undefined;
  readonly initialInteractionProfile: ModelInteractionProfile;
  prepareCurrentPrompt(profile: ModelInteractionProfile, attempt: ServingAttempt): Promise<void>;
}): Promise<{
  readonly providerRuntime: Surface["providerRuntime"];
  readonly requestRoute: ModelRequestRoute;
  readonly requestClient: ModelClient;
  readonly interactionProfile: ModelInteractionProfile;
  readonly providerRequest: AdmittedModelRequest;
  readonly plannedAttempt: ServingAttempt;
  readonly toolExecutionGate: ToolExecutionGate | undefined;
}> {
  const providerRuntime = input.surface.providerRuntime;
  const requestRoute = providerRuntime?.mainRoute ?? modelRequestRoute(input.client, input.providerOptions, input.speed);
  const requestClient = requestRoute.client;
  const interactionProfile = providerRuntime?.interactionProfile ?? input.initialInteractionProfile;
  const providerRequest = providerRuntime?.admittedRequest ?? await input.surface.admitProviderRequest(requestClient, input.signal, requestRoute);
  const plannedAttempt = providerRuntime?.plannedAttempt ?? await providerRequest.plannedAttempt(requestRoute.providerOptions);
  await prepareLocalTokenizer();
  await input.prepareCurrentPrompt(interactionProfile, plannedAttempt);
  const toolExecutionGate = toolExecutionGateOf(input.surface.moduleSnapshot);
  return {
    providerRuntime, requestRoute, requestClient, interactionProfile, providerRequest,
    plannedAttempt, toolExecutionGate,
  };
}

export function modelRequestRoute(
  client: ModelClient,
  providerOptions: ProviderRequestOptions | undefined,
  speed: ModelSpeed | undefined,
): ModelRequestRoute {
  return { client, ...(providerOptions ? { providerOptions } : {}), ...(speed === undefined ? {} : { speed }) };
}

/** Owns the prepared request view. Appends refresh the view without changing the snapshot charged by the provider. */
export function createActiveRequestContext(input: {
  messages(): ConversationMessage[];
  standingPersonWords?: string | undefined;
  attempt(): ServingAttempt;
  onEvent(event: StreamEvent): void;
}) {
  let selected: { surface: Surface; attempt: ServingAttempt; prepared: PreparedRequestAttempt } | undefined;
  let cached: { history: ConversationMessage[]; labelPersonMessage: PersonMessageLabeler; length: number; toolHistoryProjection: ToolHistoryProjection | undefined; snapshot: OutgoingContextSnapshot; messages: ConversationMessage[] } | undefined;
  const estimationCache = createTokenEstimationCache();
  const loweredMessages = new WeakMap<ConversationMessage, ConversationMessage>();
  // Canonical appends clone content; content substitutions and contract changes replace entries.
  // Only this history owner can safely retain provider views by source identity.
  const presentedMessages = new WeakMap<ConversationMessage, WeakMap<ToolPresentation, ConversationMessage>>();
  // An adapter stamps its turns with the model's wire id, which the candidate's attribution names.
  const attemptPolicy = (attempt: ServingAttempt) => tokenCountingPolicy(attempt.model, attempt.modelFamily, attempt.tokenizerIdentity, {
    accessProvider: attempt.accessProvider, model: attempt.candidateAttribution?.wireModelId ?? attempt.model,
  });
  let policy = attemptPolicy(input.attempt());

  const requestKey = (attempt: ServingAttempt, prepared: PreparedRequestAttempt): string =>
    JSON.stringify([attempt.accessProvider, attempt.model, prepared.systemPrompt, prepared.tools]);
  const activeRegistrationIds = (prepared: PreparedRequestAttempt): ReadonlyMap<string, string> =>
    new Map(prepared.auditTools.map(({ executableId, registrationId }) => [executableId, registrationId]));

  const rebuild = (history: ConversationMessage[], preparedOverride?: PreparedRequestAttempt): NonNullable<typeof cached> => {
    if (!selected) throw new Error("Select a request surface before building its history");
    const prepared = preparedOverride ?? selected.prepared;
    // Apply refusals before projection so lowering never sees a removed call.
    const canonical = applyContentSubstitutions(history);
    const projected = projectToolHistory({
      messages: canonical,
      loweredMessages,
      activeRegistrationIds: activeRegistrationIds(prepared),
      historicalRegistrationId: (message, block) => selected?.surface.historicalRegistrationId(block.name, message.model, message.provider),
    });
    const messages = projected.messages;
    const presentation = selected.attempt.toolPresentation;
    const messageTokens = estimateConversationTokens(messages.map((message) => {
      let variants = presentedMessages.get(message);
      const prior = variants?.get(presentation);
      if (prior) return prior;
      // SAFETY: presentToolHistory maps one output per input, so this singleton has exactly one result.
      const presented = presentToolHistory([message], presentation)[0]!;
      variants ??= new WeakMap();
      variants.set(presentation, presented);
      presentedMessages.set(message, variants);
      return presented;
    }), policy, estimationCache);
    return {
      history, length: history.length, toolHistoryProjection: projected.projection, messages,
      labelPersonMessage: createPersonMessageLabeler(canonical, input.standingPersonWords, projected.projection?.loweredToolUseIds),
      snapshot: {
        messageTokens,
        staticTokens: prepared.attemptStaticTokens,
        anchorKey: requestKey(selected.attempt, prepared),
      },
    };
  };
  const active = (): NonNullable<typeof cached> => {
    const history = input.messages();
    if (cached?.history === history && cached.length === history.length) return cached;
    cached = rebuild(history);
    return cached;
  };
  const anchor = createContextTokenAnchor({ attempt: input.attempt, current: () => active().snapshot, onEvent: input.onEvent });

  function materialize(surface: Surface, attempt: ServingAttempt): void {
    const prepared = surface.prepareAttempt(attempt);
    policy = attemptPolicy(attempt);
    selected = {
      surface,
      attempt,
      prepared,
    };
    cached = undefined;
  }

  function prepare(attempt: ServingAttempt): PreparedRequestAttempt {
    if (!selected) throw new Error("Select a request surface before preparing its candidate");
    const prior = selected.attempt;
    if (prior.accessProvider !== attempt.accessProvider || prior.model !== attempt.model
      || prior.modelFamily !== attempt.modelFamily || prior.toolPresentation !== attempt.toolPresentation
      || prior.tokenizerIdentity !== attempt.tokenizerIdentity) {
      materialize(selected.surface, attempt);
    }
    return selected.prepared;
  }

  function select(surface: Surface, attempt: ServingAttempt): void {
    if (selected?.surface !== surface) {
      materialize(surface, attempt);
    } else prepare(attempt);
  }

  return {
    anchor,
    prepare,
    select,
    active,
    variant(prepared: PreparedRequestAttempt) {
      return rebuild(input.messages(), prepared);
    },
    prefixTokens: () => selected?.prepared.attemptStaticTokens ?? 0,
    tokenPolicy: (): TokenCountingPolicy => policy,
  };
}

/** The gate that every tool call of a request under `snapshot` passes, when a module contributes one. */
export function toolExecutionGateOf({ gates }: FirstPartyModuleComposition): ToolExecutionGate | undefined {
  return gates.find((gate): gate is Extract<FirstPartyModuleComposition["gates"][number], { readonly seam: "toolExecution" }> => gate.seam === "toolExecution")?.gate;
}
