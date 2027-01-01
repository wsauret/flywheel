import { tmpdir } from "node:os"
import { describe, expect, it } from "bun:test"
import type { RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { LLMClient, ProviderStreamEvent, StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { messageInput } from "../../../../../../src/infra/substrate/events/agent-loop-events.js"
import { runAgentLoop } from "../../../../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import { createRequestToolSurface } from "../../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js"
import { asModelClient, fakeAttempt } from "../../_model-client.js"
import { RequestToolMap, testCapabilityModules, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../../helpers/request-tool-surface.js"
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { budgetCaptureSurface } from "../../context/_loop-fixtures.js"
import { estimateConversationTokens, tokenCountingPolicy } from "../../../../../../src/orchestration/agent-runtime/compaction/token-counter.js"
import { projectFolders } from "../../../../../helpers/directories.js"

describe("per-request tool surface", () => {
  /** Records the tool schemas of every provider request the loop makes. */
  function capturingClient(responses: Array<{ events: ProviderStreamEvent[] }>, model = "test-model") {
    const requests: StreamOptions["tools"][] = []
    let callIndex = 0
    const client: LLMClient = {
      ...fakeAttempt("anthropic_api", model),
      async *streamWithTools(options: StreamOptions): AsyncGenerator<ProviderStreamEvent> {
        requests.push(options.tools)
        const response = responses[callIndex++]
        if (!response) throw new Error("No more mock responses")
        for (const event of response.events) yield event
      },
    }
    return { client: asModelClient(client), requests }
  }

  function probeTool(name: string, schema: { [key: string]: unknown }): RuntimeTool {
    return {
      name,
      action: "ui_meta",
      description: `${name} tool`,
      inputSchema: { type: "object", properties: schema },
      isConcurrencySafe: true,
      execute: async () => ({ content: "ran", outcome: "ok" }),
    }
  }

  function requestPlan(tools: RequestToolMap, omitted: ReadonlyArray<{ name: string; reason: string }> = []) {
    return { eligibleTools: tools, tools, omitted, usable: new Set(tools.keys()), unavailable: new Set<string>(), turnedOff: [], registrationIds: new Map([...tools.keys()].map((name) => [name, name])), registrationIdentities: new Map([...tools.keys()].map((name) => [name, name])), kernel: testKernelToolDeps() }
  }
  async function dynamicRequestSurface(plan: Parameters<typeof createRequestToolSurface>[0]) {
    const surface = await createRequestToolSurface(plan, testCapabilityModules, testRuntimeConfigCapture)
    return {
      planSavedWork: surface.planSavedWork,
      async resolve() {
        const resolved = await surface.resolve()
        return { ...resolved, executionAdmission: (toolName: string) => resolved.tools.has(toolName) ? { ok: true as const } : resolved.executionAdmission(toolName) }
      },
      current() {
        const current = surface.current()
        return { ...current, executionAdmission: (toolName: string) => current.tools.has(toolName) ? { ok: true as const } : current.executionAdmission(toolName) }
      },
    }
  }

  const answer = (text: string) => ({
    events: [{ kind: "text_delta", text, blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] satisfies ProviderStreamEvent[],
  })

  it("advertises the surface planned for each request, so a parked runner changes schema", async () => {
    let confirmationRequired = false
    const surface = await dynamicRequestSurface(() => requestPlan(
      new RequestToolMap([["workflow", probeTool("workflow", confirmationRequired ? { confirmation_id: { type: "string" } } : {})]]),
    ))
    const { client, requests } = capturingClient([answer("first"), answer("second")])
    let sent = 0

    await runAgentLoop({
      client,
      tools: surface,
      systemPrompt: () => stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: tmpdir(),
      userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()),
      providerSessionKey: "dynamic-surface", promptCacheKey: "dynamic-surface", artifactScopeId: "dynamic-surface", retrievalSessionId: "dynamic-surface",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: () => {},
      inputSource: {
        drainPending: () => {
          // The second request is sent only after the first one completed, so
          // the schema change lands on a request the loop had not planned yet.
          if (requests.length < 1 || sent++ > 0) return null
          confirmationRequired = true
          return messageInput("again")
        },
        prepareWaitForInput: () => ({ commit: async () => null, cancel: async () => {} }),
      },
    })

    expect(requests[0]?.map((tool) => tool.input_schema)).toEqual([{ type: "object", properties: {} }])
    expect(requests[1]?.map((tool) => tool.input_schema)).toEqual([
      { type: "object", properties: { confirmation_id: { type: "string" } } },
    ])
  })

  it.each([undefined, "dispatch"])("records the serving registration or an unserved call under parent %s", async (parentToolUseId) => {
    const tools = new RequestToolMap(["read", "code", "subagent", "mcp_lookup"].map((name) => [name, name === "subagent"
      ? { ...probeTool(name, {}), execute: async () => ({ content: "refused", outcome: "blocked" as const }) }
      : probeTool(name, {})]))
    const plan = requestPlan(tools)
    // A script-only tool, such as an MCP tool, belongs to the plan but not to the request.
    const surface = await dynamicRequestSurface(() => ({ ...plan, registrationIds: new Map([...plan.registrationIds, ["mcp_lookup", "mcp"], ["mcp_search", "code"]]) }))
    const names = ["read", "code", "subagent", "mcp_lookup", "mcp_search", "no_such_tool"]
    const { client } = capturingClient([
      { events: [...names.map((name) => ({ kind: "tool_use" as const, toolCall: { id: `tc_${name}`, name, input: {} } })), { kind: "done", stopReason: "tool_use" }] },
      answer("done"),
    ])
    const history: ConversationMessage[] = []

    await runAgentLoop({
      client,
      tools: surface,
      systemPrompt: () => stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: tmpdir(),
      userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()),
      parentToolUseId,
      providerSessionKey: "stamped-calls", promptCacheKey: "stamped-calls", artifactScopeId: "stamped-calls", retrievalSessionId: "stamped-calls",
      persistence: { history: { append: (message) => { history.push(message) } } },
      seed: { kind: "fresh" },
      onEvent: () => {},
    })

    const calls = history.flatMap((message) => message.kind === "assistant" && Array.isArray(message.content) ? message.content.flatMap((block) => block.type === "tool_use" ? [block] : []) : [])
    expect(calls.map(({ name, registrationId }) => [name, registrationId])).toEqual([
      ["read", "read"], ["code", "code"], ["subagent", "subagent"], ["mcp_lookup", "mcp"], ["mcp_search", "unregistered"], ["no_such_tool", "unregistered"],
    ])
  })

  it("dispatches each response through the exact map that request advertised", async () => {
    let exposed = true
    const surface = await dynamicRequestSurface(() => (exposed
      ? requestPlan(new RequestToolMap([["probe", probeTool("probe", {})]]))
      : requestPlan(new RequestToolMap(), [{ name: "probe", reason: "Skills is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" }])))
    const results: string[] = []
    const { client, requests } = capturingClient([
      { events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "probe", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
      answer("first done"),
      { events: [{ kind: "tool_use", toolCall: { id: "tc_2", name: "probe", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
      answer("second done"),
    ])
    let sent = 0

    await runAgentLoop({
      client,
      tools: surface,
      systemPrompt: () => stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: tmpdir(),
      userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()),
      providerSessionKey: "dynamic-surface-removal", promptCacheKey: "dynamic-surface-removal", artifactScopeId: "dynamic-surface-removal", retrievalSessionId: "dynamic-surface-removal",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: (event) => {
        if (event.kind === "tool_result") results.push(event.content.map((part) => (part.type === "text" ? part.text : "")).join(""))
      },
      inputSource: {
        drainPending: () => {
          if (requests.length < 2 || sent++ > 0) return null
          exposed = false
          return messageInput("again")
        },
        prepareWaitForInput: () => ({ commit: async () => null, cancel: async () => {} }),
      },
    })

    expect(requests[0]?.map((tool) => tool.name)).toEqual(["probe"])
    expect(requests[2]?.map((tool) => tool.name)).toEqual([])
    expect(results[0]).toBe("ran")
    expect(results[1]).toContain("The probe tool is unavailable to this agent now: Skills is turned off.")
  })


  it("recaptures an empty budget summary without reintroducing omitted tools", async () => {
    let exposed = true
    const capture = await budgetCaptureSurface(() => exposed
      ? new Map([["probe", probeTool("probe", {})]])
      : new Map(), [
      [{ events: [{ kind: "done", stopReason: "end_turn" }] }],
      [answer("final summary")],
    ], (requestCount) => {
      if (requestCount !== 1) return
      exposed = false
      capture.advance()
    })
    const saved: unknown[] = []

    const terminal = await runAgentLoop({
      client: capture.client,
      tools: capture.surface,
      systemPrompt: (attempt, profile) => stableSystemPrompt(`${attempt.model} profile ${profile.id}`),
      instruction: "work",
      executionCwd: tmpdir(),
      userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()), retrievalSessionId: "budget-exhaustion",
      providerSessionKey: "budget-conversation", promptCacheKey: "budget-conversation", artifactScopeId: "budget-artifacts",
      maxLLMCalls: 0,
      requestAudit: capture.requestAudit,
      handoff: { onContent: () => {} },
      persistence: { history: { append: (message) => { saved.push(message) } } },
      seed: { kind: "fresh" },
      onEvent: () => {},
    })

    expect(terminal.kind).toBe("budget_exhausted")
    expect(capture.requests.map(({ options }) => options.tools.map(({ name }) => name))).toEqual([["probe"], []])
    expect(capture.admissions).toEqual([{ generation: 0, uses: 1 }, { generation: 1, uses: 1 }])
    expect(capture.requests.map(({ generation }) => generation)).toEqual([0, 1])
    expect(capture.requests.map(({ options }) => options.providerSessionKey)).toEqual(["budget-conversation", "budget-conversation"])
    expect(capture.requests.map(({ options }) => options.providerOptions?.openai?.text_verbosity)).toEqual(["low", "high"])
    expect(capture.audits.map(({ interactionProfileId }) => interactionProfileId)).toEqual(["default", "default"])
    expect(capture.audits.map(({ systemPrompt }) => systemPrompt)).toEqual(["claude-opus-3 profile default", "gpt-6-luna profile default"])
    expect(capture.audits.map(({ omittedTools }) => omittedTools)).toEqual([[], []])
    expect(capture.audits[1]!.estimatedContextTokens - capture.audits[1]!.attemptStaticTokens).toBe(
      estimateConversationTokens(capture.requests[1]!.options.messages, tokenCountingPolicy("gpt-6-luna", "openai")),
    )
    expect(saved).toContainEqual(expect.objectContaining({ kind: "assistant", content: [{ type: "text", text: "final summary" }] }))
  })
})
