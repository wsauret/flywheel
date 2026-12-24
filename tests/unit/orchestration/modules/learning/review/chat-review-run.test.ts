import { expect, it } from "bun:test"
import type { StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { AgentOptions } from "../../../../../../src/orchestration/agent-runtime/types.js"
import { createChatSession } from "../../../../../../src/orchestration/chat/session.js"
import { learningChatHost } from "../../../../../../src/orchestration/modules/learning/review/chat-review.js"
import { createMemoryStoreConfig, readMemoryStore } from "../../../../../../src/orchestration/modules/learning/memory-store.js"
import type { SessionFact } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { newTestRunner } from "../../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"
import { roleCapture } from "../../../../../helpers/role-capture.js"
import { asModelClient, fakeAttempt } from "../../../agent-runtime/_model-client.js"
import { createSessionFactWriter, createTestChatSessionDeps } from "../../../chat/_chat-session-agent-runtime-fixtures.js"

const temporaryDirectory = temporaryDirectories()

it("saves what a review's tool call writes and keeps the call itself out of the chat's record", async () => {
  const sessionId = "reviewed-chat"
  const directories = testDirectories(temporaryDirectory("flywheel-chat-review-run-"))
  const requests: StreamOptions[] = []
  const client = async (model: string) => asModelClient({
    ...fakeAttempt("openai_api", model),
    async *streamWithTools(options) {
      requests.push(options)
      if (requests.length === 1) {
        yield { kind: "tool_use", toolCall: { id: "save", name: "memory", input: { title: "Save a preference", action: "add", target: "project", content: "The user wants short answers." } } }
        yield { kind: "done", stopReason: "tool_use" }
      } else {
        yield { kind: "text_delta", text: "Saved.", blockKey: "b0" }
        yield { kind: "done", stopReason: "end_turn" }
      }
    },
  })
  const createAgent = (options: AgentOptions) => newTestRunner({ ...options, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, client, undefined, capture)
  const capture = async () => ({ ...roleCapture(["review-model"]), admit: () => ({ createLLMClient: client, createAgent }) })
  const facts: SessionFact[] = []
  const writer = createSessionFactWriter(sessionId)
  const deps = createTestChatSessionDeps({
    ...directories,
    sessionId,
    createAgent,
    captureProviderConnection: capture,
    resolveRoles: async () => new Map([
      ["chat", { roleId: "chat", model: "review-model", effort: "high" }],
      ["learning-review", { roleId: "learning-review", model: "review-model", effort: "high" }],
    ]),
    reviewConfig: { memory: { review_interval_turns: 0 }, skills: { notifications: "off", review_interval_iterations: 0, stale_after_days: 30, archive_after_days: 90 } },
  })
  deps.infra.sessionEventWriter = {
    ...writer,
    record: (fact, ...rest) => { facts.push(fact); return writer.record(fact, ...rest) },
    recordBatch: (batch) => { facts.push(...batch); return writer.recordBatch(batch) },
  }
  await deps.treeWriter.commitUserTurn("Keep your answers short.")
  await deps.treeWriter.recordCanonicalMessage({ kind: "assistant", content: "Understood." })
  const chat = createChatSession({ onError: () => {}, onEnded: () => {} }, deps)
  try {
    const learning = chat.chatModuleHosts.get(learningChatHost)
    expect(learning?.review?.()).toBe(true)
    await learning?.dispose?.()

    expect(facts.find((fact) => fact.type === "skill.review.completed")?.payload).toMatchObject({ outcome: "acted", actions: [{ surface: "memory" }] })
    expect(readMemoryStore(createMemoryStoreConfig(directories.projectRoot, directories.accountHome), "project")).toMatchObject({ entries: [{ content: "The user wants short answers." }] })
    expect(requests).toHaveLength(2)
    expect(facts.map((fact) => fact.type)).not.toContain("tool.input.completed")
    expect(facts.flatMap((fact) => fact.type === "prompt.assembled" ? [fact.payload.requestPurpose] : [])).toEqual(["learning-review", "learning-review"])
  } finally {
    await chat.dispose()
  }
})
