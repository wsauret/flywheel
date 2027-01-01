import { Effect } from "effect"
import { computeUsagePrice } from "../../../../../src/infra/providers/llm/models/llm-helpers.js"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import type { AgentDefinition } from "../../../../../src/infra/definitions/agent-definition.js"
import { createChildSlotRegistry, type ChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js"
import { LlmStreamError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { createNestedToolDispatchBatch, createNestedToolFactPublisher } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js"
import type { ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { Agent, AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { CodeModeServiceOptions } from "../../../../../src/orchestration/modules/code-mode/service.js"
import type { SubagentDispatchDeps } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-deps.js"
import { createScriptAgent } from "../../../../../src/orchestration/modules/subagents/script-agent.js"
import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"
import { createSubagentTool, scriptAgentWith } from "../../../../../src/orchestration/modules/subagents/tool.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { codeModeRuntimeOver, codeModeServices } from "../../../../helpers/code-mode-worker.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { attemptHistoryTarget } from "../../agent-runtime/_model-client.js"
import { chain, fakeAvailability, singletonCandidate } from "../../agent-runtime/llm/_provider-chain-harness.js"
import { capabilityAccessHolding } from "../../agent-runtime/tools/_fixtures.js"
import { makeContext, makeDeps, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { childIds, createRoot, runs, subagentChildHarnesses } from "./_subagent-child-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

/** What the fake model answers one request with: a tool call, after which the connection can drop, or text. */
export type Answer = { readonly tool: string; readonly input: { readonly [key: string]: unknown }; readonly drops?: true } | { readonly text: string }

export const handoff = (input: { readonly [key: string]: unknown }): Answer => ({ tool: "handoff", input })

/** A model whose answer the test gives, which an abort of the request ends. */
export function heldAnswer() {
  const given = Promise.withResolvers<Answer>()
  const asked = Promise.withResolvers<void>()
  return {
    asked: asked.promise,
    give: given.resolve,
    answer: (_request: string, signal: AbortSignal | undefined): Promise<Answer> => {
      asked.resolve()
      const aborted = Promise.withResolvers<Answer>()
      signal?.addEventListener("abort", () => aborted.reject(new DOMException("aborted", "AbortError")), { once: true })
      return Promise.race([given.promise, aborted.promise])
    },
  }
}

const worker: AgentDefinition = { kind: "persona", name: "worker", description: "Does one part.", role: "implementer", tools: ["read"], maxTurns: 10, systemPrompt: "Do the part." }
/** A child that can run scripts and start workers. */
const lead: AgentDefinition = { ...worker, name: "general", description: "Leads the work.", role: "explorer", tools: ["read", "code"], subagentRoles: ["implementer"] }

/** A persona that publishes, which needs a selection of files that agent() cannot give. */
const ship: AgentDefinition = { ...worker, name: "ship", description: "Publishes.", role: "ship" }

interface ScriptAgentHarnessOptions {
  readonly answer: (request: string, signal: AbortSignal | undefined) => Answer | Promise<Answer>
  readonly slots?: number
  readonly codeMode?: CodeModeServiceOptions
  /** What the root's dispatch differs in, such as the agent types that it may dispatch. */
  readonly dispatch?: Partial<SubagentDispatchDeps>
}

/** Real scripts over real subagents: the real guest, nested dispatcher, fact writer, subagent dispatch, child runner and
 *  store, and the real provider walk without its backoff, over a fake model. `answer` reads the text of a request and the signal that ends it. */
export function scriptAgentHarnesses() {
  const services = codeModeServices()
  const createHarness = subagentChildHarnesses()
  return async ({ answer, slots = 10, codeMode = {}, dispatch = {} }: ScriptAgentHarnessOptions) => {
    // One nested call at most: agent() does not count toward the limit.
    const service = services({ ...codeMode, limits: { maxToolCalls: 1, ...codeMode.limits } })
    let calls = 0
    const requests: string[] = []
    const adapter = (model: string): LLMClient => ({
      accessProvider: "anthropic_api", modelFamily: "anthropic", model, toolPresentation: FUNCTION_TOOL_PRESENTATION,
      historyTarget: () => attemptHistoryTarget({ accessProvider: "anthropic_api", modelFamily: "anthropic", model }),
      contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: (tokens) => computeUsagePrice(tokens, { status: "available", rateCard: { input: 50_000, output: 0 }, provenance: { source: "provider-docs", provider: "anthropic", model } }),
      async *streamWithTools(request: StreamOptions) {
        await request.onDispatch?.()
        const text = JSON.stringify(request.messages)
        requests.push(text)
        const given = await answer(text, request.signal)
        yield { kind: "usage", final: true, inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheCreateTokens: 1, reasoningTokens: 1 }
        if ("tool" in given) {
          yield { kind: "tool_use", toolCall: { id: `call-${++calls}`, name: given.tool, input: given.input } }
          if (given.drops) throw normalizeProviderAttemptFailure(new LlmStreamError("the connection dropped", "transient"))
          yield { kind: "done", stopReason: "tool_use" }
        } else {
          yield { kind: "text_delta", text: given.text, blockKey: "b0" }
          yield { kind: "done", stopReason: "end_turn" }
        }
      },
    })
    const createLLMClient = async (model: string) => chain({
      model, family: "anthropic", candidates: [singletonCandidate("anthropic_api")], credentialLineage: () => "00000000-0000-4000-8000-000000000002", build: async () => adapter(model), availability: fakeAvailability({}).availability,
    })
    const runner = (options: AgentOptions): Agent => newTestRunner(options, createLLMClient, undefined, async () => ({
      ...roleCapture(["claude-sonnet-4.6", "claude-opus-4.6"]), admit: () => ({ createAgent: runner, createLLMClient }),
    }))
    const harness = createHarness(runner)
    const root = await createRoot(harness.manager)
    const registry = createChildSlotRegistry(slots)
    let acquisitions = 0
    const childSlots: ChildSlotRegistry = { acquire: () => { acquisitions += 1; return registry.acquire() } }
    const ownNotices: string[] = []
    const outputs: string[] = []
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { ownNotices.push(text) }, onExecutionOutput: (_toolUseId, output) => { outputs.push(output) } })
    const deps = makeDeps({
      agentRegistry: new Map([["general", lead], ["worker", worker], ["ship", ship]]),
      sessionId: root.sessionId, subagentSessions: harness.authority, sessionEventStore: harness.reader,
      createRunner: runner, backgroundTasks, childSlots,
      inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, moduleServices: composeModuleServices([["code-mode", service]]) },
      // The store's hold is what a test reads, so the parent takes each notice.
      deliverParentNotification: async () => true,
      ...dispatch,
    })
    const writer = createSessionFactWriter({ sessionId: root.sessionId, writer: harness.writer })
    const conversation = createConversationTreeWriterController({ ...root, ...projectFolders(harness.projectRoot), store: harness.reader, projectionReader: harness.reader, writer: harness.writer })
    const session = new AbortController()
    const context = dispatchedToolContext({
      ...makeContext({ conversationId: root.conversationId }),
      executionCwd: harness.projectRoot, ...projectFolders(harness.projectRoot), userDataRoot: "/scratch/none", retrievalSessionId: root.sessionId,
      artifactScopeId: root.sessionId, sessionId: root.sessionId, sessionEventWriter: writer, committedTree: conversation.getState, backgroundTasks, backgroundSignal: session.signal,
      capabilityAccess: capabilityAccessHolding(["subagents", "background-commands"]),
    })
    const agent = scriptAgentWith(createScriptAgent(deps), () => true)
    const functions = new Map([["agent", { tool: agent, registrationId: "subagent.script", recordsWhenTaken: true as const }]])
    const direct = createSubagentTool(deps, () => true, false)
    const code = codeModeRuntimeOver(service).createTool(undefined)(new Map([[direct.name, direct]]), [], undefined, functions).tool
    let scripts = 0
    return {
      harness, root, conversation, deps, requests, ownNotices, backgroundTasks, outputs,
      acquisitions: () => acquisitions,
      /** Runs one script of the root chat as its `code` call. */
      script(input: string, signal?: AbortSignal): Promise<ToolResult> {
        const own = { ...context, toolUseId: `outer${++scripts}`, modelRequestId: `request-${scripts}`, ...(signal ? { signal } : {}) }
        return code.execute({ input }, {
          ...own,
          createNestedToolDispatchBatch: (batch) => createNestedToolDispatchBatch({
            ...batch, context: own, gate: createToolConcurrencyGate(1), executionAdmission: () => ({ ok: true }), publisher: createNestedToolFactPublisher(own),
          }),
        })
      },
      /** Launches the child of a script's call whose process died after the launch: the call's input is recorded, and
       *  no script waits for the child or records an end of the call. */
      async launchOfDeadScript(prompt: string): Promise<void> {
        const own = { ...context, toolUseId: "dead#1", modelRequestId: "request-dead" }
        const input = { persona: "general", description: prompt, prompt }
        await createNestedToolFactPublisher(own).input({ id: "dead#1", name: "subagent", input }, agent, { parentToolUseId: "dead", modelRequestId: "request-dead" })
        await createSubagentDispatch(deps).execute({ ...input, rationale: TEST_RATIONALE }, { ...own, contextAdmission: undefined })
      },
      /** Waits again for the child of an open call, as a script that a planned replacement saved does, and takes the result. */
      async waitAgain(toolUseId: string, childSessionId: string): Promise<ToolResult> {
        const parentToolUseId = toolUseId.split("#")[0] ?? ""
        const own = { ...context, toolUseId: parentToolUseId, modelRequestId: "request-dead" }
        const batch = createNestedToolDispatchBatch({
          tools: new Map(), functions, parentToolUseId, modelRequestId: "request-dead", firstCall: 2,
          context: own, gate: createToolConcurrencyGate(1), executionAdmission: () => ({ ok: true }), publisher: createNestedToolFactPublisher(own),
        })
        const { result, settle } = await Effect.runPromise(batch.execute("agent", { prompt: "look", persona: "general", description: "look" }, true, undefined, { reconnects: { toolUseId, childSessionId } }))
        if (settle) await Effect.runPromise(settle())
        await Effect.runPromise(batch.close())
        return result
      },
      /** Resumes a paused child from its saved run. */
      resume: (sessionId: string) => createSubagentDispatch(deps).resume(sessionId, { ...context, toolUseId: "resume", contextAdmission: undefined }),
      children: () => childIds(harness.manager, root.sessionId),
      /** The runs of a child, by status. */
      statuses: (sessionId: string) => runs(harness.store, sessionId).map(({ status }) => status),
      lifecycles: async () => Promise.all((await childIds(harness.manager, root.sessionId)).map(async (id) => (await harness.manager.read(id))?.lifecycleState)),
      /** Each result that the store holds for the calls of the root's scripts, as `<call> <outcome>`. */
      results: () => harness.store.read({ aggregateId: `session:${root.sessionId}`, types: ["tool.result.recorded"] }).map(({ payload }) => `${String(payload.toolUseId)} ${String(payload.outcome)}`),
      /** The notices that the root's conversation is owed. */
      notices: async () => {
        await harness.authority.settleReconciliation()
        return (await harness.reader.readInFlight(root.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).map(({ payload }) => String(payload.text))
      },
      async close() {
        await backgroundTasks.terminateAll()
        session.abort()
        writer.dispose()
        await conversation.dispose()
        await harness.authority.settleReconciliation()
        await harness.close()
      },
    }
  }
}

/** Resolves once `reached` holds, which the test's own timeout bounds. */
export async function until(reached: () => boolean | Promise<boolean>): Promise<void> {
  while (!await reached()) await Bun.sleep(1)
}
