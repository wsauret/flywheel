import { describe, expect, it } from "bun:test"
import { noAccountRequests } from "../../../../helpers/account-requests.js";
import { testProviderSessionLifetime } from "../../../../helpers/provider-authority.js";
import type { ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { assembleRuntimeForTurn } from "../../../../../src/orchestration/agent-runtime/runner/runtime-assembly.js"
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import { resolveRuntimeConversation } from "../../../../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import type { AgentOptions, RunnableAgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { AgentOptionsOverride } from "../_runner-options.js"
import type { ProviderRequestAuditFact } from "../../../../../src/orchestration/session/runtime-facts/provider-request-audit-facts.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { asModelClient } from "../_model-client.js"
import { testCapabilityModules, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js"
import { deriveChildRuntimeSurfaces } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-registry.js"
import { recordingAttribution } from "../../../../helpers/git-ai-attribution.js"

/** A client that answers its first `toolTurns` requests with a tool call, so one
 *  run sends `toolTurns + 1` requests through the same audit writer. */
function modelClient(toolTurns = 0) {
  let requests = 0
  return asModelClient({
    accessProvider: "anthropic_api" as const,
    modelFamily: "anthropic" as const,
    model: "test",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
    async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
      const request = requests++
      if (request < toolTurns) {
        yield { kind: "tool_use", toolCall: { id: `tc_${request}`, name: "read", input: { path: "/nonexistent-audit-probe" } } }
        yield { kind: "done", stopReason: "tool_use" }
        return
      }
      yield { kind: "done", stopReason: "end_turn" }
    },
  })
}

async function assembledRuntime(extraOptions: AgentOptionsOverride, facts: ProviderRequestAuditFact[], client = modelClient(), captureRuntimeConfig = testRuntimeConfigCapture) {
  const options: RunnableAgentOptions = {
    model: "test",
    ...testDirectories(process.cwd()),
    purpose: { kind: "interactive-chat" },
    agentsMd: "",
    onEvent: () => {},
    moduleSelection: testCapabilityModules,
    awaitModelAccessSettled: async () => {}, captureRuntimeConfig,
    conversation: { kind: "stateless" },
    lifecycle: { kind: "one-shot" },
    auditObserver: (fact: ProviderRequestAuditFact) => { facts.push(fact) },
    ...extraOptions,
    runtimeSurfaces: { accountRequests: noAccountRequests, ...extraOptions.runtimeSurfaces },
  }
  const signal = new AbortController().signal
  return assembleRuntimeForTurn({
    providerSessionLifetime: testProviderSessionLifetime(),
    options,
    definitions: repoDefinitions(),
    conversation: resolveRuntimeConversation(options.conversation, {
      providerSessionKey: "agent-runner-id",
      artifactScopeId: "agent-artifacts",
      retrievalSessionId: "agent-retrieval",
    }),
    signal,
    disposalSignal: signal,
    instruction: null,
    currentTurn: undefined,
    personas: new Map(),
    captureModelRuntime: async () => ({ generation: {}, createLLMClient: async () => client }),
    createRunner: () => { throw new Error("unused in this test") },
  })
}

describe("runtime request audit conversation identity", () => {
  it("records the tree and leaf for each request", async () => {
    const facts: ProviderRequestAuditFact[] = []
    const conversation: AgentOptions["conversation"] = {
      kind: "durable-tree",
      reserveMessageId: async () => crypto.randomUUID(),
      sessionId: "session-1",
      conversationId: "tree-1",
      priorMessages: [{ kind: "user", content: "hello" }],
      append: () => {},
      captureCommittedForkMessages: async () => [],
      resolveLeafId: async () => "leaf-1", committedTree: async () => ({ leafId: null, entriesById: {} }),
    }
    await runAgentLoop(await assembledRuntime({ conversation }, facts, modelClient(1)))

    const prompts = facts.filter((fact) => fact.type === "prompt.assembled")
    expect(prompts).toHaveLength(2)
    for (const prompt of prompts) {
      expect(prompt.payload).toMatchObject({
        identity: { providerSessionKey: "agent-runner-id", conversationId: "tree-1" },
        treeLeafEntryId: "leaf-1",
      })
    }
    expect(facts.filter((fact) => fact.type === "model.requested")).toHaveLength(2)
  })

  it("records the speed that a request asked for and the speed that the provider served", async () => {
    const serve = async (speed: "fast" | undefined, servedTier: "fast" | undefined) => {
      const facts: ProviderRequestAuditFact[] = []
      const client = asModelClient({
        accessProvider: "anthropic_api" as const, modelFamily: "anthropic" as const, model: "test",
        contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
        async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
          yield { kind: "usage", final: true, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0, ...(servedTier === undefined ? {} : { servedTier }) }
          yield { kind: "done", stopReason: "end_turn" }
        },
      })
      await runAgentLoop({ ...await assembledRuntime(speed === undefined ? {} : { speed }, facts, client), instruction: "hello" })
      const requested = facts.find((fact) => fact.type === "model.requested")
      const received = facts.find((fact) => fact.type === "model.response_received")
      return [requested?.payload.speed, received?.payload.servedSpeed]
    }
    expect(await serve("fast", "fast")).toEqual(["fast", "fast"])
    expect(await serve("fast", undefined)).toEqual(["fast", "standard"])
    expect(await serve(undefined, undefined)).toEqual([undefined, undefined])
  })

  it("uses the durable session as artifact and retrieval scope independently of the provider key", () => {
    const conversation = resolveRuntimeConversation({
      kind: "durable-tree",
      reserveMessageId: async () => crypto.randomUUID(),
      sessionId: "session-1",
      conversationId: "tree-1",
      providerSessionKey: "provider-key-1",
      priorMessages: [],
      append: () => {},
      captureCommittedForkMessages: async () => [],
      resolveLeafId: async () => "leaf-1", committedTree: async () => ({ leafId: null, entriesById: {} }),
    }, {
      providerSessionKey: "provider-fallback",
      artifactScopeId: "artifact-fallback",
      retrievalSessionId: "retrieval-fallback",
    })

    expect(conversation.artifactScopeId).toBe("session-1")
    expect(conversation.retrievalSessionId).toBe("session-1")
    expect(conversation.providerSessionKey).toBe("provider-key-1")
  })

  it("records only the provider key and omits the tree pointer when no durable tree exists", async () => {
    const facts: ProviderRequestAuditFact[] = []
    const assembled = await assembledRuntime({}, facts)
    await runAgentLoop({ ...assembled, instruction: "hello" })
    const fact = facts.find((candidate) => candidate.type === "prompt.assembled")
    if (!fact) throw new Error("expected a prompt.assembled fact")
    expect("identity" in fact.payload ? fact.payload.identity : undefined).toEqual({ providerSessionKey: "agent-runner-id" })
    expect("conversationId" in fact.payload).toBe(false)
    expect("treeLeafEntryId" in fact.payload ? fact.payload.treeLeafEntryId : undefined).toBeUndefined()
  })

  it("gives an enabled request the identity of its serving model and its conversation until its response", async () => {
    const initialConfig = { ...testRuntimeConfigCapture(), gitAiAttribution: true };
    let observedConfig: typeof initialConfig | undefined;
    const observerEntered = Promise.withResolvers<void>();
    const observerReleased = Promise.withResolvers<void>();
    let providerPrepared = false;
    const { service } = recordingAttribution()
    const facts: ProviderRequestAuditFact[] = []
    const options = {
      model: "planned-model",
      ...testDirectories(process.cwd()),
      purpose: { kind: "interactive-chat" as const },
      agentsMd: "",
      onEvent: () => {},
      moduleSelection: testCapabilityModules,
      awaitModelAccessSettled: async () => {}, captureRuntimeConfig: () => initialConfig,
      onRuntimeConfigCapture: async (config: typeof initialConfig) => {
        observerEntered.resolve();
        await observerReleased.promise;
        observedConfig = config;
      },
      runtimeSurfaces: { accountRequests: noAccountRequests, gitAiAttribution: service },
      conversation: { kind: "stateless" as const },
      lifecycle: { kind: "one-shot" as const },
      auditObserver: (fact: ProviderRequestAuditFact) => { facts.push(fact) },
    }
    const signal = new AbortController().signal
    const assembly = assembleRuntimeForTurn({
      providerSessionLifetime: testProviderSessionLifetime(),
      options,
      definitions: repoDefinitions(),
      conversation: resolveRuntimeConversation({ kind: "durable-tree", reserveMessageId: async () => crypto.randomUUID(), sessionId: "session-1", conversationId: "conversation-1", priorMessages: [], append: () => {}, captureCommittedForkMessages: async () => [], resolveLeafId: async () => null, committedTree: async () => ({ leafId: null, entriesById: {} }) }, { providerSessionKey: "provider-key", artifactScopeId: "artifact", retrievalSessionId: "retrieval" }),
      signal,
      disposalSignal: signal,
      instruction: null,
      currentTurn: undefined,
      personas: new Map(),
      captureModelRuntime: async () => ({ generation: {}, createLLMClient: async (_model, _modules, config) => {
        providerPrepared = true;
        expect(observedConfig).toBe(config);
        expect(config).toBe(initialConfig);
        return modelClient();
      } }),
      createRunner: () => { throw new Error("unused") },
    })
    await observerEntered.promise;
    expect(providerPrepared).toBe(false);
    expect(observedConfig).toBeUndefined();
    observerReleased.resolve();
    const assembled = await assembly;
    await assembled.tools.resolve()
    const handle = await assembled.requestAudit?.recordRequest({
      requestId: "00000000-0000-4000-8000-000000000002",
      turn: 1,
      attribution: { accessProvider: "anthropic_api", modelFamily: "anthropic", model: "served-model", contextLimit: 100_000 },
      systemPrompt: "system",
      messages: [{ kind: "user", content: "hello" }],
      tools: [], omittedTools: [], messageCount: 1, estimatedContextTokens: 1, attemptStaticTokens: 1,
      interactionProfileId: "default", reasoningEffort: undefined, cacheRetention: undefined, cacheKey: undefined,
      providerOptions: undefined,
    })
    expect(handle).toBeDefined()
    expect(assembled.requestAttribution?.resolve(handle!.requestId)).toEqual({ service, model: "served-model", conversationId: "conversation-1" })
    await assembled.requestAudit?.recordResponse(handle!, { outcome: "ok" })
    expect(assembled.requestAttribution?.resolve(handle!.requestId)).toBeUndefined()
    expect(facts.some((fact) => fact.type === "model.requested")).toBe(true)
  })

  it.each([[true, "child-conversation"], [false, undefined]] as const)("with Git AI attribution %p, a nested subagent's request carries the conversation %p", async (gitAiAttribution, conversationId) => {
    const { service } = recordingAttribution()
    const inherited = deriveChildRuntimeSurfaces(deriveChildRuntimeSurfaces({ accountRequests: noAccountRequests, gitAiAttribution: service }))
    const assembled = await assembledRuntime({
      purpose: { kind: "subagent", renderAs: "chat", parentToolUseId: "dispatch-1" },
      runtimeSurfaces: inherited,
      conversation: {
        kind: "durable-tree", sessionId: "child-session", conversationId: "child-conversation", priorMessages: [], append: () => {},
        reserveMessageId: async () => crypto.randomUUID(), captureCommittedForkMessages: async () => [],
        resolveLeafId: async () => null, committedTree: async () => ({ leafId: null, entriesById: {} }),
      },
    }, [], modelClient(1), () => ({ ...testRuntimeConfigCapture(), gitAiAttribution }))
    const resolved: Array<string | undefined> = []
    const { requestAttribution } = assembled
    await runAgentLoop({
      ...assembled, instruction: "work",
      requestAttribution: { resolve: (requestId) => { const identity = requestAttribution?.resolve(requestId); resolved.push(identity?.conversationId); return identity }, retire: () => {} },
    })
    expect(resolved).toStrictEqual([conversationId])
  })
})

