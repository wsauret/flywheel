import { expect, test } from "bun:test"
import { noAccountRequests } from "../../../helpers/account-requests.js";
import { testProviderSessionLifetime } from "../../../helpers/provider-authority.js";
import { join } from "node:path"
import { prepareAnthropicRequest } from "../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic.js"
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types.js"
import { DEFAULT_MODEL_INTERACTION_PROFILE } from "../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js"
import { assembleRuntimeForTurn } from "../../../../src/orchestration/agent-runtime/runner/runtime-assembly.js"
import { resolveRuntimeConversation } from "../../../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import type { RunnableAgentOptions } from "../../../../src/orchestration/agent-runtime/types.js"
import type { HandoffToolSchema } from "../../../../src/orchestration/agent-runtime/tools/sessions/handoff-tool-schema.js"
import { repoDefinitions } from "../../../helpers/project-definitions.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { testCapabilityModules, testRuntimeConfigCapture } from "../../../helpers/request-tool-surface.js"
import { asModelClient, ownHistoryTarget } from "./_model-client.js"
import { checkpointTestPersistences } from "../../../helpers/checkpoint-store.js"
import { providerModelInfo } from "../../../../src/infra/providers/llm/catalog/provider-model-info.js"

const temporaryDirectory = temporaryDirectories()
const checkpointTestPersistence = checkpointTestPersistences()

const servingAttempt = { historyTarget: ownHistoryTarget,
  accessProvider: "anthropic_api",
  modelFamily: "anthropic",
  model: "claude-test",
  toolPresentation: FUNCTION_TOOL_PRESENTATION,
  contextLimit: 200_000,
  outputLimit: 8_000,
  supportsReasoning: false,
  priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
  async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
    yield { kind: "done", stopReason: "end_turn" }
  },
} satisfies LLMClient

const inheritedIntent = "# Inherited design intent\n\n# Design intent (approved)\n\nKeep the user's exact intent.\n\n# Decisions\n\nDo not share working notes."

async function siblingRequest(sessionDir: string, attemptId: string, conversationId: string, item: string, kind: "workflow-agent" | "subagent", handoff?: HandoffToolSchema) {
  const sessionId = `session-${attemptId}`
  const options: RunnableAgentOptions = {
    ...checkpointTestPersistence({ kind: "session", sessionId }),
    model: "claude-test",
    ...testDirectories(process.cwd()),
    sessionDir,
    purpose: {
      ...(kind === "subagent"
        ? { kind: "subagent", renderAs: "subagent", parentToolUseId: `dispatch-${attemptId}` } as const
        : { kind: "workflow-agent", briefScope: { briefId: "review" }, workflowAttemptId: attemptId } as const),
      inheritedIntent,
    },
    agentsMd: "",
    onEvent: () => {},
    moduleSelection: testCapabilityModules,
    awaitModelAccessSettled: async () => {}, captureRuntimeConfig: testRuntimeConfigCapture,
    runtimeSurfaces: { accountRequests: noAccountRequests, handoff: { onContent: () => {}, ...(handoff ? { schema: handoff } : {}) } },
    conversation: { kind: "durable-tree", reserveMessageId: async () => crypto.randomUUID(), sessionId, conversationId, priorMessages: [], append: () => {}, captureCommittedForkMessages: async () => [], resolveLeafId: async () => null, committedTree: async () => ({ leafId: null, entriesById: {} }) },
    lifecycle: { kind: "one-shot" },
  }
  const signal = new AbortController().signal
  const assembled = await assembleRuntimeForTurn({
    providerSessionLifetime: testProviderSessionLifetime(),
    options,
    definitions: repoDefinitions(),
    conversation: resolveRuntimeConversation(options.conversation, { providerSessionKey: conversationId, artifactScopeId: sessionId, retrievalSessionId: sessionId }),
    signal,
    disposalSignal: signal,
    instruction: null,
    currentTurn: undefined,
    personas: new Map(),
    captureModelRuntime: async () => ({ generation: {}, createLLMClient: async () => asModelClient(servingAttempt) }),
    createRunner: () => { throw new Error("unused in this test") },
  })
  if (!("resolve" in assembled.tools)) throw new Error("expected request tool surface owner")
  const surface = await assembled.tools.resolve()
  const build = assembled.systemPrompt
  if (typeof build !== "function") throw new TypeError("expected a per-attempt system prompt")
  await surface.prepareStablePrompt(() => build(servingAttempt, DEFAULT_MODEL_INTERACTION_PROFILE, []), DEFAULT_MODEL_INTERACTION_PROFILE)
  const prepared = surface.prepareAttempt(servingAttempt)
  return prepareAnthropicRequest({
    accessProvider: "anthropic_api", model: "claude-test", wireModel: "claude-test", info: providerModelInfo({ provider: "anthropic", id: "claude-test" }),
    options: { messages: [{ kind: "user", content: `## For Item Context\n\n${item}` }], tools: prepared.tools, systemPrompt: prepared.systemPrompt, cacheRetention: "1h" },
  }).params
}

/** The bytes a provider caches up to a system block that ends a cache
 *  breakpoint: every tool, then every system block up to the last marked one,
 *  or up to the one before it with `beforeLast`. */
function sharedPrefix(request: Awaited<ReturnType<typeof siblingRequest>>, beforeLast = false): string {
  const system = request.system
  if (!Array.isArray(system)) throw new TypeError("expected system blocks")
  const marked = system.flatMap((block, index) => block.cache_control === undefined ? [] : [index])
  const end = marked.at(beforeLast ? -2 : -1)
  if (end === undefined) throw new Error("missing shared system cache breakpoint")
  return JSON.stringify([request.tools, system.slice(0, end + 1)])
}

// Workflow steps share their session tier even across output contracts.
// Subagents have private scratchpads in that tier, so only the preceding
// breakpoint is shared (ARCH-CONTEXT-018).
test.each(["workflow-agent", "subagent"] as const)("%s siblings share cached tools and prompt bytes before private context", async (kind) => {
  const root = temporaryDirectory("flywheel-sibling-prefix-")
  const firstDir = join(root, "agent-a")
  const secondDir = join(root, "agent-b")
  const review: HandoffToolSchema = { input: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"], additionalProperties: false } }
  const subagent = kind === "subagent"
  const first = await siblingRequest(firstDir, "attempt-1", "conversation-a", "src/a.ts", kind, subagent ? undefined : review)
  const second = await siblingRequest(secondDir, "attempt-2", "conversation-b", "src/b.ts", kind)
  expect(first.tools).toContainEqual(expect.objectContaining({ name: "checkpoint_replace" }))
  if (!subagent) {
    expect(first.tools).toContainEqual(expect.objectContaining({ name: "skill" }))
    expect(first.tools).toContainEqual(expect.objectContaining({ name: "handoff" }))
  }

  const prefix = sharedPrefix(first, subagent)
  expect(sharedPrefix(second, subagent)).toBe(prefix)
  expect(sharedPrefix(first)).toContain(JSON.stringify(inheritedIntent).slice(1, -1))
  if (subagent) expect(prefix).not.toContain("Keep the user's exact intent.")
  expect(JSON.stringify(first).split("Keep the user's exact intent.")).toHaveLength(2)
  const scratch = (directory: string) => JSON.stringify(join(directory, "scratch")).slice(1, -1)
  expect(JSON.stringify(first.system)).toContain(scratch(firstDir))
  expect(JSON.stringify(second.system)).toContain(scratch(secondDir))
  expect(prefix).not.toContain(scratch(firstDir))
})
