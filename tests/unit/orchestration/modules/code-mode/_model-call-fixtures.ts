import { join } from "node:path"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { computeUsagePrice } from "../../../../../src/infra/providers/llm/models/llm-helpers.js"
import type { UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createEmit, EventBus } from "../../../../../src/infra/substrate/events/event-bus.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { createModelReminders } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js"
import { withStreamAttempt } from "../../../../../src/orchestration/agent-runtime/llm/stream/stream-attempt.js"
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type ProviderStreamEvent, type StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { reconstructProviderRequestPrompt } from "../../../../../src/orchestration/agent-runtime/loop/provider-request-audit-reconstruction.js"
import { runAgentTurn } from "../../../../../src/orchestration/agent-runtime/runner/turn-host/agent-turn.js"
import type { ExecutionEnvironment } from "../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { failureTerminal, type AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { CodeModeService } from "../../../../../src/orchestration/modules/code-mode/service.js"
import type { ResolvedRoles } from "../../../../../src/orchestration/config/roles.js"
import { subscribeSessionRuntimeFacts } from "../../../../../src/orchestration/session/persistence/create-session-infra.js"
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { unusedSessionMessaging } from "../../../../helpers/child-session-control.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { ownHistoryTarget } from "../../agent-runtime/_model-client.js"
import { chain, fakeAvailability, singletonCandidate } from "../../agent-runtime/llm/_provider-chain-harness.js"

const CHAT_MODEL = "gpt-6.3-astra"
export const CALL_MODEL = "gpt-6-luna"
export const SESSION = "agent-1"
/** The root chat of the tree that the calling agent belongs to. */
export const ROOT = "root-chat"

/** What the fake model answers a script's request with, or the failure of that request. */
type Reply = string | Error

interface ScriptRun {
  /** The calling agent's budget of model requests. With one, the agent is a subagent, which hands off. */
  readonly budget?: number
  readonly signal?: AbortSignal
}

/** One request that a script's call sent. */
interface SentRequest {
  readonly text: string
  readonly system: string
  readonly messages: readonly ConversationMessage[]
  readonly tools: readonly string[]
  readonly model: string
  readonly cacheGroup: string | undefined
}

/** Real scripts of a real agent run: the real tool plan, loop, nested dispatcher, one-shot runner, provider walk without
 *  its backoff, usage settlement and store, over a fake model. `reply` answers each request that an `llm()` call sends. */
