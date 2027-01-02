import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type ModelClient, type ProviderStreamEvent as StreamEvent, type ServingAttempt, type StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ContentBlock, ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import type { StandingBrief } from "../../../../../src/orchestration/session/conversation/tree/brief-entry.js";
import type { ToolPromptFields } from "../../../../helpers/prompt-capabilities.js";
import { fixedRequestToolSurface, RequestToolMap, testBaseTools, testCapabilityModules, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js";
import type { CapabilityCheck } from "../../../../../src/infra/definitions/capability-text.js";
import type { ConversationCheckpoint } from "../../../../../src/orchestration/session/persistence/conversation-checkpoint-facts.js";
import { createAgentLoopCompactionState } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-compaction-state.js";
import { createActiveRequestContext } from "../../../../../src/orchestration/agent-runtime/request/active-request-context.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { createCheckpointTool } from "../../../../../src/orchestration/agent-runtime/tools/sessions/session-checkpoint.js";
import { emptyConversationCheckpoint, type ConversationCheckpointOwner } from "../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js";
import { asModelClient, ownHistoryTarget } from "../_model-client.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { createRequestToolSurface, type RequestToolSurfaceOwner } from "../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import { resolveModelInteractionProfile } from "../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import type { ProviderRequestAuditWriter } from "../../../../../src/orchestration/agent-runtime/llm/provider-request-audit.js";
import { projectFolders } from "../../../../helpers/directories.js";

export function withSessionNotes(existing: ReadonlyMap<string, RuntimeTool> = new Map(), checkpoint: ConversationCheckpointOwner = {
  read: async () => undefined,
  save: async () => emptyConversationCheckpoint(),
  replace: async () => emptyConversationCheckpoint(),
  decide: async () => emptyConversationCheckpoint(),
}) {
  const tools = new RequestToolMap(existing);
  for (const kind of ["read", "save", "replace", "decide"] as const) tools.set(`checkpoint_${kind}`, createCheckpointTool(kind, checkpoint));
  return { tools, checkpoint };
}

/** A checkpoint owner that keeps what the tools save, over an empty checkpoint. */
export function heldCheckpoint(): ConversationCheckpointOwner {
  let stored: ConversationCheckpoint | undefined;
  return {
    read: async () => stored,
    save: async ({ designIntent: _designIntent, ...working }) => {
      stored = { ...stored ?? emptyConversationCheckpoint(), ...working };
      return stored;
    },
    replace: async () => stored ?? emptyConversationCheckpoint(),
    decide: async () => stored ?? emptyConversationCheckpoint(),
  };
}

export function specs(...names: string[]): ToolPromptFields[] {
  const base = testBaseTools();
  return names.map((n) => {
    const tool = base.get(n);
    if (!tool) throw new Error(`Unknown base tool: ${n}`);
    return tool;
  });
}

export function makeFakeLLMClient(
  responses: Array<{ events: StreamEvent[] }>,
): ModelClient {
  let callIndex = 0;

  return asModelClient({ historyTarget: ownHistoryTarget,
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test-model",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    toolPresentation: FUNCTION_TOOL_PRESENTATION,

    async *streamWithTools(_options: StreamOptions): AsyncGenerator<StreamEvent> {
      const response = responses[callIndex++];
      if (!response) throw new Error("No more mock responses");
      for (const event of response.events) {
        yield event;
      }
    },


    priceFor() {
      return { status: "unavailable", reason: "missing-rate-card" };
    },
  } satisfies LLMClient);
}

export function makeCaptureClient(
  responses: Array<{ events: StreamEvent[] }>,
  overrides: { contextLimit?: number; onRequest?: (options: StreamOptions) => void | Promise<void> } = {},
) {
  let callIndex = 0;
  const capturedMessages: ConversationMessage[][] = [];

  const client: LLMClient = { historyTarget: ownHistoryTarget,
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test-model",
    contextLimit: overrides.contextLimit ?? 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    toolPresentation: FUNCTION_TOOL_PRESENTATION,
    async *streamWithTools(options: StreamOptions): AsyncGenerator<StreamEvent> {
      capturedMessages.push([...options.messages]);
      await overrides.onRequest?.(options);
      const response = responses[callIndex++];
      if (!response) throw new Error("No more mock responses");
      for (const event of response.events) yield event;
    },
    priceFor() {
      return { status: "unavailable", reason: "missing-rate-card" };
    },
  };
  return { client: asModelClient(client), capturedMessages };
}

/** Real request-surface planning with two controlled provider generations.
 *  `onRequest` runs as each request streams, with the count of requests so far. */
export async function budgetCaptureSurface(
  tools: () => ReadonlyMap<string, RuntimeTool>,
  responses: readonly (readonly { events: StreamEvent[] }[])[],
  onRequest?: (requestCount: number) => void,
) {
  let generation = 0;
  const requests: Array<{ generation: number; options: StreamOptions }> = [];
  const admissions: Array<{ generation: number; uses: number }> = [];
  const gates: Array<{ generation: number; tool: string }> = [];
  const audits: Parameters<ProviderRequestAuditWriter["recordRequest"]>[0][] = [];
  const clients = responses.map((turns, index) => {
    let call = 0;
    const client = asModelClient({
      accessProvider: index === 0 ? "anthropic_api" : "openai_api",
      modelFamily: index === 0 ? "anthropic" : "openai",
      model: index === 0 ? "claude-opus-3" : "gpt-6-luna",
      contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(options) {
        requests.push({ generation: index, options });
        onRequest?.(requests.length);
        const response = turns[call++];
        if (!response) throw new Error(`No response for generation ${index}`);
        yield* response.events;
      },
    });
    const admit = client.admitRequest.bind(client);
    client.admitRequest = async (...args) => {
      const record = { generation: index, uses: 0 };
      admissions.push(record);
      const request = await admit(...args);
      return {
        ...request,
        run: (input) => {
          record.uses++;
          return request.run(input);
        },
      };
    };
    return client;
  });
  const owner = await createRequestToolSurface(() => {
    const selected = tools();
    return {
      eligibleTools: selected, tools: selected, omitted: [], usable: new Set(selected.keys()), unavailable: new Set(), turnedOff: [],
      registrationIds: new Map([...selected.keys()].map((name) => [name, name])),
      registrationIdentities: new Map([...selected.keys()].map((name) => [name, name])),
      kernel: testKernelToolDeps(),
    };
  }, () => {
    const captured = generation;
    return {
      ...testCapabilityModules(),
      gates: [{ seam: "toolExecution", id: "budget-test", gate: ({ call }) => {
        gates.push({ generation: captured, tool: call.name });
        return { kind: "allow" };
      } }],
    };
  }, testRuntimeConfigCapture, async () => {
    const client = clients[generation]!;
    const admittedRequest = await client.admitRequest();
    return {
      mainRoute: { client, providerOptions: { openai: { text_verbosity: generation === 0 ? "low" : "high" } } },
      plannedAttempt: await admittedRequest.plannedAttempt(),
      admittedRequest,
      interactionProfile: resolveModelInteractionProfile(client.model, client.modelFamily),
    };
  });
  const surface: RequestToolSurfaceOwner = {
    resolve: async () => {
      const captured = await owner.resolve();
      return { ...captured, executionAdmission: () => ({ ok: true }) };
    },
    planSavedWork: owner.planSavedWork,
    current: owner.current,
  };
  const requestAudit: ProviderRequestAuditWriter = {
    recordRequest: async (input) => {
      audits.push(input);
      return { requestId: `budget-${audits.length}`, turn: input.turn };
    },
    recordResponse() {}, recordStreamStarted() {}, recordStreamEvent() {}, recordStreamCompleted() {},
  };
  return {
    client: clients[0]!, surface, requests, admissions, gates, audits, requestAudit,
    advance: () => { generation++; },
  };
}

/** Polls `condition` for up to 2 s and fails with `message` when it never holds. */
export async function waitUntil(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(2);
  if (!condition()) throw new Error(message);
}

/** Rethrows an error that a loop under test reported, with its cause. */
export function throwLoopError(error: Error | undefined): void {
  if (error !== undefined) throw new Error(error.message, { cause: error });
}

/** The text that opens the fresh context of a reset, as the loop's compaction state records it: the reset after a save
 *  round that `saved` states, with `checkpoint` and `brief` stored and `capabilities` as the check of the request that
 *  opens the fresh context. */
export async function resetOpening(input: Parameters<typeof resetOpeningContent>[0]): Promise<string> {
  const content = await resetOpeningContent(input);
  if (typeof content !== "string") throw new TypeError("expected one text opening");
  return content;
}

/** The content of the opening of `resetOpening`, whose `brief` can carry images. */
export async function resetOpeningContent(input: {
  readonly checkpoint: ConversationCheckpoint | undefined;
  readonly brief: string | StandingBrief | undefined;
  readonly saved: boolean;
  readonly recallAvailable: boolean;
  readonly capabilities: CapabilityCheck;
}): Promise<string | ContentBlock[]> {
  const attempt: ServingAttempt = {
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", toolPresentation: FUNCTION_TOOL_PRESENTATION,
    contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  };
  const owner = await fixedRequestToolSurface(new Map());
  await owner.resolve();
  const surface: RequestToolSurfaceOwner = { resolve: owner.resolve, planSavedWork: owner.planSavedWork, current: () => ({ ...owner.current(), capabilities: input.capabilities }) };
  const unused = (): never => { throw new Error("a reset opening needs no request"); };
  const messages: ConversationMessage[] = [];
  const checkpoint: ConversationCheckpointOwner = { read: async () => input.checkpoint, save: unused, replace: unused, decide: unused };
  const state = createAgentLoopCompactionState({
    options: {
      client: makeFakeLLMClient([]), tools: surface, systemPrompt: stableSystemPrompt("test"), instruction: null,
      executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "reset-opening", promptCacheKey: "reset-opening", artifactScopeId: "reset-opening", retrievalSessionId: "reset-opening",
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
      standingBrief: async () => typeof input.brief === "string" ? { text: input.brief, images: [] } : input.brief, checkpoint,
    },
    messages: () => messages, surface,
    requestContext: createActiveRequestContext({ messages: () => messages, attempt: () => attempt, onEvent: () => {} }),
    initialInteractionProfile: resolveModelInteractionProfile(attempt.model, attempt.modelFamily),
    prepareCurrentPrompt: unused, selectAttempt: unused, attempt: () => attempt, turnContext: () => undefined,
    admitSurface: unused, withinTurnBudget: () => true, carryTurnEnd: () => false, setMessages: unused,
    onEvent: () => {}, pushUser: unused, pushMessage: unused, checkpoint, recallAvailable: () => input.recallAvailable,
  });
  const [opening] = (await state.prepareCompactedHistory({ saved: input.saved })).additions;
  if (opening?.kind !== "user") throw new Error("expected one user opening");
  return opening.content;
}
