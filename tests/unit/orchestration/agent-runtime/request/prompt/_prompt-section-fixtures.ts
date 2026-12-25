import type { Scope } from "effect"
import { composeModuleServices } from "../../../../../../src/infra/definitions/modules/module-service.js"
import { createBackgroundExecutionOwner } from "../../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js"
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { FUNCTION_TOOL_PRESENTATION } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { LLMClientFactory } from "../../../../../../src/orchestration/agent-runtime/request/model-runtime-capture.js"
import { resolveModelInteractionProfile } from "../../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js"
import { childRunOptions, openRequestInputs, type RunCapabilitySource } from "../../../../../../src/orchestration/agent-runtime/request/request-inputs.js"
import { resolveRuntimeConversation } from "../../../../../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import { assembleRuntimeForTurn } from "../../../../../../src/orchestration/agent-runtime/runner/runtime-assembly.js"
import { SESSION_TITLE_PURPOSE } from "../../../../../../src/orchestration/agent-runtime/session-title-generation.js"
import type { RunnableAgentOptions } from "../../../../../../src/orchestration/agent-runtime/types.js"
import type { ResolvedRole, ResolvedRoles } from "../../../../../../src/orchestration/config/roles.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createForegroundBashHoldController } from "../../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js"
import type { SessionIdentity } from "../../../../../../src/orchestration/session/control/messaging/session-messaging.js"
import { noAccountRequests } from "../../../../../helpers/account-requests.js"
import { unusedSessionMessaging } from "../../../../../helpers/child-session-control.js"
import { codeModeServices } from "../../../../../helpers/code-mode-worker.js"
import { repoDefinitions } from "../../../../../helpers/project-definitions.js"
import { testRuntimeConfigCapture } from "../../../../../helpers/request-tool-surface.js"
import { asModelClient } from "../../_model-client.js"
import { makeOptions } from "../../_runner-options.js"
import { makeDeps as makeSubagentDeps } from "../../subagent/_fixtures.js"

const ALL = composeFirstPartyModules()
const definitions = repoDefinitions().captureRevision()
const codeModeService = codeModeServices()
/** A project and an account that hold no file. */
const root = "/scratch/prompt-sections"

const createClient: LLMClientFactory = async (model) => asModelClient({
  accessProvider: "anthropic_api", modelFamily: "anthropic", model, toolPresentation: FUNCTION_TOOL_PRESENTATION,
  contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
  priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
  async *streamWithTools() { throw new Error("a preview sends no request") },
})

export const SOL = "gpt-6.2-sol"
export const ASTRA = "gpt-6.3-astra"
export const role = (roleId: string, model: string): readonly [string, ResolvedRole] => [roleId, { roleId, model, setting: { model } }]
const ROLES: ResolvedRoles = new Map([role("chat", SOL), role("explorer", ASTRA)])

const CHAT: SessionIdentity = { sessionId: "chat", conversationId: "chat-conversation", kind: "chat", rootSessionId: "chat" }
const CHILD: SessionIdentity = { sessionId: "child", conversationId: "child-conversation", kind: "subagent", parent: { sessionId: "chat", name: "Preview" }, rootSessionId: "chat" }

const conversationOf = (sessionId: string) => ({
  kind: "durable-tree" as const, sessionId, conversationId: `${sessionId}-conversation`, priorMessages: [], append: () => {},
  reserveMessageId: async () => crypto.randomUUID(), captureCommittedForkMessages: async () => [], resolveLeafId: async () => null,
  committedTree: async () => ({ leafId: null, entriesById: {} }),
})

interface ChatSetup {
  /** The account's `disabled_prompt_sections`, or a read of it for a selection that changes. */
  readonly disabled?: readonly string[] | (() => readonly string[])
  readonly roles?: ResolvedRoles
  readonly modules?: typeof ALL
  readonly userDataRoot?: string
}