export function modelCallHarnesses(service: () => CodeModeService) {
  const temporaryDirectory = temporaryDirectories()
  /** Without `offersCallModel`, no provider offers the model of the calls. `executionEnvironment` is what the calling agent works in. */
  return (reply: (request: SentRequest, signal: AbortSignal | undefined) => Reply | Promise<Reply>, { offersCallModel = true, executionEnvironment }: { readonly offersCallModel?: boolean; readonly executionEnvironment?: ExecutionEnvironment } = {}) => {
    const store = createSqliteEventStore(join(temporaryDirectory("flywheel-model-call-"), "flywheel.sqlite"))
    const reader = asAsyncEventReadSurface(store)
    const writer = createSessionFactWriter({ sessionId: SESSION, writer: asAsyncEventWriter(store) })
    const bus = new EventBus()
    const emit = createEmit(bus)
    const runtimeFacts = subscribeSessionRuntimeFacts(bus, { sessionEventWriter: writer })
    const sent: SentRequest[] = []
    const agentRequests: StreamOptions[] = []
    const conversation: ConversationMessage[] = []
    const ledger: UsageEntry[] = []
    const live: string[] = []
    const roles: ResolvedRoles = new Map([
      ["chat", { roleId: "chat", model: CHAT_MODEL, effort: "medium" }],
      ["script-model-call", { roleId: "script-model-call", model: CALL_MODEL, effort: "low" }],
    ])
    let source = ""
    let calls = 0
    const adapter = (model: string): LLMClient => ({
      accessProvider: "openai_api", modelFamily: "openai", model, toolPresentation: FUNCTION_TOOL_PRESENTATION, historyTarget: ownHistoryTarget,
      contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      messagesToAppend: createModelReminders(model, 100_000),
      priceFor: (tokens) => computeUsagePrice(tokens, { status: "available", rateCard: { input: 50_000, output: 0 }, provenance: { source: "provider-docs", provider: "openai", model } }),
      streamWithTools: (options) => withStreamAttempt<ProviderStreamEvent>(async function* () {
        await options.onDispatch?.()
        if (model === CALL_MODEL) {
          const request: SentRequest = { text: JSON.stringify(options.messages), system: renderSystemPrompt(options.systemPrompt), messages: [...options.messages], tools: options.tools.map(({ name }) => name), model, cacheGroup: options.promptCacheKey }
          sent.push(request)
          const given = await reply(request, options.signal)
          if (given instanceof Error) throw normalizeProviderAttemptFailure(given)
          if (given !== "") yield { kind: "text_delta", text: given, blockKey: "b0" }
          yield { kind: "usage", final: true, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 }
          yield { kind: "done", stopReason: "end_turn" }
          return
        }
        agentRequests.push(options)
        if (agentRequests.length === calls * 2 - 1) {
          yield { kind: "tool_use", toolCall: { id: `script${calls}`, name: "code", input: { input: source } } }
          yield { kind: "done", stopReason: "tool_use" }
        } else if (options.tools.some(({ name }) => name === "handoff")) {
          yield { kind: "tool_use", toolCall: { id: `handoff${calls}`, name: "handoff", input: { summary: "done" } } }
          yield { kind: "done", stopReason: "tool_use" }
        } else {
          yield { kind: "text_delta", text: "done", blockKey: "b0" }
          yield { kind: "done", stopReason: "end_turn" }
        }
      }, options),
    })
    const client = async (model: string) => chain({
      model, candidates: [singletonCandidate("openai_api")], credentialLineage: () => "00000000-0000-4000-8000-000000000002",
      build: async () => adapter(model), availability: fakeAvailability({}).availability,
    })
    const capture = async () => ({ ...roleCapture(offersCallModel ? [CHAT_MODEL, CALL_MODEL] : [CHAT_MODEL]), admit: () => ({ createLLMClient: client, createAgent: () => { throw new Error("This capture constructs clients only") } }) })
    const options = ({ budget, signal }: ScriptRun): AgentOptions => ({
      ...testDirectories("/scratch/model-call"),
      agentsMd: "", memorySnapshot: null, agentRegistry: new Map(),
      purpose: budget === undefined ? { kind: "interactive-chat" } : { kind: "subagent", renderAs: "chat", parentToolUseId: "parent" },
      requestSelection: (current) => ({ roleId: "chat", ...current.get("chat") }),
      resolveRoles: async () => roles,
      captureProviderConnection: capture,
      ...(budget === undefined ? {} : { maxLLMCalls: budget }),
      runtimeSurfaces: {
        ...(executionEnvironment ? { executionEnvironment } : {}),
        moduleServices: composeModuleServices([["code-mode", service()]]),
        sessions: { ...unusedSessionMessaging(), identity: async () => ({ sessionId: SESSION, conversationId: SESSION, kind: budget === undefined ? "chat" : "subagent", rootSessionId: ROOT }), observeRun: async () => ({ yielded: async () => {}, changed: async () => {}, resumed() {} }) },
        ...(budget === undefined ? {} : { handoff: { onContent: () => {}, schema: { input: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] } } } }),
      },
      conversation: {
        kind: "durable-tree", sessionId: SESSION, conversationId: SESSION, priorMessages: [],
        append: (message) => { conversation.push(message) },
        reserveMessageId: async () => crypto.randomUUID(), captureCommittedForkMessages: async () => [], resolveLeafId: async () => null,
        committedTree: async () => ({ leafId: null, entriesById: {} }),
        awaitDurableFacts: async () => { await bus.drain() },
      },
      sessionEventWriter: writer, sessionEventReader: reader, sessionEventStore: reader,
      usageProfile: {
        profileId: "profile-1", authorityIncarnation: "incarnation-1",
        acquireAuthority: async (profileId) => ({ profileId, authorityIncarnation: "incarnation-1", append: async (entry) => { ledger.push(entry); return { kind: "appended" as const } }, release: async () => {} }),
      },
      lifecycle: { kind: "one-shot", ...(signal ? { signal } : {}) },
      onEvent: (event) => {
        if (event.type.startsWith("tool.execution_output.")) live.push(JSON.stringify(event.data))
        emit(event.type, { sessionId: SESSION, data: event.data })
      },
    })
    return {
      sent, agentRequests, conversation, ledger, reader,
      /** The live output of the scripts, as each event carries it. */
      live,
      facts: (type: string) => store.read({ aggregateId: `session:${SESSION}`, types: [type] }),
      /** The audit of every request on the session, which fails when a request names a body that no fact holds. */
      audit: () => loadProviderRequestAuditFromEvents(store.read({ aggregateId: `session:${SESSION}` })),
      /** Every request that a script's call sent, rebuilt from the store. */
      async rebuilt() {
        const sessionEvents = store.read({ aggregateId: `session:${SESSION}` })
        const scriptCalls = loadProviderRequestAuditFromEvents(sessionEvents).filter(({ prompt }) => prompt?.requestPurpose === "script-call")
        return Promise.all(scriptCalls.map(async (entry) => {
          const result = await reconstructProviderRequestPrompt({ entry, store, sessionEvents })
          if (result.kind !== "reconstructed") throw new Error(result.detail)
          return result
        }))
      },
      /** Runs one script as the agent's one `code` call. Resolves to the text that the agent reads. */
      async script(input: string, run: ScriptRun = {}): Promise<string> {
        source = input
        calls += 1
        const { terminal } = await runAgentTurn({ createContext: (_attempt, turn) => newTestRunner({ ...options(run), ...turn }, client, undefined, capture), message: "run it", resilience: {} })
        await bus.drain()
        await writer.flush?.()
        const failure = failureTerminal(terminal)
        if (failure !== null && failure.kind !== "aborted") throw new Error(`The agent run failed: ${JSON.stringify(failure)}`)
        const result = conversation.findLast((message) => message.kind === "toolResult" && message.toolUseId === `script${calls}`)
        if (result?.kind !== "toolResult") return ""
        return typeof result.content === "string" ? result.content : result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
      },
      async close() {
        runtimeFacts.unsubscribe()
        writer.dispose()
        await bus.dispose()
        store.close()
      },
    }
  }
}
