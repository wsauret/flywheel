import { afterEach, expect, test } from "bun:test"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import type { DurableOwner } from "../../../../../src/infra/substrate/facts/durable-owner.js"
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import type { ServedRequest } from "../../../../../src/infra/providers/llm/access/access-provider.js"
import { resolveRuntimeConversation } from "../../../../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import { assembleRuntimeForTurn } from "../../../../../src/orchestration/agent-runtime/runner/runtime-assembly.js"
import type { RunnableAgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createModelPayerNotices } from "../../../../../src/orchestration/session/control/messaging/model-payer-notices.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { testProviderSelection, testProviderSessionLifetime } from "../../../../helpers/provider-authority.js"
import { testCapabilityModules, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestSubagent } from "../../session/_session-manager-fixtures.js"
import { chain, fakeAvailability, fakeClient, textDelta } from "../llm/_provider-chain-harness.js"

afterEach(() => { cleanupTmpRoot() })

test("a subagent's request that a paid key serves shows one line in its root chat (PI-MODEL-114)", async () => {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const reader = asAsyncEventReadSurface(store)
  const chat = await manager.createChat({ id: "chat", conversationId: "chat-conversation", name: "Chat" })
  const child = await publishTestSubagent(manager, root, "child", chat)
  const notices = createModelPayerNotices({ reader, writer: asAsyncEventWriter(store), providers: testProviderSelection })
  const reports: { readonly owner: DurableOwner; readonly served: ServedRequest }[] = []
  const client = chain({
    model: "test",
    availability: fakeAvailability({ chatGpt: { exhaustedAtMs: Date.now(), resetsAtMs: Date.now() + 60_000, hold: { kind: "usage_limit", stated: false } } }).availability,
    credentialLineage: () => "00000000-0000-4000-8000-000000000002",
    build: async (provider) => fakeClient(provider, async function* () {
      yield textDelta("done")
      yield { kind: "done", stopReason: "end_turn" }
    }),
  })
  const history: ConversationMessage[] = []
  const writer = createSessionFactWriter({ sessionId: child, writer: asAsyncEventWriter(store) })
  const options: RunnableAgentOptions = {
    model: "test",
    ...testDirectories(root),
    purpose: { kind: "subagent", renderAs: "subagent", parentToolUseId: "child-tool" },
    agentsMd: "",
    onEvent: () => {},
    toolNames: [],
    moduleSelection: testCapabilityModules,
    awaitModelAccessSettled: async () => {}, captureRuntimeConfig: testRuntimeConfigCapture,
    runtimeSurfaces: { accountRequests: noAccountRequests },
    lifecycle: { kind: "one-shot" },
    conversation: {
      kind: "durable-tree", sessionId: child, conversationId: "child-conversation", priorMessages: [{ kind: "user", content: "work" }],
      reserveMessageId: async () => crypto.randomUUID(), append: (message) => { history.push(message) }, captureCommittedForkMessages: async () => [],
      resolveLeafId: async () => null, committedTree: async () => ({ leafId: null, entriesById: {} }),
    },
    sessionEventStore: reader, sessionEventReader: reader, sessionEventWriter: writer,
    usageProfile: {
      profileId: "default", authorityIncarnation: "test",
      acquireAuthority: async () => ({ profileId: "default", authorityIncarnation: "test", append: async () => ({ kind: "appended" }), release: async () => {} }),
      observeServed: (owner, served) => { reports.push({ owner, served }); notices.observe(owner, served) },
    },
  }
  const signal = new AbortController().signal
  try {
    const loop = await assembleRuntimeForTurn({
      providerSessionLifetime: testProviderSessionLifetime(),
      options, definitions: repoDefinitions(),
      conversation: resolveRuntimeConversation(options.conversation, { providerSessionKey: child, artifactScopeId: child, retrievalSessionId: child }),
      signal, disposalSignal: signal, instruction: null, currentTurn: undefined, personas: new Map(),
      captureModelRuntime: async () => ({ generation: client, createLLMClient: async () => client }),
      createRunner: () => { throw new Error("unused") },
    })
    expect(await runAgentLoop(loop)).toMatchObject({ kind: "completed" })
    await notices.settled()

    expect(history.at(-1)).toMatchObject({ kind: "assistant", content: [{ type: "text", text: "done" }] })
    expect(reports.map(({ owner }) => owner)).toEqual([{ kind: "session", sessionId: child }])
    const tree = await tryOpenConversationTree({ sessionId: chat, conversationId: "chat-conversation", store: reader })
    expect(await tree!.getBranch()).toEqual([expect.objectContaining({
      displayOnly: true,
      message: { kind: "system", content: "test now runs on your OpenAI API key and costs money. ChatGPT Subscription: its usage limit is spent." },
    })])
  } finally {
    writer.dispose()
  }
})