/** The run source of a chat that can start agents and workflows, whose account turned off the sections of `disabled`. */
export function chatSource({ disabled = [], roles = ROLES, modules = ALL, userDataRoot = root }: ChatSetup = {}): RunCapabilitySource {
  const options: RunnableAgentOptions = {
    ...makeOptions({ purpose: { kind: "interactive-chat" }, agentRegistry: new Map(), agentsMd: "" }),
    projectRoot: root, executionCwd: root, accountHome: root, userDataRoot,
    captureRuntimeConfig: () => ({ ...testRuntimeConfigCapture(), disabledPromptSections: typeof disabled === "function" ? disabled() : disabled }), awaitModelAccessSettled: async () => {},
    conversation: conversationOf("chat"), subagentSessions: makeSubagentDeps().subagentSessions, moduleSelection: () => modules,
    resolveRoles: async () => roles, requestSelection: (current) => ({ roleId: "chat", ...current.get("chat") }),
    runtimeSurfaces: {
      accountRequests: noAccountRequests, startWorkflow: async () => ({ error: "a preview launches nothing" }), workflowMode: () => "on",
      moduleServices: composeModuleServices([["code-mode", codeModeService()]]),
      foregroundBashHold: createForegroundBashHoldController(() => {}),
      background: createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })),
      sessions: { ...unusedSessionMessaging(), identity: async (sessionId) => sessionId === "chat" ? CHAT : CHILD },
    },
  }
  return sourceOf(options)
}

const sourceOf = (options: RunnableAgentOptions): RunCapabilitySource => ({
  options, definitions: repoDefinitions(), personas: definitions.personas,
  conversation: resolveRuntimeConversation(options.conversation, { providerSessionKey: "preview", artifactScopeId: "artifact", retrievalSessionId: "retrieval" }),
  captureModelRuntime: async () => ({ generation: createClient, createLLMClient: createClient }),
  createRunner: () => { throw new Error("a preview builds no run") },
})

/** The run source of a subagent that the chat of `setup` starts on `model`. */
export function startedAgent(setup: ChatSetup, model: string): RunCapabilitySource {
  const { options } = chatSource(setup)
  return sourceOf({
    ...childRunOptions(options, { purpose: { kind: "subagent", renderAs: "subagent", parentToolUseId: "call" } }),
    conversation: conversationOf("child"), requestSelection: () => ({ roleId: "explorer", model }),
  })
}

/** One run of the agent that `source` describes, as a send assembles it, whose provider lifetime is `scope`: `request`
 *  gives the system prompt that its next request sends, and `personTurn` is the person's next message. */
export async function openRun(source: RunCapabilitySource, scope: Scope.Closeable) {
  const { signal } = new AbortController()
  const loop = await assembleRuntimeForTurn({
    ...source, providerSessionLifetime: { providerSessionKey: "sections", scope }, signal, disposalSignal: signal, instruction: null, currentTurn: undefined,
  })
  const { systemPrompt, initialPlannedAttempt: planned } = loop
  if (typeof systemPrompt !== "function" || planned === undefined) throw new TypeError("a chat and its agents render their prompt for each request")
  return {
    personTurn: () => { loop.lifecycle?.onLogicalTurnStarted?.({ origin: "user", reason: "queued_input" }) },
    async request(): Promise<string> {
      await loop.tools.resolve()
      return renderSystemPrompt(await systemPrompt(planned, resolveModelInteractionProfile(planned.model, "openai"), []))
    },
  }
}

/** The pre-start of the shared host of the chat of `setup`, which the chat's session holds in `scope` while a client
 *  shows the chat. */
export async function prestartHost(setup: ChatSetup, scope: Scope.Closeable): Promise<void> {
  const { options } = chatSource(setup)
  await openRequestInputs(
    { ...sourceOf({ ...options, purpose: SESSION_TITLE_PURPOSE, conversation: { kind: "stateless" }, treeRootSessionId: CHAT.sessionId }), providerSessionLifetime: { providerSessionKey: "host", scope } },
    { kind: "prestart", signal: new AbortController().signal },
  )
}
