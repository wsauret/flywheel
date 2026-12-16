import { describe, expect, test } from "bun:test"

import { streamAssistantTurn } from "../../../../../../src/orchestration/agent-runtime/loop/turn/assistant-turn-stream"
import type { PreparedRequestAttempt } from "../../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js"
import type { ProviderRequestAuditWriter } from "../../../../../../src/orchestration/agent-runtime/llm/provider-request-audit"
import { asModelClient, fakeAttempt } from "../../_model-client"
import { DEFAULT_MODEL_INTERACTION_PROFILE, resolveModelInteractionProfile } from "../../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js"
import { chain, fakeAvailability, subscriptionCandidate } from "../../llm/_provider-chain-harness.js"
import { normalizeProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { AllCandidatesExhaustedError, QuotaExhaustedError, StreamIdleTimeoutError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"

describe("streamAssistantTurn durable request evidence", () => {
  test("does not dispatch to the provider when request evidence fails", async () => {
    let providerDispatched = false
    const client = asModelClient({
      ...fakeAttempt("anthropic_api", "test-model"),
      async *streamWithTools() {
        providerDispatched = true
        yield { kind: "done", stopReason: "end_turn" }
      },
    })
    const requestAudit: ProviderRequestAuditWriter = {
      recordRequest: async () => { throw new Error("request evidence commit failed") },
      recordResponse() {},
      recordUsage() {},
      recordStreamStarted() {},
      recordStreamEvent() {},
      recordStreamCompleted() {},
    }

    await expect(streamAssistantTurn({
      client,
      executionCwd: "/scratch",
      interactionProfile: DEFAULT_MODEL_INTERACTION_PROFILE,
      messages: [{ kind: "user", content: "hello" }],
      tools: [],
      systemPrompt: stableSystemPrompt("system"),
      reasoningEffort: undefined,
      signal: undefined,
      cacheRetention: undefined,
      providerSessionKey: undefined, promptCacheKey: undefined,
      providerOptions: undefined,
      requestAudit,
      staleMasking: undefined,
      turn: 1,
      messageCount: 1,
      estimatedContextTokens: 1,
      onEvent: () => {},
    })).rejects.toThrow("request evidence commit failed")
    expect(providerDispatched).toBe(false)
  })

  test("keeps prepared evidence and attributes usage to each request across provider failover", async () => {
    const calls: Array<{ attribution: string; interactionProfileId: string; omittedTools: ReadonlyArray<{ name: string; reason: string }> }> = []
    const auditIds: string[] = []
    const begun: string[] = []
    const closed: string[] = []
    const measured: Array<{ attemptId: string; output: number }> = []
    const interactionProfile = resolveModelInteractionProfile("gpt-6-luna", "openai")
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), subscriptionCandidate("github_copilot")],
      availability: fakeAvailability({}).availability,
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
      credentialLineage: () => "test-generation",
      build: async (provider) => ({
        ...fakeAttempt(provider, "test-model"),
        async *streamWithTools() {
          yield { kind: "usage", final: true, inputTokens: 10, outputTokens: provider === "chatgpt" ? 3 : 7, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 }
          if (provider === "chatgpt") throw normalizeProviderAttemptFailure(new QuotaExhaustedError("cap"))
          yield { kind: "done", stopReason: "end_turn" }
        },
      }),
    })
    const requestAudit: ProviderRequestAuditWriter = {
      async recordRequest(input) {
        auditIds.push(input.requestId)
        calls.push({ attribution: input.attribution.accessProvider, interactionProfileId: input.interactionProfileId, omittedTools: input.omittedTools })
        return { requestId: input.requestId, turn: input.turn }
      },
      recordResponse() {}, recordUsage() {}, recordStreamStarted() {}, recordStreamEvent() {}, recordStreamCompleted() {},
    }

    await streamAssistantTurn({
      client, executionCwd: "/scratch", messages: [{ kind: "user", content: "hello" }], tools: [], systemPrompt: stableSystemPrompt("system"),
      interactionProfile,
      prepareAttempt: (): PreparedRequestAttempt => ({
        systemPrompt: stableSystemPrompt("system"), tools: [], attemptStaticTokens: 1,
        auditTools: [],
        interactionProfileId: "default",
        omittedTools: [{ name: "hidden", reason: "not admitted" }],
      }),
      reasoningEffort: undefined, signal: undefined, cacheRetention: undefined, providerSessionKey: undefined, promptCacheKey: undefined,
      providerOptions: undefined, requestAudit, staleMasking: undefined,
      turn: 1, messageCount: 1, estimatedContextTokens: 1, onEvent: () => {},
      usageSettlement: {
        profileId: "test-profile", budgetStreamId: "test-budget", identity: { providerSessionKey: "stable" },
        settlement: {
          begin: async ({ entry }) => { begun.push(entry.attemptId) },
          checkpoint: async ({ entry }) => { if (entry.coverage !== "unmeasured") measured.push({ attemptId: entry.attemptId, output: entry.tokens.output }) },
          settle: async (attemptId) => { closed.push(attemptId) },
          recover: async () => {},
        },
      },
    })

    expect(calls).toEqual([
      { attribution: "chatgpt", interactionProfileId: "default", omittedTools: [{ name: "hidden", reason: "not admitted" }] },
      { attribution: "github_copilot", interactionProfileId: "default", omittedTools: [{ name: "hidden", reason: "not admitted" }] },
    ])
    expect(new Set(auditIds).size).toBe(2)
    expect(begun).toEqual(auditIds)
    expect(closed).toEqual(auditIds)
    expect(measured.map(({ attemptId }) => attemptId)).toEqual(auditIds)
    expect(measured.map(({ output }) => output)).toEqual([3, 7])
  })

  test.each([
    ["a response that ended without a usage report", true],
    ["a refusal before any dispatch", false],
    ["a pre-stream watchdog timeout after dispatch", true],
  ] as const)("settles %s as served=%p", async (scenario, served) => {
    const begun: string[] = []
    const dispatches: string[] = []
    const settled: Array<{ attemptId: string; served: boolean }> = []
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt")],
      availability: fakeAvailability({}).availability,
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
      credentialLineage: () => "test-generation",
      build: async (provider) => ({
        ...fakeAttempt(provider, "test-model"),
        async *streamWithTools(options) {
          if (scenario === "a refusal before any dispatch") throw normalizeProviderAttemptFailure(new QuotaExhaustedError("cap"))
          expect(dispatches).toHaveLength(begun.length - 1)
          await options.onDispatch?.()
          if (scenario === "a pre-stream watchdog timeout after dispatch") throw normalizeProviderAttemptFailure(new StreamIdleTimeoutError("pre-stream timeout", "pre-stream"))
          yield { kind: "provider_response_started" }
          yield { kind: "done", stopReason: "end_turn" }
        },
      }),
    })
    const requestAudit: ProviderRequestAuditWriter = {
      recordRequest(input) { return { requestId: input.requestId, turn: input.turn } },
      recordDispatch(handle) { dispatches.push(handle.requestId) },
      recordResponse() {}, recordUsage() {}, recordStreamStarted() {}, recordStreamEvent() {}, recordStreamCompleted() {},
    }
    const turn = streamAssistantTurn({
      client, executionCwd: "/scratch", messages: [{ kind: "user", content: "hello" }], tools: [], systemPrompt: stableSystemPrompt("system"),
      interactionProfile: resolveModelInteractionProfile("gpt-6-luna", "openai"),
      reasoningEffort: undefined, signal: undefined, cacheRetention: undefined, providerSessionKey: undefined, promptCacheKey: undefined,
      providerOptions: undefined, requestAudit, staleMasking: undefined,
      turn: 1, messageCount: 1, estimatedContextTokens: 1, onEvent: () => {},
      usageSettlement: {
        profileId: "test-profile", budgetStreamId: "test-budget", identity: { providerSessionKey: "stable" },
        settlement: {
          begin: async ({ entry }) => { begun.push(entry.attemptId) },
          checkpoint: async () => {}, recover: async () => {},
          settle: async (attemptId, outcome) => { settled.push({ attemptId, served: outcome.served }) },
        },
      },
    })
    if (scenario === "a response that ended without a usage report") {
      expect((await turn).outcome.kind).toBe("ok")
    } else {
      await expect(turn).rejects.toBeInstanceOf(AllCandidatesExhaustedError)
    }
    expect(settled.length).toBeGreaterThan(0)
    expect(settled).toEqual(begun.map((attemptId) => ({ attemptId, served })))
    expect(dispatches).toEqual(served ? begun : [])
  })
})
